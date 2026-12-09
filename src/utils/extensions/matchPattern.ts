/**
 * Manifest V3 match-pattern parsing and matching.
 *
 * Grammar:
 *   pattern := '<all_urls>' | scheme '://' host path
 *   scheme  := '*' | 'http' | 'https' | 'file' | 'ftp' | 'chrome-extension'
 *              | 'ws' | 'wss'
 *   host    := '*' | '*.' hostname | hostname | '<all_urls>'
 *              (empty host is allowed only for the 'file' scheme, e.g.
 *              'file:///foo*'; an optional ':port' suffix — a port number or
 *              '*' — may follow a non-empty host)
 *   path    := '/' chars   ('*' is a glob matching zero or more characters)
 *
 * Semantics (following Chrome):
 * - A '*' scheme matches only 'http' and 'https' — not 'file', 'ftp', etc.
 * - '<all_urls>' matches any URL whose scheme is a permitted scheme above.
 *   It is normalized by parseMatchPattern to
 *   { scheme: '*', host: '<all_urls>', path: '/*' }, but matchPattern
 *   special-cases the literal pattern so it stays broader than the
 *   wildcard-scheme, wildcard-host pattern.
 * - A '*.' host matches the host itself and any of its subdomains.
 * - The path glob is matched against the URL path plus query string;
 *   the fragment is ignored.
 * - Schemes and hosts are case-insensitive; paths are case-sensitive.
 * - A pattern port restricts the URL port (compared against the scheme's
 *   default port when the URL omits it); no pattern port means any port.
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
 * backslashes are not valid anywhere in a match pattern.
 */
function hasInvalidPatternChars(value: string): boolean {
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0;
		if (code <= 0x20 || code === 0x7f || ch === '\\' || /\s/.test(ch)) {
			return true;
		}
	}
	return false;
}

/** Returns the normalized port ('*' or digits), or null when invalid. */
function normalizePort(rawPort: string): string | null {
	if (rawPort === '*') {
		return '*';
	}
	if (!/^\d+$/.test(rawPort)) {
		return null;
	}
	const port = Number.parseInt(rawPort, 10);
	if (port < 1 || port > 65535) {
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
 */
function validateExactHostname(rawHost: string): string | null {
	if (!rawHost) {
		return null;
	}
	let host = rawHost.toLowerCase();
	if (host.endsWith('.')) {
		host = host.slice(0, -1);
	}
	if (!host || host.startsWith('.') || host.endsWith('.')) {
		return null;
	}
	// Canonicalize non-ASCII hosts (IDNA) through the URL parser.
	const hasNonAscii = [...host].some(
		ch => (ch.codePointAt(0) ?? 0) > 0x7f
	);
	if (hasNonAscii) {
		try {
			host = new URL(`http://${host}/`).hostname.toLowerCase();
		} catch {
			return null;
		}
		if (host.endsWith('.')) {
			host = host.slice(0, -1);
		}
		if (!host) {
			return null;
		}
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
 */
function parseHost(rawHost: string, allowEmpty: boolean): string | null {
	if (rawHost === '') {
		return allowEmpty ? '' : null;
	}
	if (rawHost === ALL_URLS) {
		return ALL_URLS;
	}
	const split = splitHostAndPort(rawHost);
	if (split === null || split.hostPart === '') {
		return null;
	}
	let hostPart: string;
	if (split.hostPart === ALL_URLS) {
		if (split.port !== null) {
			return null;
		}
		hostPart = ALL_URLS;
	} else if (split.hostPart === '*') {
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
	// characters, and backslashes have already been rejected globally.
	return !path.includes('#');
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
		if (hasInvalidPatternChars(pattern)) {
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
		const rest = pattern.slice(separator + 3);
		const pathStart = rest.indexOf('/');
		if (pathStart === -1) {
			return null;
		}
		const path = rest.slice(pathStart);
		if (!isValidPath(path)) {
			return null;
		}
		const host = parseHost(rest.slice(0, pathStart), scheme === 'file');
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
	const urlHost = normalizeUrlHostname(url.hostname);
	const split = splitHostAndPort(parsed.host);
	if (split === null) {
		return false;
	}
	const { hostPart, port } = split;

	if (parsed.scheme !== 'file' && port !== null && port !== '*') {
		const urlScheme = url.protocol.slice(0, -1).toLowerCase();
		const effectivePort = url.port || DEFAULT_PORTS[urlScheme] || '';
		if (effectivePort !== port) {
			return false;
		}
	}

	if (parsed.scheme === 'file') {
		if (hostPart === '' || hostPart === '*' || hostPart === ALL_URLS) {
			return true;
		}
		if (hostPart === 'localhost') {
			return urlHost === '' || urlHost === 'localhost';
		}
	} else if (hostPart === '*' || hostPart === ALL_URLS) {
		return urlHost.length > 0;
	}

	if (hostPart.startsWith('*.')) {
		const suffix = hostPart.slice(2);
		return urlHost === suffix || urlHost.endsWith(`.${suffix}`);
	}
	return urlHost === hostPart;
}

function escapeRegExpChar(ch: string): string {
	return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

function pathGlobMatches(patternPath: string, value: string): boolean {
	let source = '^';
	for (const ch of patternPath) {
		source += ch === '*' ? '[\\s\\S]*' : escapeRegExpChar(ch);
	}
	source += '$';
	return new RegExp(source).test(value);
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
