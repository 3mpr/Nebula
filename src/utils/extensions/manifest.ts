import { ExtensionError } from './errors';
import { localizeManifestField } from './locales';
import { parseMatchPattern } from './matchPattern';
import { splitPermissions } from './mv2/permissions';
import type {
	ContentScriptSpec,
	ExtensionAction,
	ExtensionManifest,
	NormalizedWarEntry
} from './types';

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function invalid(message: string): ExtensionError {
	return new ExtensionError('invalid-manifest', message);
}

/** `null` (like an absent key) counts as "not specified" for optional fields. */
function isAbsent(value: unknown): boolean {
	return value === undefined || value === null;
}

function optionalStringArray(value: unknown, field: string): string[] | undefined {
	if (isAbsent(value)) return undefined;
	if (!Array.isArray(value)) {
		throw invalid(`"${field}" must be an array of strings.`);
	}
	for (const entry of value) {
		if (typeof entry !== 'string') {
			throw invalid(`"${field}" must be an array of strings.`);
		}
	}
	return [...value];
}

function requiredStringArray(value: unknown, field: string, nonEmpty: boolean): string[] {
	if (isAbsent(value)) {
		throw invalid(`"${field}" is required and must be an array of strings.`);
	}
	const arr = optionalStringArray(value, field);
	if (arr === undefined) {
		throw invalid(`"${field}" is required and must be an array of strings.`);
	}
	if (nonEmpty && arr.length === 0) {
		throw invalid(`"${field}" must be a non-empty array of strings.`);
	}
	return arr;
}

function optionalString(value: unknown, field: string): string | undefined {
	if (isAbsent(value)) return undefined;
	if (typeof value !== 'string') {
		throw invalid(`"${field}" must be a string.`);
	}
	return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
	if (isAbsent(value)) return undefined;
	if (typeof value !== 'boolean') {
		throw invalid(`"${field}" must be a boolean.`);
	}
	return value;
}

