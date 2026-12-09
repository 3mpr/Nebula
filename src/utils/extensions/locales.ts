/**
 * Chrome-style extension i18n message catalogs (`_locales/<locale>/messages.json`).
 *
 * Catalogs are keyed by lowercased message key (Chrome message keys are
 * case-insensitive). `formatMessage` implements Chrome's `$NAME$` / `$1` /
 * `$$` substitution; predefined `$@@...$` tokens are left in place for the
 * caller (`localize` / `localizeManifestField`) to handle.
 */

export type MessageEntry = {
	message: string;
	placeholders?: Record<string, { content: string }>;
};

export type MessageCatalog = Record<string, MessageEntry>;

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function entryMessage(entry: unknown): string | undefined {
	if (typeof entry === 'string') return entry;
	if (isPlainObject(entry) && typeof entry.message === 'string') return entry.message;
	return undefined;
}

function entryPlaceholders(
	entry: unknown
): Record<string, { content: string }> | undefined {
	if (!isPlainObject(entry) || !isPlainObject(entry.placeholders)) return undefined;
	const placeholders: Record<string, { content: string }> = {};
	for (const [name, value] of Object.entries(entry.placeholders)) {
		if (typeof value === 'string') {
			placeholders[name] = { content: value };
		} else if (isPlainObject(value) && typeof value.content === 'string') {
			placeholders[name] = { content: value.content };
		}
	}
	return placeholders;
}

/**
 * Parses a `messages.json` document into a null-prototype catalog keyed by
 * lowercased message key. Entries without a string `message` are skipped;
 * invalid JSON (or a non-object document) yields an empty catalog.
 */
export function parseMessagesJson(text: string): MessageCatalog {
	const catalog: MessageCatalog = Object.create(null);
	if (typeof text !== 'string') return catalog;
	let raw: unknown;
	try {
		raw = JSON.parse(text.replace(/^\uFEFF/, ''));
	} catch {
		return catalog;
	}
	if (!isPlainObject(raw)) return catalog;
	for (const [key, value] of Object.entries(raw)) {
		if (!isPlainObject(value) || typeof value.message !== 'string') continue;
		const entry: MessageEntry = { message: value.message };
		const placeholders = entryPlaceholders(value);
		if (placeholders !== undefined) entry.placeholders = placeholders;
		catalog[key.toLowerCase()] = entry;
	}
	return catalog;
}

function placeholderContent(
	placeholders: Record<string, { content: string }> | null | undefined,
	name: string
): string | undefined {
	if (!placeholders || typeof placeholders !== 'object') return undefined;
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(placeholders)) {
		if (key.toLowerCase() !== lower) continue;
		if (typeof value === 'string') return value;
		if (isPlainObject(value) && typeof value.content === 'string') return value.content;
		return undefined;
	}
	return undefined;
}

function formatMessageInternal(
	message: string,
	placeholders: Record<string, { content: string }> | null | undefined,
	subs: unknown[] | undefined,
	seen: ReadonlySet<string>
): string {
	return message.replace(
		/\$\$|\$([1-9])|\$([A-Za-z0-9_@]+)\$/g,
		(_match, digit: string | undefined, name: string | undefined) => {
			if (digit !== undefined) {
				const sub = subs?.[Number(digit) - 1];
				return sub === undefined || sub === null ? '' : String(sub);
			}
			if (name !== undefined) {
				const lower = name.toLowerCase();
				if (seen.has(lower)) return `$${name}$`;
				const content = placeholderContent(placeholders, name);
				if (content === undefined) return `$${name}$`;
				const nextSeen = new Set(seen);
				nextSeen.add(lower);
				return formatMessageInternal(content, placeholders, subs, nextSeen);
			}
			return '$';
		}
	);
}

/**
 * Formats a Chrome i18n message: `$NAME$` expands the named placeholder
 * (case-insensitive; its `content` is formatted recursively with the same
 * substitutions), `$1`..`$9` expand `subs` (missing substitutions become
 * `''`), and `$$` becomes a literal `$`. A `$NAME$` with no matching
 * placeholder is left untouched, so callers can resolve predefined
 * `$@@...$` tokens themselves.
 */
export function formatMessage(
	message: string,
	placeholders?: Record<string, { content: string }> | null,
	subs?: unknown[]
): string {
	if (typeof message !== 'string') return '';
	return formatMessageInternal(message, placeholders, subs, new Set());
}

const MSG_TOKEN = /__MSG_([A-Za-z0-9_@.\-]+?)__/g;
const PREDEFINED_NAMED = /\$@@([A-Za-z0-9_]+)\$/g;

function resolvePredefinedNamed(text: string, uiLanguage: string | undefined): string {
	if (!uiLanguage) return text;
	return text.replace(PREDEFINED_NAMED, (match, name: string) =>
		name.toLowerCase() === 'ui_locale' ? uiLanguage : match
	);
}

function catalogUiLanguage(
	catalog: Record<string, unknown> | null | undefined
): string | undefined {
	if (!catalog || typeof catalog !== 'object') return undefined;
	for (const [key, value] of Object.entries(catalog)) {
		if (key.toLowerCase() !== '__uilanguage__') continue;
		const message = entryMessage(value);
		if (typeof message === 'string' && message !== '') return message;
	}
	return undefined;
}

function lookupEntry(
	catalog: Record<string, unknown> | null | undefined,
	key: string
): unknown {
	if (!catalog || typeof catalog !== 'object') return undefined;
	const lower = key.toLowerCase();
	for (const [catalogKey, value] of Object.entries(catalog)) {
		if (catalogKey.toLowerCase() === lower) return value;
	}
	return undefined;
}

