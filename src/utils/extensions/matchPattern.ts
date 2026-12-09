/**
 * Manifest V3 match-pattern parsing and matching.
 *
 * Grammar:
 *   pattern := '<all_urls>' | scheme '://' host path
 *   scheme  := '*' | 'http' | 'https' | 'file' | 'ftp' | 'chrome-extension'
 *              | 'ws' | 'wss'
 *   host    := '*' | '*.' hostname | hostname
 *              (empty host is allowed only for the 'file' scheme, e.g.
 *              'file:///foo*'; an optional ':port' suffix — a port number or
 *              '*' — may follow a non-empty host. The 'file' scheme's host
 *              is ignored entirely: 'file://monkey/foo*' parses to
 *              host '' and path '/foo*', and 'file://monkey*' (no slash)
 *              parses to path '/monkey*'.)
 *   path    := '/' chars   ('*' is a glob matching zero or more characters)
 *
 * Semantics (following Chrome):
 * - A '*' scheme matches only 'http' and 'https' — not 'file', 'ftp', etc.
 * - '<all_urls>' matches any URL whose scheme is a permitted scheme above.
 *   It is normalized by parseMatchPattern to
 *   { scheme: '*', host: '<all_urls>', path: '/*' }, but matchPattern
 *   special-cases the literal pattern so it stays broader than the
 *   wildcard-scheme, wildcard-host pattern. '<all_urls>' in host position
 *   (e.g. 'https://<all_urls>/*') is rejected.
 * - A '*.' host matches the host itself and any of its subdomains.
 * - The path glob is matched against the URL path plus query string;
 *   the fragment is ignored. Matching is tried against the raw path and
 *   again against percent-decoded pattern/test paths, and a pattern
 *   ending in '/*' also matches the bare prefix without the trailing
 *   slash ('/foo/*' matches '/foo').
 * - Schemes and hosts are case-insensitive; paths are case-sensitive.
 * - A pattern port restricts the URL port (compared against the scheme's
 *   default port when the URL omits it); no pattern port means any port.
 *   Ports are normalized numerically (0..65535, leading zeros stripped),
 *   which deviates from Chromium's raw-string port comparison for
 *   patterns such as ':080' — a documented, accepted deviation.
 *
 * Invalid patterns never throw: parseMatchPattern returns null and the
 * matchers return false.
 */

export interface ParsedMatchPattern {
	scheme: string;
	host: string;
	path: string;
}

const ALL_URLS = '<all_urls>';

const PERMITTED_SCHEMES: ReadonlySet<string> = new Set([
	'http',
	'https',
	'file',
	'ftp',
	'chrome-extension',
	'ws',
	'wss'
]);

const DEFAULT_PORTS: Record<string, string> = {
	http: '80',
	https: '443',
	ftp: '21',
	ws: '80',
	wss: '443'
};

/**
 * Whitespace (including Unicode whitespace), control characters, and
 * backslashes are not valid in a match pattern. When `allowSpace` is set
 * (the path portion only), a plain ASCII space is tolerated — Chromium
 * accepts spaces in pattern paths — while other whitespace and all
 * control characters remain rejected. The strict (scheme/host) form also
 * rejects '<', '>' and '"'.
 */
function hasInvalidPatternChars(
	value: string,
	allowSpace = false
): boolean {
	for (const ch of value) {
		if (allowSpace && ch === ' ') {
			continue;
		}
		const code = ch.codePointAt(0) ?? 0;
		if (code <= 0x20 || code === 0x7f || ch === '\\' || /\s/.test(ch)) {
			return true;
		}
		if (!allowSpace && (ch === '<' || ch === '>' || ch === '"')) {
			return true;
		}
	}
	return false;
}

/**
 * Returns the normalized port ('*' or digits), or null when invalid.
 * Port 0 is valid (0..65535). Normalization is numeric: leading zeros
 * are stripped ('080' -> '80'), a documented deviation from Chromium,
 * which compares the authored port string.
 */
