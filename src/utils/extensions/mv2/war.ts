import { matchPattern } from '../matchPattern';
import type { ExtensionManifest } from '../types';

/** A single normalized `web_accessible_resources` entry. */
export interface NormalizedWarEntry {
	resources: string[];
	matches: string[];
	extension_ids?: string[];
	use_dynamic_url?: boolean;
}

export interface ParsedExtensionUrl {
	extId: string;
	path: string;
}

export interface WebAccessibleOptions {
	requesterExtensionId?: string;
	ownerExtensionId?: string;
	requesterExtId?: string;
	ownerExtId?: string;
	requesterUrl?: string;
	requesterOrigin?: string;
	[key: string]: unknown;
}

function stringArray(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.filter((entry): entry is string => typeof entry === 'string');
}

function safeDecode(segment: string): string {
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

function stripQueryAndFragment(value: string): string {
	let cut = value.length;
	const query = value.indexOf('?');
	const fragment = value.indexOf('#');
	if (query !== -1) cut = Math.min(cut, query);
	if (fragment !== -1) cut = Math.min(cut, fragment);
	return value.slice(0, cut);
}

/** Decodes each segment tolerantly and resolves ./ ../ via a clamped stack. */
function normalizePathSegments(rawPath: string): string {
	const stack: string[] = [];
	for (const rawSegment of rawPath.split('/')) {
		// Re-split after decoding so encoded separators (%2F) and encoded
		// dot segments (%2e%2e) normalize like their literal forms.
		for (const segment of safeDecode(rawSegment).split('/')) {
			if (segment === '' || segment === '.') {
				continue;
			}
			if (segment === '..') {
				stack.pop();
				continue;
			}
			stack.push(segment);
		}
	}
	return stack.join('/');
}

/**
 * Parses `chrome-extension://<id>/<path>` URLs. The path is decoded
 * tolerantly, stripped of query/fragment, and normalized via a clamped
 * stack (leading `/` stripped). Returns null for non-extension URLs or
 * URLs without a usable extension id; never throws.
 */
export function parseExtensionUrl(url: string): ParsedExtensionUrl | null {
	try {
		if (typeof url !== 'string') {
			return null;
		}
		const trimmed = stripQueryAndFragment(url.trim()).replace(/\\/g, '/');
		if (!trimmed) {
			return null;
		}
		const match = /^chrome-extension:\/\/([^/]+)(?:\/([\s\S]*))?$/i.exec(trimmed);
		if (!match) {
			return null;
		}
		const extId = safeDecode(match[1]);
		if (!extId || /[\s/:]/.test(extId)) {
			return null;
		}
		return { extId, path: normalizePathSegments(match[2] ?? '') };
	} catch {
		return null;
	}
}

/**
 * Normalizes a manifest's `web_accessible_resources` to MV3-style entries.
 *
 * MV3 object entries are preserved (with non-string `resources`/`matches`
 * items dropped and a missing/invalid `matches` becoming `[]`);
 * `extension_ids` (when an array) and a boolean `use_dynamic_url` are
 * passed through. Legacy MV2 string entries are collected into a single
 * entry matching `<all_urls>`, but only for MV2: when the manifest (or the
 * optional `manifestVersion` argument) says MV3, string entries are
 * ignored. An unspecified version is treated as legacy, for backwards
 * compatibility. Invalid manifests and invalid entries yield no entries;
 * never throws.
 */
export function normalizedWarEntries(
	manifest: any,
	manifestVersion?: number | { manifestVersion?: number; manifest_version?: number }
): NormalizedWarEntry[] {
	try {
		if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
			return [];
		}
		let version: unknown = manifestVersion;
		if (version && typeof version === 'object') {
			const opts = version as { manifestVersion?: unknown; manifest_version?: unknown };
			version = opts.manifestVersion ?? opts.manifest_version;
		}
		if (version === undefined || version === null) {
			version = (manifest as ExtensionManifest).manifest_version;
		}
		const isMv3 = version === 3 || version === '3';

		const war: unknown = (manifest as ExtensionManifest).web_accessible_resources;
		if (!Array.isArray(war)) {
			return [];
		}
		const entries: NormalizedWarEntry[] = [];
		let stringResources: string[] | null = null;
		for (const entry of war) {
			if (typeof entry === 'string') {
				if (isMv3) {
					continue;
				}
				if (stringResources === null) {
					stringResources = [];
					entries.push({ resources: stringResources, matches: ['<all_urls>'] });
				}
				stringResources.push(entry);
				continue;
			}
			if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
				continue;
			}
			if (!Array.isArray((entry as { resources?: unknown }).resources)) {
				continue;
			}
			const obj = entry as {
				resources: unknown;
				matches?: unknown;
				extension_ids?: unknown;
				use_dynamic_url?: unknown;
			};
			const normalized: NormalizedWarEntry = {
				resources: stringArray(obj.resources),
				matches: stringArray(obj.matches)
			};
			if (Array.isArray(obj.extension_ids)) {
				normalized.extension_ids = stringArray(obj.extension_ids);
			}
			if (typeof obj.use_dynamic_url === 'boolean') {
				normalized.use_dynamic_url = obj.use_dynamic_url;
			}
			entries.push(normalized);
		}
		return entries;
	} catch {
		return [];
	}
}

