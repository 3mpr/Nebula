// Omnibox site-search shortcuts, in the spirit of Chrome's site-search
// keywords and Firefox's search shortcuts: typing "yt cats" searches
// YouTube for "cats". Pure data/URL logic — no DOM, storage, or Astro.

export interface SearchEngineShortcut {
	keyword: string;
	name: string;
	urlTemplate: string;
}

export interface KeywordQuery {
	keyword: string;
	query: string;
}

export interface ResolvedKeywordSearch {
	engine: SearchEngineShortcut;
	query: string;
	url: string;
}

export const MAX_SEARCH_ENGINES = 50;
export const MAX_SEARCH_ENGINE_NAME_LENGTH = 48;
export const MAX_SEARCH_SUGGESTIONS = 5;

const KEYWORD_PATTERN = /^[a-z0-9][a-z0-9_-]{0,15}$/i;

export const BUILT_IN_SEARCH_ENGINES: readonly SearchEngineShortcut[] = [
	{
		keyword: 'g',
		name: 'Google',
		urlTemplate: 'https://www.google.com/search?q=%s',
	},
	{
		keyword: 'ddg',
		name: 'DuckDuckGo',
		urlTemplate: 'https://duckduckgo.com/?q=%s',
	},
	{
		keyword: 'bing',
		name: 'Bing',
		urlTemplate: 'https://www.bing.com/search?q=%s',
	},
	{
		keyword: 'yt',
		name: 'YouTube',
		urlTemplate: 'https://www.youtube.com/results?search_query=%s',
	},
	{
		keyword: 'wiki',
		name: 'Wikipedia',
		urlTemplate: 'https://en.wikipedia.org/w/index.php?search=%s',
	},
];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidHttpUrl(candidate: string): boolean {
	if (
		!candidate ||
		/[\s\\]/.test(candidate) ||
		/[\u0000-\u001f\u007f]/.test(candidate)
	) {
		return false;
	}
	try {
		const url = new URL(candidate);
		return (
			(url.protocol === 'http:' || url.protocol === 'https:') &&
			url.hostname !== '' &&
			!url.username &&
			!url.password
		);
	} catch {
		return false;
	}
}

// A template is valid when, with "%s" replaced by a harmless placeholder,
// it parses as an http(s) URL with a host and no credentials. This rejects
// "javascript:%s", protocol-relative and relative templates, credentialed
// URLs, and templates with no "%s" placeholder at all.
function isValidUrlTemplate(template: string): boolean {
	if (!template.includes('%s')) return false;
	return isValidHttpUrl(template.split('%s').join('x'));
}

export function sanitizeSearchEngine(
	entry: unknown
): SearchEngineShortcut | null {
	if (!isRecord(entry)) return null;
	const { keyword: rawKeyword, name: rawName, urlTemplate: rawTemplate } = entry;
	if (
		typeof rawKeyword !== 'string' ||
		typeof rawName !== 'string' ||
		typeof rawTemplate !== 'string'
	) {
		return null;
	}
	const keywordText = rawKeyword.trim();
	if (!KEYWORD_PATTERN.test(keywordText)) return null;
	const name = rawName.trim().replace(/\s+/g, ' ');
	if (!name || name.length > MAX_SEARCH_ENGINE_NAME_LENGTH) return null;
	if (/[\u0000-\u001f\u007f]/.test(name)) return null;
	const urlTemplate = rawTemplate.trim();
	if (!isValidUrlTemplate(urlTemplate)) return null;
	return { keyword: keywordText.toLowerCase(), name, urlTemplate };
}

// Accepts an already-decoded list or a JSON string encoding one (e.g. from
// storage). Entries are sanitized individually; invalid entries are dropped,
// duplicate keywords keep the first occurrence, and the result is capped.
export function parseSearchEngines(raw: unknown): SearchEngineShortcut[] {
	let value: unknown = raw;
	if (typeof value === 'string') {
		const text = value.trim();
		if (!text) return [];
		try {
			value = JSON.parse(text) as unknown;
		} catch {
			return [];
		}
	}
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const engines: SearchEngineShortcut[] = [];
	for (const entry of value) {
		const engine = sanitizeSearchEngine(entry);
		if (!engine || seen.has(engine.keyword)) continue;
		seen.add(engine.keyword);
		engines.push(engine);
		if (engines.length >= MAX_SEARCH_ENGINES) break;
	}
	return engines;
}

