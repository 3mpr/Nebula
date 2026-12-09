/**
 * Manifest V2 glob matching for content-script URL rules.
 *
 * A glob is matched against the whole URL string: it is anchored at both
 * ends, '*' matches zero or more arbitrary characters (including '/',
 * ':', '?' and '#'), and every other character — including regex
 * metacharacters such as '.', '?', '+' or '(' — matches only itself.
 * Matching uses the shared linear glob matcher from matchPattern.ts.
 *
 * Scheme and host are case-insensitive: before matching, the scheme +
 * host portion of both the pattern and the URL (everything up to the
 * first '/', '?' or '#' after the host) is lowercased. The path, query,
 * and fragment remain case-sensitive. A string without a '://' separator
 * treats the segment before its first '/' as the host portion; a string
 * with no '/', '?' or '#' at all consists solely of a scheme + host
 * portion and is lowercased in full.
 *
 * The test URL is canonicalized with `new URL(url).href` when parseable
 * (the pattern is matched as authored): a bare host gains a trailing
 * '/', a default port is dropped, and characters such as spaces are
 * percent-encoded. Unparseable URLs are matched as authored.
 *
 * Invalid patterns and URLs — non-strings, empty strings, and strings
 * containing whitespace, control characters, or backslashes (the same
 * characters rejected by matchPattern; checked against the pattern as
 * authored and against the canonicalized test URL) — simply do not
 * match. Nothing in this module throws.
 */

import { globPathMatch, matchPattern } from '../matchPattern';

/** The URL-rule fields of a content-script declaration. */
export interface ContentScriptUrlSpec {
	matches?: string[];
	exclude_matches?: string[];
	include_globs?: string[];
	exclude_globs?: string[];
}

/**
 * Whitespace (including Unicode whitespace), control characters, and
 * backslashes are not valid anywhere in a glob or a URL (mirrors the
 * rejection in matchPattern.ts).
 */
function hasInvalidChars(value: string): boolean {
	for (const ch of value) {
		const code = ch.codePointAt(0) ?? 0;
		if (code <= 0x20 || code === 0x7f || ch === '\\' || /\s/.test(ch)) {
			return true;
		}
	}
	return false;
}

/**
 * Lowercases the scheme + host portion: everything before the first
 * '/', '?' or '#' that follows the host. The remainder (path, query,
 * fragment) is preserved exactly, so path matching stays
 * case-sensitive. When no such delimiter exists the whole string is
 * the scheme + host portion.
 */
function normalizeSchemeAndHost(value: string): string {
	const separator = value.indexOf('://');
	let hostStart = 0;
	if (separator !== -1) {
		const prefix = value.slice(0, separator);
		// A '://' buried in a path or query is not a scheme separator.
		if (
			!prefix.includes('/') &&
			!prefix.includes('?') &&
			!prefix.includes('#')
		) {
			hostStart = separator + 3;
		}
	}
	let end = value.length;
	for (const delimiter of ['/', '?', '#']) {
		const index = value.indexOf(delimiter, hostStart);
		if (index !== -1 && index < end) {
			end = index;
		}
	}
	return value.slice(0, end).toLowerCase() + value.slice(end);
}

/** Canonicalizes via the URL parser when parseable; otherwise authored. */
function canonicalizeUrl(value: string): string {
	try {
		return new URL(value).href;
	} catch {
		return value;
	}
}

/**
 * Tests whether url matches a single URL glob. The glob is anchored to
 * the full URL string; '*' matches zero or more characters.
 * Invalid patterns and invalid URLs simply do not match; never throws.
 */
export function globMatch(pattern: string, url: string): boolean {
	try {
		if (typeof pattern !== 'string' || typeof url !== 'string') {
			return false;
		}
		if (pattern.length === 0 || url.length === 0) {
			return false;
		}
		if (hasInvalidChars(pattern)) {
			return false;
		}
		const canonicalUrl = canonicalizeUrl(url);
		if (hasInvalidChars(canonicalUrl)) {
			return false;
		}
		const normalizedPattern = normalizeSchemeAndHost(pattern);
		const normalizedUrl = normalizeSchemeAndHost(canonicalUrl);
		return globPathMatch(normalizedPattern, normalizedUrl);
	} catch {
		return false;
	}
}

function asStringArray(value: unknown): string[] {
	return Array.isArray(value) ? value : [];
}

/**
 * Tests whether a content script with the given URL rules runs on url:
 * included when `matches` (as match patterns) or `include_globs` (as
 * globs) matches, and not excluded by `exclude_matches` or
 * `exclude_globs`. With no inclusion rule at all the result is false.
 * Invalid entries and malformed specs simply do not match; never throws.
 */
export function contentScriptUrlMatches(
	spec: ContentScriptUrlSpec,
	url: string
): boolean {
	try {
		if (!spec || typeof spec !== 'object' || typeof url !== 'string') {
			return false;
		}
		const matches = asStringArray(spec.matches);
		const excludeMatches = asStringArray(spec.exclude_matches);
		const includeGlobs = asStringArray(spec.include_globs);
		const excludeGlobs = asStringArray(spec.exclude_globs);

		const included =
			matches.some(pattern => matchPattern(pattern, url)) ||
			includeGlobs.some(glob => globMatch(glob, url));
		if (!included) {
			return false;
		}
		const excluded =
			excludeMatches.some(pattern => matchPattern(pattern, url)) ||
			excludeGlobs.some(glob => globMatch(glob, url));
		return !excluded;
	} catch {
		return false;
	}
}