function trimDedupeStrings(value: string[] | undefined): string[] | undefined {
	if (value === undefined) return undefined;
	const seen = new Set<string>();
	const result: string[] = [];
	for (const entry of value) {
		const trimmed = entry.trim();
		if (trimmed === '' || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function normalizeApiPermissions(value: string[] | undefined): string[] | undefined {
	if (value === undefined) return undefined;
	const seen = new Set<string>();
	const result: string[] = [];
	for (const entry of value) {
		let trimmed = entry.trim();
		if (trimmed === 'storage.session') trimmed = 'storage';
		if (trimmed === '' || seen.has(trimmed)) continue;
		seen.add(trimmed);
		result.push(trimmed);
	}
	return result;
}

function normalizeHostList(value: string[] | undefined): string[] | undefined {
	return trimDedupeStrings(value);
}

function mergeHostLists(
	existing: string[] | undefined,
	added: string[]
): string[] | undefined {
	if (existing === undefined && added.length === 0) return undefined;
	const merged: string[] = [];
	const seen = new Set<string>();
	for (const entry of [...(existing ?? []), ...added]) {
		const trimmed = entry.trim();
		if (trimmed === '' || seen.has(trimmed)) continue;
		seen.add(trimmed);
		merged.push(trimmed);
	}
	return merged;
}

/**
 * Rewrites a host pattern's path to `/*`, preserving scheme, host, and
 * port. `<all_urls>` and path-less patterns like `urn:*` are unchanged.
 */
function rewriteHostPatternPath(pattern: string): string {
	const trimmed = pattern.trim();
	if (trimmed === '<all_urls>') return trimmed;
	const separator = trimmed.indexOf('://');
	if (separator !== -1) {
		const afterScheme = trimmed.slice(separator + 3);
		const slash = afterScheme.indexOf('/');
		if (slash === -1) return `${trimmed}/*`;
		return `${trimmed.slice(0, separator + 3 + slash)}/*`;
	}
	if (trimmed.startsWith('*.')) {
		const slash = trimmed.indexOf('/');
		if (slash === -1) return `${trimmed}/*`;
		return `${trimmed.slice(0, slash)}/*`;
	}
	return trimmed;
}

const VALID_RUN_AT = new Set(['document_start', 'document_end', 'document_idle']);
const VALID_WORLDS = new Set(['ISOLATED', 'MAIN', 'USER_SCRIPT']);

function normalizeContentScripts(
	value: unknown,
	isMV2 = false
): ContentScriptSpec[] | undefined {
	if (isAbsent(value)) return undefined;
	if (!Array.isArray(value)) {
		throw invalid('"content_scripts" must be an array.');
	}
	return value.map((entry, i) => {
		const field = `content_scripts[${i}]`;
		if (!isPlainObject(entry)) {
			throw invalid(`"${field}" must be an object.`);
		}
		const includeGlobs = optionalStringArray(entry.include_globs, `${field}.include_globs`);
		let matches: string[];
		if (isAbsent(entry.matches)) {
			if (isMV2 && includeGlobs !== undefined && includeGlobs.length > 0) {
				matches = [];
			} else {
				matches = requiredStringArray(entry.matches, `${field}.matches`, true);
			}
		} else {
			matches = requiredStringArray(entry.matches, `${field}.matches`, true);
		}
		const cs: ContentScriptSpec = { matches };
		const excludeMatches = optionalStringArray(entry.exclude_matches, `${field}.exclude_matches`);
		if (excludeMatches !== undefined) cs.exclude_matches = excludeMatches;
		const js = optionalStringArray(entry.js, `${field}.js`);
		const css = optionalStringArray(entry.css, `${field}.css`);
		const hasJs = js !== undefined && js.length > 0;
		const hasCss = css !== undefined && css.length > 0;
		if (!hasJs && !hasCss) {
			throw invalid(`"${field}" must specify at least one of "js" or "css" as a non-empty array.`);
		}
		if (js !== undefined) cs.js = js;
		if (css !== undefined) cs.css = css;
		if (includeGlobs !== undefined) cs.include_globs = includeGlobs;
		const excludeGlobs = optionalStringArray(entry.exclude_globs, `${field}.exclude_globs`);
		if (excludeGlobs !== undefined) cs.exclude_globs = excludeGlobs;
		const matchAboutBlank = optionalBoolean(entry.match_about_blank, `${field}.match_about_blank`);
		if (matchAboutBlank !== undefined) cs.match_about_blank = matchAboutBlank;
		const runAt = optionalString(entry.run_at, `${field}.run_at`);
		if (runAt !== undefined) {
			if (!VALID_RUN_AT.has(runAt)) {
				throw invalid(
					`"${field}.run_at" must be one of "document_start", "document_end", or "document_idle".`
				);
			}
			cs.run_at = runAt;
		}
		const allFrames = optionalBoolean(entry.all_frames, `${field}.all_frames`);
		if (allFrames !== undefined) cs.all_frames = allFrames;
		const world = optionalString(entry.world, `${field}.world`);
		if (world !== undefined) {
			if (!VALID_WORLDS.has(world)) {
				throw invalid(`"${field}.world" must be one of "ISOLATED", "MAIN", or "USER_SCRIPT".`);
			}
			cs.world = world;
		}
		const matchOriginAsFallback = optionalBoolean(
			entry.match_origin_as_fallback,
			`${field}.match_origin_as_fallback`
		);
		if (matchOriginAsFallback !== undefined) cs.match_origin_as_fallback = matchOriginAsFallback;
		// Preserve unknown per-entry keys after the validated fields.
		const validatedKeys = new Set([
			'matches',
			'exclude_matches',
			'js',
			'css',
			'include_globs',
			'exclude_globs',
			'match_about_blank',
			'run_at',
			'all_frames',
			'world',
			'match_origin_as_fallback'
		]);
		for (const [key, val] of Object.entries(entry)) {
			if (!validatedKeys.has(key)) cs[key] = val;
		}
		return cs;
	});
}

type WebAccessibleResourceObject = NormalizedWarEntry;

function normalizeWebAccessibleResources(
	value: unknown,
	isMV2 = false
): ExtensionManifest['web_accessible_resources'] {
	if (isAbsent(value)) return undefined;
	if (!Array.isArray(value)) {
		throw invalid('"web_accessible_resources" must be an array.');
	}
	const normalized: Array<string | WebAccessibleResourceObject> = value.map((entry, i) => {
		const field = `web_accessible_resources[${i}]`;
		// Legacy (MV2-style) string form.
		if (typeof entry === 'string') {
			if (!isMV2) {
				throw invalid(
					`"${field}" must be an object with "resources" and "matches" or "extension_ids" (Manifest V3). String entries are only supported in Manifest V2.`
				);
			}
			if (entry.trim() === '') {
				throw invalid(`"${field}" must be a non-empty string.`);
			}
			return entry;
		}
		if (!isPlainObject(entry)) {
			throw invalid(
				`"${field}" must be a string or an object with "resources" and "matches" or "extension_ids".`
			);
		}
		const resources = requiredStringArray(entry.resources, `${field}.resources`, true);
		for (const resource of resources) {
			if (resource.trim() === '') {
				throw invalid(`"${field}.resources" must contain non-empty strings.`);
			}
		}
		const matches = isAbsent(entry.matches)
			? undefined
			: optionalStringArray(entry.matches, `${field}.matches`);
		const extensionIds = isAbsent(entry.extension_ids)
			? undefined
			: optionalStringArray(entry.extension_ids, `${field}.extension_ids`);
		const hasMatches = matches !== undefined && matches.length > 0;
		const hasExtensionIds = extensionIds !== undefined && extensionIds.length > 0;
		if (hasMatches === hasExtensionIds) {
			throw invalid(
				`"${field}" must specify exactly one of a non-empty "matches" or a non-empty "extension_ids".`
			);
		}
		const obj: WebAccessibleResourceObject = { resources };
		if (matches !== undefined) obj.matches = matches;
		if (extensionIds !== undefined) obj.extension_ids = extensionIds;
		const useDynamicUrl = optionalBoolean(entry.use_dynamic_url, `${field}.use_dynamic_url`);
		if (useDynamicUrl !== undefined) obj.use_dynamic_url = useDynamicUrl;
		return obj;
	});
	if (isMV2) {
		const strings = normalized.filter((entry): entry is string => typeof entry === 'string');
		if (strings.length > 0) {
			if (strings.length === normalized.length) {
				return [{ resources: [...strings], matches: ['<all_urls>'] }];
			}
			// Mixed legacy/MV3 form: group the legacy strings into a single
			// MV3-style entry (at the position of the first string); object
			// entries are left unchanged.
			const grouped: WebAccessibleResourceObject = {
				resources: [...strings],
				matches: ['<all_urls>']
			};
			const mixed: Array<string | WebAccessibleResourceObject> = [];
			let groupedInserted = false;
			for (const entry of normalized) {
				if (typeof entry === 'string') {
					if (!groupedInserted) {
						mixed.push(grouped);
						groupedInserted = true;
					}
				} else {
					mixed.push(entry);
				}
			}
			return mixed as ExtensionManifest['web_accessible_resources'];
		}
	}
	return normalized as ExtensionManifest['web_accessible_resources'];
}

function normalizeBackground(
	value: unknown,
	isMV2 = false
): ExtensionManifest['background'] {
	if (isAbsent(value)) return undefined;
	if (!isPlainObject(value)) {
		throw invalid('"background" must be an object.');
	}
	const serviceWorker = optionalString(value.service_worker, 'background.service_worker');
	if (serviceWorker !== undefined && serviceWorker.trim() === '') {
		throw invalid('"background.service_worker" must be a non-empty string.');
	}
	const page = optionalString(value.page, 'background.page');
	if (page !== undefined && page.trim() === '') {
		throw invalid('"background.page" must be a non-empty string.');
	}
	const type = optionalString(value.type, 'background.type');
	if (type !== undefined && type !== 'module' && type !== 'classic') {
		throw invalid('"background.type" must be "module" or "classic".');
	}
	const scripts = isAbsent(value.scripts)
		? undefined
		: optionalStringArray(value.scripts, 'background.scripts');
	const persistent = optionalBoolean(value.persistent, 'background.persistent');
	if (page !== undefined) {
		if (scripts !== undefined) {
			throw invalid('"background" must not specify both "page" and "scripts".');
		}
		if (serviceWorker !== undefined) {
			throw invalid('"background" must not specify both "page" and "service_worker".');
		}
	}
	if (isMV2) {
		const hasServiceWorker = serviceWorker !== undefined;
		const hasScripts = scripts !== undefined && scripts.length > 0;
		const hasPage = page !== undefined;
		if (!hasServiceWorker && !hasScripts && !hasPage) {
			throw invalid(
				'"background" must specify "service_worker", "scripts", or "page" (Manifest V2 background scripts/page or a Manifest V3 service worker).'
			);
		}
	} else {
		// MV3 `background.page`/`scripts`/`persistent` are rejected before
		// this runs (mv2-unsupported); a present MV3 background must use a
		// service worker.
		if (serviceWorker === undefined) {
			throw invalid(
				'"background.service_worker" is required and must be a non-empty string (Manifest V3).'
			);
		}
	}
	const background: Record<string, unknown> = { ...value };
	if (serviceWorker === undefined) delete background.service_worker;
	else background.service_worker = serviceWorker;
	if (type === undefined) delete background.type;
	else background.type = type;
	if (scripts === undefined) delete background.scripts;
	else background.scripts = scripts;
	if (persistent === undefined) delete background.persistent;
	else background.persistent = persistent;
	if (page === undefined) delete background.page;
	else background.page = page;
	return background as ExtensionManifest['background'];
}

function normalizeAction(value: unknown, field = 'action'): ExtensionAction | undefined {
	if (isAbsent(value)) return undefined;
	if (!isPlainObject(value)) {
		throw invalid(`"${field}" must be an object.`);
	}
	const defaultPopup = optionalString(value.default_popup, `${field}.default_popup`);
	const defaultTitle = optionalString(value.default_title, `${field}.default_title`);
	let defaultIcon: string | Record<string, string> | undefined;
	if (!isAbsent(value.default_icon)) {
		if (typeof value.default_icon === 'string') {
			defaultIcon = value.default_icon;
		} else if (isPlainObject(value.default_icon)) {
			const icon: Record<string, string> = {};
			for (const [size, path] of Object.entries(value.default_icon)) {
				if (typeof path !== 'string') {
					throw invalid(`"${field}.default_icon" must be a string or an object of strings.`);
				}
				icon[size] = path;
			}
			defaultIcon = icon;
		} else {
			throw invalid(`"${field}.default_icon" must be a string or an object of strings.`);
		}
	}
	const action: Record<string, unknown> = { ...value };
	if (defaultPopup === undefined) delete action.default_popup;
	else action.default_popup = defaultPopup;
	if (defaultTitle === undefined) delete action.default_title;
	else action.default_title = defaultTitle;
	if (defaultIcon === undefined) delete action.default_icon;
	else action.default_icon = defaultIcon;
	return action as ExtensionAction;
}

function normalizeIcons(value: unknown): Record<string, string> | undefined {
	if (isAbsent(value)) return undefined;
	if (!isPlainObject(value)) {
		throw invalid('"icons" must be an object mapping sizes to paths.');
	}
	const icons: Record<string, string> = {};
	for (const [size, path] of Object.entries(value)) {
		if (typeof path !== 'string') {
			throw invalid('"icons" must be an object mapping sizes to paths.');
		}
		icons[size] = path;
	}
	return icons;
}

function normalizeOptionsUi(value: unknown): ExtensionManifest['options_ui'] {
	if (isAbsent(value)) return undefined;
	if (!isPlainObject(value)) {
		throw invalid('"options_ui" must be an object.');
	}
	const page = optionalString(value.page, 'options_ui.page');
	if (page === undefined) {
		throw invalid('"options_ui.page" is required and must be a string.');
	}
	const openInTab = optionalBoolean(value.open_in_tab, 'options_ui.open_in_tab');
	const optionsUi: Record<string, unknown> = { ...value, page };
	if (openInTab === undefined) delete optionsUi.open_in_tab;
	else optionsUi.open_in_tab = openInTab;
	return optionsUi as ExtensionManifest['options_ui'];
}

function normalizeSandbox(value: unknown): ExtensionManifest['sandbox'] {
	if (isAbsent(value)) return undefined;
	if (!isPlainObject(value)) {
		throw invalid('"sandbox" must be an object.');
	}
	const pages = optionalStringArray(value.pages, 'sandbox.pages');
	const csp = optionalString(value.content_security_policy, 'sandbox.content_security_policy');
	const sandbox: Record<string, unknown> = { ...value };
	if (pages === undefined) delete sandbox.pages;
	else sandbox.pages = pages;
	if (csp === undefined) delete sandbox.content_security_policy;
	else sandbox.content_security_policy = csp;
	return sandbox as ExtensionManifest['sandbox'];
}

function normalizeOmnibox(value: unknown): ExtensionManifest['omnibox'] {
	if (isAbsent(value)) return undefined;
	if (!isPlainObject(value)) {
		throw invalid('"omnibox" must be an object.');
	}
	const keyword = value.keyword;
	if (typeof keyword !== 'string' || keyword.trim() === '') {
		throw invalid('"omnibox.keyword" must be a non-empty string.');
	}
	return { ...value, keyword } as ExtensionManifest['omnibox'];
}

function normalizeCsp(
	value: unknown,
	isMV2: boolean
): ExtensionManifest['content_security_policy'] {
	if (isAbsent(value)) return undefined;
	if (isMV2) {
		if (typeof value !== 'string') {
			throw invalid('"content_security_policy" must be a string (Manifest V2).');
		}
		return value;
	}
	if (!isPlainObject(value)) {
		throw invalid(
			'"content_security_policy" must be an object with "extension_pages" and/or "sandbox" (Manifest V3).'
		);
	}
	const normalized: Record<string, unknown> = { ...value };
	for (const field of ['extension_pages', 'sandbox'] as const) {
		const fieldValue = optionalString(value[field], `content_security_policy.${field}`);
		if (fieldValue === undefined) delete normalized[field];
		else normalized[field] = fieldValue;
	}
	return normalized as ExtensionManifest['content_security_policy'];
}

const SUGGESTED_KEY_FIELDS = ['default', 'mac', 'windows', 'linux', 'chromeos'] as const;
const VALID_INCOGNITO = new Set(['spanning', 'split', 'inaccessible']);

function normalizeCommands(value: unknown): ExtensionManifest['commands'] {
	if (isAbsent(value)) return undefined;
	if (!isPlainObject(value)) {
		throw invalid('"commands" must be an object.');
	}
	const commands: Record<string, unknown> = {};
	for (const [name, command] of Object.entries(value)) {
		const field = `commands.${name}`;
		if (!isPlainObject(command)) {
			throw invalid(`"${field}" must be an object.`);
		}
		const normalized: Record<string, unknown> = { ...command };
		if (!isAbsent(command.suggested_key)) {
			const suggestedKey = command.suggested_key;
			if (typeof suggestedKey === 'string') {
				normalized.suggested_key = suggestedKey;
			} else if (isPlainObject(suggestedKey)) {
				const normalizedKey: Record<string, unknown> = { ...suggestedKey };
				for (const keyField of SUGGESTED_KEY_FIELDS) {
					if (isAbsent(suggestedKey[keyField])) continue;
					if (typeof suggestedKey[keyField] !== 'string') {
						throw invalid(`"${field}.suggested_key.${keyField}" must be a string.`);
					}
					normalizedKey[keyField] = suggestedKey[keyField];
				}
				normalized.suggested_key = normalizedKey;
			} else {
				throw invalid(
					`"${field}.suggested_key" must be a string or an object with string values.`
				);
			}
		} else {
			delete normalized.suggested_key;
		}
		if (!isAbsent(command.description)) {
			if (typeof command.description !== 'string') {
				throw invalid(`"${field}.description" must be a string.`);
			}
			normalized.description = command.description;
		} else {
			delete normalized.description;
		}
		commands[name] = normalized;
	}
	if (isAbsent(commands._execute_action)) {
		const sourceName = !isAbsent(commands._execute_browser_action)
			? '_execute_browser_action'
			: !isAbsent(commands._execute_page_action)
				? '_execute_page_action'
				: undefined;
		if (sourceName !== undefined) {
			commands._execute_action = {
				...(commands[sourceName] as Record<string, unknown>)
			};
		}
	}
	return commands;
}

function normalizeSidePanel(value: unknown): ExtensionManifest['side_panel'] {
	if (isAbsent(value)) return undefined;
	if (!isPlainObject(value)) {
		throw invalid('"side_panel" must be an object.');
	}
	const defaultPath = value.default_path;
	if (typeof defaultPath !== 'string' || defaultPath.trim() === '') {
		throw invalid('"side_panel.default_path" must be a non-empty string.');
	}
	return { ...value, default_path: defaultPath } as ExtensionManifest['side_panel'];
}

/**
 * String-aware JSONC comment stripper: `//` line comments and `/* ... *\/`
 * block comments outside string literals are replaced with spaces,
 * preserving newlines (and string contents, including escapes) verbatim.
 */
function stripJsonComments(text: string): string {
	let result = '';
	let inString = false;
	let escaped = false;
	let i = 0;
	while (i < text.length) {
		const ch = text[i];
		if (inString) {
			result += ch;
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') inString = false;
			i += 1;
			continue;
		}
		if (ch === '"') {
			inString = true;
			result += ch;
			i += 1;
			continue;
		}
		if (ch === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
				result += ' ';
				i += 1;
			}
			continue;
		}
		if (ch === '/' && text[i + 1] === '*') {
			result += '  ';
			i += 2;
			while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
				result += text[i] === '\n' || text[i] === '\r' ? text[i] : ' ';
				i += 1;
			}
			if (i < text.length) {
				result += '  ';
				i += 2;
			}
			continue;
		}
		result += ch;
		i += 1;
	}
	return result;
}

function isValidManifestVersionString(version: string): boolean {
	const parts = version.split('.');
	if (parts.length < 1 || parts.length > 4) return false;
	for (const part of parts) {
		if (!/^(0|[1-9]\d*)$/.test(part)) return false;
		if (Number(part) > 65535) return false;
	}
	return true;
}

function decodeBase64ToBytes(value: string): Uint8Array | null {
	// Tolerate PEM armour, whitespace, base64url alphabet, and missing
	// padding; Chrome `key` values are bare base64 SPKI DER.
	let text = value;
	if (text.includes('-----BEGIN')) {
		const match = /-----BEGIN[^-----]*-----([\s\S]*?)(?:-----END|$)/.exec(text);
		if (!match) return null;
		text = match[1];
	}
	const cleaned = text.replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
	if (cleaned === '') return null;
	const unpadded = cleaned.replace(/=+$/, '');
	if (unpadded === '' || !/^[A-Za-z0-9+/]+$/.test(unpadded)) return null;
	const padded = unpadded + '='.repeat((4 - (unpadded.length % 4)) % 4);
	const BufferCtor: any = (globalThis as any).Buffer;
	if (BufferCtor && typeof BufferCtor.from === 'function') {
		try {
			return new Uint8Array(BufferCtor.from(padded, 'base64'));
		} catch {
			return null;
		}
	}
	const atobFn: any = (globalThis as any).atob;
	if (typeof atobFn === 'function') {
		try {
			const binary = atobFn(padded);
			const bytes = new Uint8Array(binary.length);
			for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
			return bytes;
		} catch {
			return null;
		}
	}
	return null;
}

/**
 * Derive the Chrome extension ID from a manifest `key` (base64 SPKI DER):
 * SHA-256 of the DER bytes, first 16 bytes hex-encoded with each nibble
 * mapped 0-15 (`0-9a-f`) to `a-p`. Returns `null` for a non-string,
 * empty, undecodable, or unhashable key so callers can fall back to a
 * generated ID. Async because WebCrypto `subtle.digest` is async
 * (available in browsers and Node 19+ via `globalThis.crypto`).
 */
export async function deriveExtensionIdFromKey(
	keyBase64: string
): Promise<string | null> {
	if (typeof keyBase64 !== 'string') return null;
	const der = decodeBase64ToBytes(keyBase64);
	if (!der || der.length === 0) return null;
	const subtle: any = (globalThis as any).crypto?.subtle;
	if (!subtle || typeof subtle.digest !== 'function') return null;
	let digest: ArrayBuffer;
	try {
		digest = await subtle.digest(
			'SHA-256',
			der.buffer.slice(der.byteOffset, der.byteOffset + der.byteLength) as ArrayBuffer
		);
	} catch {
		return null;
	}
	const bytes = new Uint8Array(digest);
	if (bytes.length < 16) return null;
	let id = '';
	for (let i = 0; i < 16; i++) {
		const byte = bytes[i];
		id += String.fromCharCode(97 + (byte >> 4));
		id += String.fromCharCode(97 + (byte & 0x0f));
	}
	return id;
}

/**
 * Parse and validate a `manifest.json` document.
 *
 * Manifest V2 and V3 are supported. A non-integer `manifest_version`
 * (including a missing one) throws `invalid-manifest`; an integer other
 * than 2 or 3 throws `mv2-unsupported`. MV2-only background keys
 * (`scripts`/`page`/`persistent`) still throw `mv2-unsupported` in an
 * MV3 manifest, while MV2/MV3/Firefox `browser_action`/`page_action`
 * normalize into `action` in both versions. `//` and `/* ... *\/`
 * comments are stripped (string-aware) before parsing; trailing commas
 * remain an error. Parse failures throw curated messages that never
 * embed the raw engine error. Optional fields set to `null` count as
 * absent. Unknown top-level fields are preserved untouched. MV2
 * manifests are normalized toward the MV3 shape: host patterns move
 * from `permissions` to `host_permissions` (paths rewritten to `/*`),
 * and string `web_accessible_resources` become MV3 objects scoped to
 * `<all_urls>`.
 */
export function parseExtensionManifest(text: string): ExtensionManifest {
	if (typeof text !== 'string') {
		throw invalid('Manifest must be a JSON string.');
	}
	const withoutLeadingBomWhitespace = text.replace(/^[\s\uFEFF]+/, '');
	if (withoutLeadingBomWhitespace.startsWith('<')) {
		throw invalid(
			'manifest.json is not JSON — it looks like XML/HTML. Chrome extensions use a JSON manifest.json in the unpacked folder.'
		);
	}
	let raw: unknown;
	try {
		raw = JSON.parse(stripJsonComments(withoutLeadingBomWhitespace));
	} catch {
		throw invalid(
			'manifest.json is not valid JSON. Check for trailing commas or syntax errors.'
		);
	}
	if (!isPlainObject(raw)) {
		throw invalid('Manifest must be a JSON object.');
	}
	if (
		typeof raw.manifest_version !== 'number' ||
		!Number.isInteger(raw.manifest_version)
	) {
		throw invalid('manifest_version must be the integer 2 or 3.');
	}
	if (raw.manifest_version !== 2 && raw.manifest_version !== 3) {
		throw new ExtensionError(
			'mv2-unsupported',
			`Unsupported manifest_version ${raw.manifest_version}: only Manifest V2 and V3 extensions are supported.`
		);
	}
	const isMV2 = raw.manifest_version === 2;
	const isMV3 = raw.manifest_version === 3;
	// MV2-only background keys are rejected alongside manifest_version 3
	// (they are legitimate, and normalized below, in a Manifest V2
	// manifest). `browser_action`/`page_action` are not rejected: MV3
	// Firefox manifests use them and they normalize into `action` below.
	if (isMV3) {
		if (isPlainObject(raw.background)) {
			for (const key of ['scripts', 'page', 'persistent'] as const) {
				if (key in raw.background && !isAbsent(raw.background[key])) {
					throw new ExtensionError(
						'mv2-unsupported',
						`Manifest V2 key "background.${key}" is not supported in Manifest V3. Background code now runs in a service worker: move it to "background.service_worker".`
					);
				}
			}
		}
	}
	if (typeof raw.name !== 'string' || raw.name.trim() === '') {
		throw invalid('Manifest "name" is required and must be a non-empty string.');
	}
	if (typeof raw.version !== 'string' || raw.version.trim() === '') {
		throw invalid('Manifest "version" is required and must be a non-empty string.');
	}
	const name = raw.name.trim();
	const version = raw.version.trim();
	if (!isValidManifestVersionString(version)) {
		throw invalid(
			'Manifest "version" must be 1-4 dot-separated integers between 0 and 65535, without leading zeros.'
		);
	}

	const result: Record<string, unknown> = { ...raw };
	result.name = name;
	result.version = version;
	const setOrDelete = (key: string, v: unknown): void => {
		if (v === undefined) delete result[key];
		else result[key] = v;
	};

	setOrDelete('description', optionalString(raw.description, 'description'));

	const rawPermissions = optionalStringArray(raw.permissions, 'permissions');
	const rawHostPermissions = optionalStringArray(raw.host_permissions, 'host_permissions');
	const rawOptionalPermissions = optionalStringArray(
		raw.optional_permissions,
		'optional_permissions'
	);
	const rawOptionalHostPermissions = optionalStringArray(
		raw.optional_host_permissions,
		'optional_host_permissions'
	);
	let permissions: string[] | undefined;
	let hostPermissions: string[] | undefined;
	let optionalPermissions: string[] | undefined;
	let optionalHostPermissions: string[] | undefined;
	if (isMV2) {
		// In Manifest V2 host patterns lived in `permissions` /
		// `optional_permissions`; move them to the host fields with the
		// path rewritten to `/*` (shared splitter: trim/dedupe/classify).
		const split = splitPermissions(rawPermissions ?? []);
		permissions = rawPermissions === undefined ? undefined : split.api;
		hostPermissions = mergeHostLists(
			normalizeHostList(rawHostPermissions),
			split.hosts.map(rewriteHostPatternPath)
		);
		const splitOptional = splitPermissions(rawOptionalPermissions ?? []);
		optionalPermissions =
			rawOptionalPermissions === undefined ? undefined : splitOptional.api;
		optionalHostPermissions = mergeHostLists(
			normalizeHostList(rawOptionalHostPermissions),
			splitOptional.hosts.map(rewriteHostPatternPath)
		);
	} else {
		permissions = normalizeApiPermissions(rawPermissions);
		hostPermissions = normalizeHostList(rawHostPermissions);
		optionalPermissions = normalizeApiPermissions(rawOptionalPermissions);
		optionalHostPermissions = normalizeHostList(rawOptionalHostPermissions);
	}
	setOrDelete('permissions', permissions);
	setOrDelete('optional_permissions', optionalPermissions);
	setOrDelete('host_permissions', hostPermissions);
	setOrDelete('optional_host_permissions', optionalHostPermissions);

	setOrDelete('background', normalizeBackground(raw.background, isMV2));
	// `browser_action`/`page_action` (MV2, and Firefox MV3) are kept
	// (validated like `action`) and derive `action` as
	// action ?? browser_action ?? page_action.
	setOrDelete('browser_action', normalizeAction(raw.browser_action, 'browser_action'));
	setOrDelete('page_action', normalizeAction(raw.page_action, 'page_action'));
	const actionSource = raw.action ?? raw.browser_action ?? raw.page_action;
	const actionField = !isAbsent(raw.action)
		? 'action'
		: !isAbsent(raw.browser_action)
			? 'browser_action'
			: 'page_action';
	setOrDelete('action', normalizeAction(actionSource, actionField));
	setOrDelete('content_scripts', normalizeContentScripts(raw.content_scripts, isMV2));
	setOrDelete(
		'web_accessible_resources',
		normalizeWebAccessibleResources(raw.web_accessible_resources, isMV2)
	);
	setOrDelete('options_page', optionalString(raw.options_page, 'options_page'));
	setOrDelete('options_ui', normalizeOptionsUi(raw.options_ui));
	setOrDelete('icons', normalizeIcons(raw.icons));
	for (const field of [
		'default_locale',
		'update_url',
		'key',
		'minimum_chrome_version',
		'devtools_page',
		'homepage_url',
		'short_name'
	] as const) {
		setOrDelete(field, optionalString(raw[field], field));
	}
	setOrDelete('sandbox', normalizeSandbox(raw.sandbox));
	setOrDelete('omnibox', normalizeOmnibox(raw.omnibox));
	setOrDelete('content_security_policy', normalizeCsp(raw.content_security_policy, isMV2));
	setOrDelete('commands', normalizeCommands(raw.commands));
	const incognito = optionalString(raw.incognito, 'incognito');
	if (incognito !== undefined && !VALID_INCOGNITO.has(incognito)) {
		throw invalid('"incognito" must be one of "spanning", "split", or "inaccessible".');
	}
	setOrDelete('incognito', incognito);
	setOrDelete('side_panel', normalizeSidePanel(raw.side_panel));

	return result as unknown as ExtensionManifest;
}

// Permissions recognized by Chrome / MV3 extensions. Anything else is
// reported as a soft warning rather than rejected, since the platform keeps
// adding permissions and extensions may request site/vendor-specific ones.
const KNOWN_PERMISSIONS = new Set<string>([
	'activeTab',
	'alarms',
	'audioCapture',
	'autofill',
	'background',
	'bookmarks',
	'browserSettings',
	'browsingData',
	'capturedTabs',
	'certificateProvider',
	'clipboardRead',
	'clipboardWrite',
	'contentSettings',
	'contextMenus',
	'cookies',
	'debugger',
	'declarativeContent',
	'declarativeNetRequest',
	'declarativeNetRequestFeedback',
	'declarativeNetRequestWithHostAccess',
	'desktopCapture',
	'documentScan',
	'downloads',
	'enterprise.deviceAttributes',
	'enterprise.hardwarePlatform',
	'enterprise.networkingAttributes',
	'enterprise.platformKeys',
	'favicon',
	'fileBrowserHandler',
	'fileSystemProvider',
	'fontSettings',
	'gcm',
	'geolocation',
	'history',
	'identity',
	'idle',
	'languageModel',
	'management',
	'menus',
	'nativeMessaging',
	'notifications',
	'offscreen',
	'pageCapture',
	'permissions',
	'power',
	'printerProvider',
	'privacy',
	'proxy',
	'scripting',
	'search',
	'sessions',
	'sidePanel',
	'storage',
	'storage.session',
	'system.cpu',
	'system.display',
	'system.memory',
	'system.storage',
	'tabCapture',
	'tabGroups',
	'tabs',
	'theme',
	'topSites',
	'tts',
	'ttsEngine',
	'unlimitedStorage',
	'videoCapture',
	'webAuthentication',
	'webNavigation',
	'webRequest',
	'webRequestAuthProvider',
	'webRequestBlocking',
	'windows'
]);

function looksLikeHostPattern(permission: string): boolean {
	return (
		permission === '<all_urls>' ||
		/^(?:\*|[a-z][a-z0-9+.-]*):\/\//i.test(permission) ||
		permission.startsWith('*.') ||
		/^urn:/i.test(permission)
	);
}

function stringArrayOf(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((entry): entry is string => typeof entry === 'string');
}

// Permissions whose features need host access to sites to work at all.
const HOST_DEPENDENT_PERMISSIONS = new Set([
	'scripting',
	'tabs',
	'cookies',
	'webRequest',
	'webRequestBlocking',
	'webRequestAuthProvider',
	'declarativeNetRequestWithHostAccess'
]);

// `declarativeNetRequest` is supported statically (host request-rules
// engine honors declarative_net_request rulesets), so it must not appear
// here; `webRequestBlocking` gets its own known-limitation note below.
const UNSUPPORTED_PERMISSIONS = ['offscreen', 'sidePanel'] as const;

/**
 * Soft, non-fatal issues with an already-parsed manifest: unknown
 * permissions, host patterns placed in `permissions` /
 * `optional_permissions` instead of the host fields, invalid match
 * patterns, unsupported features, a `__MSG_` name with no
 * `default_locale`, and (only when a host-dependent feature is declared)
 * a missing `host_permissions` declaration.
 */
export function manifestWarnings(m: ExtensionManifest): string[] {
	const warnings: string[] = [];
	if (!isPlainObject(m)) {
		return ['Manifest is missing or is not an object.'];
	}
	const record = m as Record<string, unknown>;
	const isMV3 = record.manifest_version === 3;

	const nameValue = typeof record.name === 'string' ? record.name.trim() : '';
	const defaultLocale =
		typeof record.default_locale === 'string' && record.default_locale.trim() !== '';
	if (nameValue.includes('__MSG_') && !defaultLocale) {
		warnings.push(
			'Manifest "name" uses __MSG_ localization but no "default_locale" is declared; the localized name cannot be resolved.'
		);
	}

	const permissionTexts = [
		...stringArrayOf(record.permissions),
		...stringArrayOf(record.optional_permissions)
	];
	const seenPermissions = new Set<string>();
	for (const permission of stringArrayOf(record.permissions)) {
		if (seenPermissions.has(permission)) continue;
		seenPermissions.add(permission);
		if (looksLikeHostPattern(permission)) {
			if (isMV3) {
				warnings.push(
					`Permission "${permission}" looks like a host permission; move it to "host_permissions" (Manifest V3).`
				);
			}
		} else if (!KNOWN_PERMISSIONS.has(permission)) {
			warnings.push(`Unknown permission: "${permission}".`);
		}
	}
	for (const permission of stringArrayOf(record.optional_permissions)) {
		if (seenPermissions.has(permission)) continue;
		seenPermissions.add(permission);
		if (looksLikeHostPattern(permission)) {
			if (isMV3) {
				warnings.push(
					`Optional permission "${permission}" looks like a host permission; move it to "optional_host_permissions" (Manifest V3).`
				);
			}
		} else if (!KNOWN_PERMISSIONS.has(permission)) {
			warnings.push(`Unknown permission: "${permission}".`);
		}
	}

	const seenPatterns = new Set<string>();
	const warnInvalidPatterns = (label: string, patterns: string[]): void => {
		for (const pattern of patterns) {
			const seenKey = `${label}:${pattern}`;
			if (seenPatterns.has(seenKey)) continue;
			seenPatterns.add(seenKey);
			if (parseMatchPattern(pattern) === null) {
				warnings.push(`Invalid match pattern "${pattern}" in ${label}.`);
			}
		}
	};
	warnInvalidPatterns('"host_permissions"', stringArrayOf(record.host_permissions));
	warnInvalidPatterns(
		'"optional_host_permissions"',
		stringArrayOf(record.optional_host_permissions)
	);
	if (Array.isArray(record.content_scripts)) {
		for (const entry of record.content_scripts) {
			if (!isPlainObject(entry)) continue;
			warnInvalidPatterns('"content_scripts" matches', stringArrayOf(entry.matches));
			warnInvalidPatterns(
				'"content_scripts" exclude_matches',
				stringArrayOf(entry.exclude_matches)
			);
		}
	}

	if (typeof record.devtools_page === 'string' && record.devtools_page.trim() !== '') {
		warnings.push('"devtools_page" is declared but devtools pages are not supported.');
	}
	if (!isAbsent(record.side_panel)) {
		warnings.push('"side_panel" is declared but side panel UI support is limited.');
	}
	for (const permission of UNSUPPORTED_PERMISSIONS) {
		if (!permissionTexts.includes(permission)) continue;
		if (permission === 'offscreen') {
			warnings.push(
				'Permission "offscreen" is declared but offscreen documents are not supported (no offscreen documents).'
			);
		} else if (permission === 'sidePanel') {
			warnings.push(
				'Permission "sidePanel" is declared but side panel UI support is limited ("side_panel" is not fully supported).'
			);
		} else {
			warnings.push(`Permission "${permission}" is not supported.`);
		}
	}
	// declarative_net_request / declarativeNetRequest are supported
	// statically by the host request-rules engine: no warning.
	if (permissionTexts.includes('webRequestBlocking')) {
		warnings.push(
			'Permission "webRequestBlocking" is declared but webRequest listeners are not fired (request blocking via declarativeNetRequest rulesets is supported).'
		);
	}
	const sandboxRecord = isPlainObject(record.sandbox) ? record.sandbox : undefined;
	if (
		sandboxRecord &&
		Array.isArray(sandboxRecord.pages) &&
		sandboxRecord.pages.length > 0
	) {
		warnings.push(
			'"sandbox.pages" is declared but sandbox page serving ("sandbox") is limited.'
		);
	} else if (!isAbsent(record.sandbox)) {
		warnings.push('"sandbox" pages are declared but sandboxed pages are not supported.');
	}
	if (!isAbsent(record.chrome_url_overrides)) {
		warnings.push(
			'"chrome_url_overrides" is declared but chrome_url_overrides support is partially supported (newtab only).'
		);
	}
	if (!isAbsent(record.externally_connectable)) {
		warnings.push(
			'"externally_connectable" is declared but externally_connectable external connections are not supported.'
		);
	}
	if (!isAbsent(record.oauth2)) {
		warnings.push('"oauth2" is declared but oauth2 authentication is not supported.');
	}
	if (!isAbsent(record.managed_schema)) {
		warnings.push(
			'"managed_schema" is declared but managed_schema storage policies are not supported.'
		);
	}
	if (!isAbsent(record.file_browser_handlers)) {
		warnings.push(
			'"file_browser_handlers" is declared but file_browser_handlers are not supported.'
		);
	}
	if (!isAbsent(record.minimum_chrome_version)) {
		warnings.push(
			'"minimum_chrome_version" is declared but minimum_chrome_version is not enforced.'
		);
	}
	if (!isAbsent(record.incognito)) {
		warnings.push('"incognito" is declared but incognito mode handling is not enforced.');
	}
	if (!isAbsent(record.update_url)) {
		warnings.push(
			'"update_url" is declared but no extension updater is available (update_url is not enforced).'
		);
	}

	const hasContentScripts =
		Array.isArray(record.content_scripts) && record.content_scripts.length > 0;
	const hasHostDependentPermission = permissionTexts.some(
		(permission) => HOST_DEPENDENT_PERMISSIONS.has(permission) || permission === 'scripting'
	);
	if (
		(hasContentScripts || hasHostDependentPermission) &&
		stringArrayOf(record.host_permissions).length === 0
	) {
		warnings.push(
			'No "host_permissions" declared; the extension will not have host access to any sites.'
		);
	}
	return warnings;
}

/**
 * Human-readable name for a manifest. `__MSG_<key>__` tokens anywhere in
 * the name are resolved against the optional message catalog
 * (case-insensitive keys; plain-string catalog values are accepted);
 * unresolved keys fall back to the raw key text. A malformed trailing
 * `__MSG_<key>` (no closing `__`) is stripped to its key, as before.
 */
export function extensionDisplayName(
	m: ExtensionManifest,
	messages?: Record<string, unknown>,
	uiLanguage?: string
): string {
	const name = isPlainObject(m) ? (m as Record<string, unknown>).name : undefined;
	if (typeof name !== 'string' || name.trim() === '') return '';
	const trimmed = name.trim();
	if (!trimmed.includes('__MSG_')) return name;
	const localized = localizeManifestField(
		trimmed,
		(messages ?? {}) as Parameters<typeof localizeManifestField>[1],
		uiLanguage
	);
	if (localized.startsWith('__MSG_')) {
		let key = localized.slice('__MSG_'.length);
		if (key.endsWith('__')) key = key.slice(0, -2);
		return key === '' ? trimmed : key;
	}
	return localized;
}
