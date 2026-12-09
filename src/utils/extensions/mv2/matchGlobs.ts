/**
 * Manifest V2 glob matching for content-script URL rules.
 *
 * A glob is matched against the whole URL string: it is anchored at both
 * ends, '*' matches zero or more arbitrary characters (including '/',
 * ':', '?' and '#'), and every other character — including regex
 * metacharacters such as '.', '?', '+' or '(' — matches only itself.
 *
 * Scheme and host are case-insensitive: before matching, the scheme +
 * host portion of both the pattern and the URL (everything up to the
 * first '/' after the host) is lowercased. The path, query, and fragment
 * remain case-sensitive. A string without a '://' separator treats the
 * segment before its first '/' as the host portion; a string with no
 * '/' at all is lowercased in full.
 *
 * Invalid patterns and URLs — non-strings, empty strings, and strings
 * containing whitespace, control characters, or backslashes (the same
 * characters rejected by matchPattern) — simply do not match. Nothing
 * in this module throws.
 */

import { matchPattern } from '../matchPattern';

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
 * Lowercases the scheme + host portion: everything before the first '/'
 * that follows the host. The path (starting at that '/') is preserved
 * exactly, so path matching stays case-sensitive.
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
	const pathStart = value.indexOf('/', hostStart);
	if (pathStart === -1) {
		return value.toLowerCase();
	}
	return value.slice(0, pathStart).toLowerCase() + value.slice(pathStart);
}

function escapeRegExpChar(ch: string): string {
	return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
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
		if (hasInvalidChars(pattern) || hasInvalidChars(url)) {
			return false;
		}
		const normalizedPattern = normalizeSchemeAndHost(pattern);
		const normalizedUrl = normalizeSchemeAndHost(url);
		let source = '^';
		for (const ch of normalizedPattern) {
			source += ch === '*' ? '[\\s\\S]*' : escapeRegExpChar(ch);
		}
		source += '$';
		return new RegExp(source).test(normalizedUrl);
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