function localizeWith(
	value: string,
	catalog: Record<string, unknown> | null | undefined,
	uiLanguage: string | undefined,
	missing: (key: string) => string
): string {
	if (typeof value !== 'string') return '';
	const effectiveUiLanguage = uiLanguage ?? catalogUiLanguage(catalog);
	return value.replace(MSG_TOKEN, (token, key: string) => {
		if (key.startsWith('@@')) {
			const predefined = key.slice(2).toLowerCase();
			if (predefined === 'ui_locale' && effectiveUiLanguage) return effectiveUiLanguage;
			return missing(key);
		}
		const entry = lookupEntry(catalog, key);
		const message = entryMessage(entry);
		if (message === undefined) return missing(key);
		return resolvePredefinedNamed(
			formatMessage(message, entryPlaceholders(entry)),
			effectiveUiLanguage
		);
	});
}

/**
 * Resolves `__MSG_key__` tokens in a manifest field against a catalog.
 * Keys are case-insensitive; a missing key falls back to the raw key text
 * (existing display behavior). `$@@ui_locale$` inside a resolved message
 * becomes `uiLanguage` when supplied (directly, or via a
 * `__uiLanguage__` entry in the catalog).
 */
export function localizeManifestField(
	value: string,
	catalog: MessageCatalog | Record<string, unknown>,
	uiLanguage?: string
): string {
	return localizeWith(value, catalog as Record<string, unknown>, uiLanguage, (key) => key);
}

/** Candidate `_locales` folder names for one locale tag, best first. */
function localeFolderVariants(locale: string): string[] {
	const variants: string[] = [];
	const add = (candidate: string): void => {
		if (candidate && !variants.includes(candidate)) variants.push(candidate);
	};
	const raw = String(locale ?? '').trim();
	if (!raw) return variants;
	const parts = raw.split(/[-_]+/).filter(Boolean);
	const lang = parts[0] ?? raw;
	const region = parts[1];
	const underscore = raw.replace(/-/g, '_');
	const hyphen = raw.replace(/_/g, '-');
	add(raw);
	add(underscore);
	add(hyphen);
	if (region) {
		add(`${lang.toLowerCase()}_${region.toUpperCase()}`);
		add(`${lang.toLowerCase()}-${region.toUpperCase()}`);
		add(`${lang.toLowerCase()}_${region.toLowerCase()}`);
		add(`${lang.toLowerCase()}-${region.toLowerCase()}`);
	}
	add(raw.toLowerCase());
	add(underscore.toLowerCase());
	add(hyphen.toLowerCase());
	add(lang);
	add(lang.toLowerCase());
	add(lang.toUpperCase());
	add(lang.charAt(0).toUpperCase() + lang.slice(1).toLowerCase());
	return variants;
}

async function loadLocaleCatalog(
	readText: (path: string) => Promise<string | null>,
	locale: string | undefined,
	includeLangFallback: boolean
): Promise<MessageCatalog> {
	if (!locale) return Object.create(null);
	const candidates = localeFolderVariants(locale);
	if (includeLangFallback) {
		const lang = String(locale).split(/[-_]+/).filter(Boolean)[0];
		if (lang) candidates.push(...localeFolderVariants(lang));
	}
	const tried = new Set<string>();
	for (const folder of candidates) {
		if (tried.has(folder)) continue;
		tried.add(folder);
		const path = `_locales/${folder}/messages.json`;
		let text: string | null;
		try {
			text = await readText(path);
		} catch {
			continue;
		}
		if (typeof text === 'string') return parseMessagesJson(text);
	}
	return Object.create(null);
}

/**
 * Loads and merges extension message catalogs for a UI locale.
 *
 * The chain is `[uiExact, uiLangPart, defaultLocale]`, merged default
 * first so the UI locale wins per key and the default fills gaps. Each
 * locale is looked up under `_locales/<folder>/messages.json`, trying
 * folder-name variants (exact, `-`/`_` forms, canonical casing, and the
 * language-only form for the default locale). `uiLanguage` is the UI
 * locale normalized with `-` replaced by `_`. The returned `localize`
 * resolves `__MSG_key__` tokens against the merged catalog, leaving
 * unresolved tokens (and unknown `$@@...$` predefined tokens) untouched.
 */
export async function loadExtensionCatalogs(
	readText: (path: string) => Promise<string | null>,
	defaultLocale: string | undefined,
	uiLocale: string
): Promise<{
	messages: MessageCatalog;
	uiLanguage: string;
	localize(value: string): string;
}> {
	const ui = typeof uiLocale === 'string' ? uiLocale.trim() : '';
	const uiLangPart = ui.split(/[-_]+/).filter(Boolean)[0];
	const defaultCatalog = await loadLocaleCatalog(readText, defaultLocale, true);
	const uiLangCatalog = await loadLocaleCatalog(readText, uiLangPart, false);
	const uiExactCatalog = await loadLocaleCatalog(readText, ui || undefined, false);
	const messages: MessageCatalog = Object.create(null);
	for (const catalog of [defaultCatalog, uiLangCatalog, uiExactCatalog]) {
		for (const [key, entry] of Object.entries(catalog)) {
			messages[key] = entry;
		}
	}
	const uiLanguage = ui.replace(/-/g, '_');
	return {
		messages,
		uiLanguage,
		localize(value: string): string {
			return localizeWith(value, messages, uiLanguage || undefined, (key) => `__MSG_${key}__`);
		}
	};
}