function normalizePort(rawPort: string): string | null {
	if (rawPort === '*') {
		return '*';
	}
	if (!/^\d+$/.test(rawPort)) {
		return null;
	}
	const port = Number.parseInt(rawPort, 10);
	if (port < 0 || port > 65535) {
		return null;
	}
	return String(port);
}

/**
 * Splits a host component into host part and optional port. Bracketed IPv6
 * hosts are canonicalized through the URL parser. Returns null on malformed
 * input.
 */
function splitHostAndPort(
	rawHost: string
): { hostPart: string; port: string | null } | null {
	if (rawHost.startsWith('[')) {
		const close = rawHost.indexOf(']');
		if (close === -1) {
			return null;
		}
		let hostname: string;
		try {
			hostname = new URL(`http://${rawHost.slice(0, close + 1)}/`).hostname;
		} catch {
			return null;
		}
		const rest = rawHost.slice(close + 1);
		if (rest === '') {
			return { hostPart: hostname.toLowerCase(), port: null };
		}
		if (!rest.startsWith(':')) {
			return null;
		}
		const port = normalizePort(rest.slice(1));
		return port === null ? null : { hostPart: hostname.toLowerCase(), port };
	}
	const colon = rawHost.indexOf(':');
	if (colon === -1) {
		return { hostPart: rawHost, port: null };
	}
	if (rawHost.indexOf(':', colon + 1) !== -1) {
		return null;
	}
	const port = normalizePort(rawHost.slice(colon + 1));
	return port === null ? null : { hostPart: rawHost.slice(0, colon), port };
}

/**
 * Validates and canonicalizes an exact hostname (no wildcards, no port).
 * Returns the normalized lowercase host, or null when invalid.
 *
 * Canonicalization goes through the WHATWG URL parser when parseable
 * (after stripping ALL trailing dots), so shorthand IPv4 forms such as
 * '127.1', '2130706433' and '0x7f.1' become '127.0.0.1', and non-ASCII
 * hosts become punycode. Labels are then validated on the canonical
 * form; unparseable hosts fall back to label validation of the raw
 * (lowercased, dot-stripped) form, which rejects them.
 */
function validateExactHostname(rawHost: string): string | null {
	if (!rawHost) {
		return null;
	}
	let host = rawHost.toLowerCase();
	while (host.endsWith('.')) {
		host = host.slice(0, -1);
	}
	if (!host || host.startsWith('.') || host.endsWith('.')) {
		return null;
	}
	try {
		let canonical = new URL(`http://${host}/`).hostname.toLowerCase();
		while (canonical.endsWith('.')) {
			canonical = canonical.slice(0, -1);
		}
		if (canonical) {
			host = canonical;
		}
	} catch {
		// Fall through with the raw form; label validation below rejects
		// hosts the URL parser refuses (e.g. 999.999.999.999).
	}
	if (!host || host.startsWith('.') || host.endsWith('.')) {
		return null;
	}
	if (host.length > 253) {
		return null;
	}
	const labels = host.split('.');
	for (const label of labels) {
		if (label.length < 1 || label.length > 63) {
			return null;
		}
		if (!/^[a-z0-9_-]+$/.test(label)) {
			return null;
		}
		if (label.startsWith('-') || label.endsWith('-')) {
			return null;
		}
	}
	// A numeric final label is only meaningful as a dotted IPv4 address.
	if (/^\d+$/.test(labels[labels.length - 1])) {
		if (labels.length !== 4) {
			return null;
		}
		const octets: string[] = [];
		for (const label of labels) {
			const octet = Number.parseInt(label, 10);
			if (octet > 255) {
				return null;
			}
			octets.push(String(octet));
		}
		return octets.join('.');
	}
	return host;
}

/**
 * Validates and canonicalizes a full host component (wildcards and optional
 * port included). Returns the normalized host, or null when invalid.
 * A host containing '<' or '>' (e.g. '<all_urls>' in host position) is
 * always invalid.
 */