function normalizeResourcePattern(glob: string): string {
	if (typeof glob !== 'string') {
		return '';
	}
	let pattern = glob.trim().replace(/\\/g, '/');
	if (!pattern) {
		return '';
	}
	pattern = pattern.replace(/^chrome-extension:\/\/[^/]+(?:\/|$)/i, '');
	return normalizePathSegments(pattern);
}

function normalizeResourceInput(value: string): string {
	const trimmed = value.trim();
	if (!trimmed) {
		return '';
	}
	const parsed = parseExtensionUrl(trimmed);
	if (parsed) {
		return parsed.path;
	}
	if (/^chrome-extension:/i.test(trimmed.replace(/\\/g, '/'))) {
		return '';
	}
	const withoutQuery = stripQueryAndFragment(trimmed).replace(/\\/g, '/');
	return normalizePathSegments(withoutQuery);
}

/**
 * Anchored glob match where `*` matches any characters (including `/`).
 * Linear two-pointer wildcard matching with backtracking — no regex, so
 * adversarial patterns cannot blow up. The pattern is normalized (leading
 * slashes/dot segments stripped, `../` clamped, segments decoded) and
 * `value` is expected to be normalized already by the caller.
 */
function resourceGlobMatches(glob: string, value: string): boolean {
	const pattern = normalizeResourcePattern(glob);
	if (!pattern) {
		return false;
	}
	let p = 0;
	let v = 0;
	let starIndex = -1;
	let matchIndex = 0;
	while (v < value.length) {
		if (p < pattern.length && pattern[p] === value[v]) {
			p++;
			v++;
		} else if (p < pattern.length && pattern[p] === '*') {
			starIndex = p++;
			matchIndex = v;
		} else if (starIndex !== -1) {
			p = starIndex + 1;
			matchIndex++;
			v = matchIndex;
		} else {
			return false;
		}
	}
	while (p < pattern.length && pattern[p] === '*') {
		p++;
	}
	return p === pattern.length;
}

function firstString(...values: unknown[]): string | undefined {
	for (const value of values) {
		if (typeof value === 'string' && value.length > 0) {
			return value;
		}
	}
	return undefined;
}

function entriesAndOwners(ext: any): { entries: NormalizedWarEntry[]; ownerIds: string[] } {
	const ownerIds: string[] = [];
	const addOwner = (value: unknown): void => {
		if (typeof value === 'string' && value.length > 0 && !ownerIds.includes(value)) {
			ownerIds.push(value);
		}
	};
	try {
		if (Array.isArray(ext)) {
			// Already-normalized entries (or a raw WAR array) were passed directly.
			return { entries: normalizedWarEntries({ web_accessible_resources: ext }), ownerIds };
		}
		if (!ext || typeof ext !== 'object') {
			return { entries: [], ownerIds };
		}
		addOwner(ext.id);
		if (Array.isArray(ext.entries)) {
			return { entries: normalizedWarEntries({ web_accessible_resources: ext.entries }), ownerIds };
		}
		const manifest =
			ext.manifest && typeof ext.manifest === 'object' ? ext.manifest : ext;
		addOwner((manifest as any).id);
		const version =
			ext.manifestVersion ?? ext.manifest_version ?? manifest.manifest_version;
		return { entries: normalizedWarEntries(manifest, version), ownerIds };
	} catch {
		return { entries: [], ownerIds };
	}
}