// Custom engines come first and win on keyword collisions: a built-in whose
// keyword a custom engine already uses is not appended.
export function mergeWithBuiltIns(custom: unknown): SearchEngineShortcut[] {
	const customEngines = parseSearchEngines(custom);
	const seen = new Set(customEngines.map((engine) => engine.keyword));
	const merged = [...customEngines];
	for (const builtin of BUILT_IN_SEARCH_ENGINES) {
		if (seen.has(builtin.keyword)) continue;
		seen.add(builtin.keyword);
		merged.push({ ...builtin });
	}
	return merged;
}

// Splits off the first whitespace-delimited token as the keyword (stored
// lowercased). This is purely syntactic — whether the keyword names a known
// engine is the caller's check (see resolveKeywordSearch).
export function parseKeywordQuery(input: string): KeywordQuery | null {
	if (typeof input !== 'string') return null;
	const trimmed = input.trim();
	if (!trimmed) return null;
	const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(trimmed);
	if (!match) return null;
	const token = match[1];
	if (!token || !KEYWORD_PATTERN.test(token)) return null;
	return { keyword: token.toLowerCase(), query: (match[2] ?? '').trim() };
}

export function buildSearchUrl(
	engine: SearchEngineShortcut,
	query: string
): string | null {
	if (
		!isRecord(engine) ||
		typeof engine.urlTemplate !== 'string' ||
		typeof query !== 'string'
	) {
		return null;
	}
	const text = query.trim();
	if (!text) return null;
	const template = engine.urlTemplate.trim();
	if (!isValidUrlTemplate(template)) return null;
	const url = template.split('%s').join(encodeURIComponent(text));
	return isValidHttpUrl(url) ? url : null;
}

// Landing URL for a bare keyword ("yt" alone): everything in the template
// before the first "%s", cut at the first "?", "&", or "#" so query remnants
// such as "?q=" are dropped, with any trailing separators stripped. E.g.
// Google's "https://www.google.com/search?q=%s" yields
// "https://www.google.com/search".
export function searchEngineHomepageUrl(
	engine: SearchEngineShortcut
): string | null {
	if (!isRecord(engine) || typeof engine.urlTemplate !== 'string') return null;
	const template = engine.urlTemplate.trim();
	if (!isValidUrlTemplate(template)) return null;
	const placeholderIndex = template.indexOf('%s');
	if (placeholderIndex < 0) return null;
	const before = template.slice(0, placeholderIndex);
	let cut = before.length;
	for (const delimiter of ['?', '&', '#']) {
		const index = before.indexOf(delimiter);
		if (index >= 0 && index < cut) cut = index;
	}
	const base = before.slice(0, cut).replace(/[?&=#]+$/, '');
	if (!base || !isValidHttpUrl(base)) return null;
	return base;
}

export function resolveKeywordSearch(
	input: string,
	engines: readonly SearchEngineShortcut[]
): ResolvedKeywordSearch | null {
	const parsed = parseKeywordQuery(input);
	if (!parsed || !Array.isArray(engines)) return null;
	const engine = engines.find(
		(candidate) =>
			isRecord(candidate) &&
			typeof candidate.keyword === 'string' &&
			candidate.keyword.trim().toLowerCase() === parsed.keyword
	);
	if (!engine) return null;
	if (parsed.query) {
		const url = buildSearchUrl(engine, parsed.query);
		return url ? { engine, query: parsed.query, url } : null;
	}
	const url = searchEngineHomepageUrl(engine);
	return url ? { engine, query: '', url } : null;
}

// Omnibox dropdown candidates from the first typed token. A keyword matches
// when it is prefix-related to the token: the token is a partial keyword
// ("y" -> yt) or is already headed by a full keyword ("yt cats" -> yt).
export function searchEngineSuggestions(
	input: string,
	engines: readonly SearchEngineShortcut[]
): SearchEngineShortcut[] {
	if (typeof input !== 'string' || !Array.isArray(engines)) return [];
	const firstToken = input.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
	if (!firstToken) return [];
	const seen = new Set<string>();
	const suggestions: SearchEngineShortcut[] = [];
	for (const candidate of engines) {
		if (!isRecord(candidate) || typeof candidate.keyword !== 'string') {
			continue;
		}
		const keyword = candidate.keyword.trim().toLowerCase();
		if (!keyword || seen.has(keyword)) continue;
		seen.add(keyword);
		if (keyword.startsWith(firstToken) || firstToken.startsWith(keyword)) {
			suggestions.push(candidate as unknown as SearchEngineShortcut);
			if (suggestions.length >= MAX_SEARCH_SUGGESTIONS) break;
		}
	}
	return suggestions;
}