function parseHost(rawHost: string): string | null {
	if (rawHost === '') {
		return null;
	}
	if (rawHost.includes('<') || rawHost.includes('>')) {
		return null;
	}
	const split = splitHostAndPort(rawHost);
	if (split === null || split.hostPart === '') {
		return null;
	}
	let hostPart: string;
	if (split.hostPart === '*') {
		hostPart = '*';
	} else if (split.hostPart.startsWith('*.')) {
		const suffix = validateExactHostname(split.hostPart.slice(2));
		if (suffix === null) {
			return null;
		}
		hostPart = `*.${suffix}`;
	} else if (split.hostPart.startsWith('[')) {
		hostPart = split.hostPart;
	} else if (split.hostPart.includes('*')) {
		return null;
	} else {
		const exact = validateExactHostname(split.hostPart);
		if (exact === null) {
			return null;
		}
		hostPart = exact;
	}
	return split.port === null ? hostPart : `${hostPart}:${split.port}`;
}

function isValidPath(path: string): boolean {
	if (!path.startsWith('/')) {
		return false;
	}
	// Fragments are not part of a match pattern path; whitespace, control
	// characters, and backslashes have already been rejected (a plain
	// space is allowed in the path portion only).
	return !path.includes('#');
}

/**
 * Linear two-pointer wildcard matcher: '*' matches zero or more
 * characters, every other character matches only itself. Uses the
 * classic star-backtracking algorithm (worst case O(n*m), no regex,
 * no exponential blowup). Anchored at both ends.
 */
export function globPathMatch(pattern: string, test: string): boolean {
	try {
		if (typeof pattern !== 'string' || typeof test !== 'string') {
			return false;
		}
		let p = 0;
		let t = 0;
		let starIndex = -1;
		let starTestIndex = 0;
		while (t < test.length) {
			if (
				p < pattern.length &&
				pattern.charAt(p) === test.charAt(t)
			) {
				p += 1;
				t += 1;
			} else if (p < pattern.length && pattern.charAt(p) === '*') {
				starIndex = p;
				p += 1;
				starTestIndex = t;
			} else if (starIndex !== -1) {
				p = starIndex + 1;
				starTestIndex += 1;
				t = starTestIndex;
			} else {
				return false;
			}
		}
		while (p < pattern.length && pattern.charAt(p) === '*') {
			p += 1;
		}
		return p === pattern.length;
	} catch {
		return false;
	}
}

/**
 * Parses an MV3 match pattern into its scheme/host/path parts.
 * Returns null for any invalid pattern; never throws.
 */
export function parseMatchPattern(
	pattern: string
): ParsedMatchPattern | null {
	try {
		if (typeof pattern !== 'string' || pattern.length === 0) {
			return null;
		}
		if (pattern === ALL_URLS) {
			return { scheme: '*', host: ALL_URLS, path: '/*' };
		}
		const separator = pattern.indexOf('://');
		if (separator <= 0) {
			return null;
		}
		const scheme = pattern.slice(0, separator).toLowerCase();
		if (scheme !== '*' && !PERMITTED_SCHEMES.has(scheme)) {
			return null;
		}
		const restStart = separator + 3;
		const rest = pattern.slice(restStart);
		const firstSlash = rest.indexOf('/');

		// The 'file' scheme ignores its host entirely: the path starts at
		// the first '/' after 'file://', or is '/' + rest when there is
		// no slash ('file://monkey*' -> '/monkey*', 'file://*' -> '/*').
		if (scheme === 'file') {
			const prefixEnd =
				firstSlash === -1 ? restStart : restStart + firstSlash;
			const path =
				firstSlash === -1 ? `/${rest}` : rest.slice(firstSlash);
			if (hasInvalidPatternChars(pattern.slice(0, prefixEnd))) {
				return null;
			}
			if (hasInvalidPatternChars(pattern.slice(prefixEnd), true)) {
				return null;
			}
			if (!isValidPath(path)) {
				return null;
			}
			return { scheme, host: '', path };
		}

		if (firstSlash === -1) {
			return null;
		}
		const path = rest.slice(firstSlash);
		const prefixEnd = restStart + firstSlash;
		if (hasInvalidPatternChars(pattern.slice(0, prefixEnd))) {
			return null;
		}
		if (hasInvalidPatternChars(pattern.slice(prefixEnd), true)) {
			return null;
		}
		if (!isValidPath(path)) {
			return null;
		}
		const host = parseHost(rest.slice(0, firstSlash));
		if (host === null) {
			return null;
		}
		return { scheme, host, path };
	} catch {
		return null;
	}
}