function isBareExtensionId(value: string): boolean {
	const trimmed = value.trim();
	return trimmed.length > 0 && !/[\s/:?#\\]/.test(trimmed);
}

/**
 * Tests whether a resource is web-accessible.
 *
 * `ext` is `{ manifest }` (a bare manifest or a normalized entries array
 * are also accepted). `resourcePathOrUrl` may be a plain path or a
 * `chrome-extension://<id>/<path>` URL; it is normalized (decoded, query/
 * fragment stripped, ./ ../ resolved with clamping) before glob matching,
 * where `*` is the only wildcard. The requester may be given as an origin
 * URL, a `chrome-extension://` URL, or a bare extension id in the third
 * argument, and/or via `opts.requesterExtensionId`.
 *
 * An entry grants access when its resource glob matches and either its
 * `extension_ids` contains the requester extension id or one of its
 * `matches` patterns matches the requester URL via `matchPattern`. When
 * `opts.requesterExtensionId` equals `opts.ownerExtensionId` (or the
 * extension's own id), any listed resource is accessible. Entries with an
 * empty `matches` array and no usable `extension_ids` never match.
 * Invalid inputs return false; never throws.
 */
export function isWebAccessible(
	ext: { manifest: any } | any,
	resourcePathOrUrl: string,
	requesterUrlOrOpts?: string | WebAccessibleOptions | null,
	opts?: WebAccessibleOptions
): boolean {
	try {
		if (typeof resourcePathOrUrl !== 'string' || resourcePathOrUrl.trim().length === 0) {
			return false;
		}
		const resource = normalizeResourceInput(resourcePathOrUrl);
		if (!resource) {
			return false;
		}

		let requesterUrl: string | undefined;
		let mergedOpts: WebAccessibleOptions = {};
		if (typeof requesterUrlOrOpts === 'string') {
			requesterUrl = requesterUrlOrOpts;
		} else if (requesterUrlOrOpts && typeof requesterUrlOrOpts === 'object') {
			mergedOpts = { ...requesterUrlOrOpts };
		}
		if (opts && typeof opts === 'object') {
			mergedOpts = { ...mergedOpts, ...opts };
		}
		if (requesterUrl === undefined) {
			requesterUrl = firstString(
				mergedOpts.requesterUrl,
				mergedOpts.requesterOrigin,
				(mergedOpts as any).origin,
				(mergedOpts as any).url,
				(mergedOpts as any).requester
			);
		}
		if (requesterUrl !== undefined && typeof requesterUrl !== 'string') {
			requesterUrl = undefined;
		}

		const { entries, ownerIds } = entriesAndOwners(ext);
		if (entries.length === 0) {
			return false;
		}

		const resourceMatches = (entry: NormalizedWarEntry): boolean =>
			Array.isArray(entry.resources) &&
			entry.resources.some(
				resourcePattern =>
					typeof resourcePattern === 'string' &&
					resourceGlobMatches(resourcePattern, resource)
			);
		const listed = entries.some(resourceMatches);
		if (!listed) {
			return false;
		}

		// Resolve the requester's extension id, if any.
		let requesterExtensionId = firstString(
			mergedOpts.requesterExtensionId,
			mergedOpts.requesterExtId,
			(mergedOpts as any).requesterId,
			(mergedOpts as any).requester_id
		);
		if (!requesterExtensionId && requesterUrl) {
			const parsedRequester = parseExtensionUrl(requesterUrl);
			if (parsedRequester) {
				requesterExtensionId = parsedRequester.extId;
			} else if (isBareExtensionId(requesterUrl)) {
				requesterExtensionId = requesterUrl.trim();
			}
		}

		// Resolve owner extension id(s): explicit opts win, then the ext
		// object, then the id embedded in a chrome-extension resource URL.
		const owners: string[] = [...ownerIds];
		const addOwner = (value: unknown): void => {
			if (typeof value === 'string' && value.length > 0 && !owners.includes(value)) {
				owners.push(value);
			}
		};
		addOwner(
			firstString(
				mergedOpts.ownerExtensionId,
				mergedOpts.ownerExtId,
				(mergedOpts as any).ownerId,
				(mergedOpts as any).owner_id
			)
		);
		const parsedResource = parseExtensionUrl(resourcePathOrUrl);
		if (parsedResource) {
			addOwner(parsedResource.extId);
		}

		// Same-extension requests may access any listed resource.
		if (requesterExtensionId && owners.includes(requesterExtensionId)) {
			return true;
		}

		for (const entry of entries) {
			if (!resourceMatches(entry)) {
				continue;
			}
			if (
				requesterExtensionId &&
				Array.isArray(entry.extension_ids) &&
				entry.extension_ids.includes(requesterExtensionId)
			) {
				return true;
			}
			if (
				requesterUrl &&
				Array.isArray(entry.matches) &&
				entry.matches.some(
					pattern => typeof pattern === 'string' && matchPattern(pattern, requesterUrl as string)
				)
			) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	}
}