function normalizeUrlHostname(hostname: string): string {
	let host = hostname.toLowerCase();
	while (host.endsWith('.')) {
		host = host.slice(0, -1);
	}
	return host;
}

function matchesHost(parsed: ParsedMatchPattern, url: URL): boolean {
	// The file scheme ignores host (and port) entirely.
	if (parsed.scheme === 'file') {
		return true;
	}
	const urlHost = normalizeUrlHostname(url.hostname);
	const split = splitHostAndPort(parsed.host);
	if (split === null) {
		return false;
	}
	const { hostPart, port } = split;

	if (port !== null && port !== '*') {
		const urlScheme = url.protocol.slice(0, -1).toLowerCase();
		const effectivePort = url.port || DEFAULT_PORTS[urlScheme] || '';
		if (effectivePort !== port) {
			return false;
		}
	}

	if (hostPart === '*' || hostPart === ALL_URLS) {
		return urlHost.length > 0;
	}

	if (hostPart.startsWith('*.')) {
		const suffix = hostPart.slice(2);
		return urlHost === suffix || urlHost.endsWith(`.${suffix}`);
	}
	return urlHost === hostPart;
}

/**
 * Tolerant percent-decoding: decodeURIComponent is applied per
 * '/'-separated component, and a component that fails to decode is
 * left raw.
 */
function tolerantDecode(value: string): string {
	return value
		.split('/')
		.map(segment => {
			try {
				return decodeURIComponent(segment);
			} catch {
				return segment;
			}
		})
		.join('/');
}

function pathGlobMatches(patternPath: string, value: string): boolean {
	if (globPathMatch(patternPath, value)) {
		return true;
	}
	// Bare-prefix special case: '/foo/*' also matches '/foo'. Equality
	// with the path-plus-query test string ensures a query-bearing
	// test ('/foo?x=1') does not qualify.
	if (
		patternPath.endsWith('/*') &&
		value === patternPath.slice(0, -2)
	) {
		return true;
	}
	const decodedPattern = tolerantDecode(patternPath);
	const decodedValue = tolerantDecode(value);
	if (globPathMatch(decodedPattern, decodedValue)) {
		return true;
	}
	if (
		decodedPattern.endsWith('/*') &&
		decodedValue === decodedPattern.slice(0, -2)
	) {
		return true;
	}
	return false;
}

/**
 * Tests whether url matches a single MV3 match pattern.
 * Invalid patterns and invalid URLs simply do not match; never throws.
 */
export function matchPattern(pattern: string, url: string): boolean {
	try {
		if (typeof pattern !== 'string' || typeof url !== 'string') {
			return false;
		}
		let parsedUrl: URL;
		try {
			parsedUrl = new URL(url);
		} catch {
			return false;
		}
		const urlScheme = parsedUrl.protocol.slice(0, -1).toLowerCase();
		if (!urlScheme) {
			return false;
		}
		if (pattern === ALL_URLS) {
			return PERMITTED_SCHEMES.has(urlScheme);
		}
		const parsed = parseMatchPattern(pattern);
		if (parsed === null) {
			return false;
		}
		if (parsed.scheme === '*') {
			if (urlScheme !== 'http' && urlScheme !== 'https') {
				return false;
			}
		} else if (parsed.scheme !== urlScheme) {
			return false;
		}
		if (!matchesHost(parsed, parsedUrl)) {
			return false;
		}
		const requestPath = `${parsedUrl.pathname || '/'}${parsedUrl.search}`;
		return pathGlobMatches(parsed.path, requestPath);
	} catch {
		return false;
	}
}

/**
 * Tests whether url matches any of the given MV3 match patterns.
 * Invalid entries are skipped; never throws.
 */
export function matchesAnyPattern(
	patterns: readonly string[],
	url: string
): boolean {
	try {
		if (!Array.isArray(patterns)) {
			return false;
		}
		return patterns.some(pattern => matchPattern(pattern, url));
	} catch {
		return false;
	}
}
