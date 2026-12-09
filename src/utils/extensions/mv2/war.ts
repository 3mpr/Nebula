import { matchPattern } from '../matchPattern';
import type { ExtensionManifest } from '../types';

/** A single normalized `web_accessible_resources` entry. */
export interface NormalizedWarEntry {
	resources: string[];
	matches: string[];
}

function stringArray(value: unknown): string[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.filter((entry): entry is string => typeof entry === 'string');
}

/**
 * Normalizes a manifest's `web_accessible_resources` to MV3-style entries.
 *
 * MV3 object entries are preserved (with non-string `resources`/`matches`
 * items dropped and a missing/invalid `matches` becoming `[]`). Legacy MV2
 * string entries are collected into a single entry matching `<all_urls>`.
 * Invalid manifests and invalid entries yield no entries; never throws.
 */
export function normalizedWarEntries(manifest: any): NormalizedWarEntry[] {
	try {
		if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
			return [];
		}
		const war: unknown = (manifest as ExtensionManifest).web_accessible_resources;
		if (!Array.isArray(war)) {
			return [];
		}
		const entries: NormalizedWarEntry[] = [];
		let stringResources: string[] | null = null;
		for (const entry of war) {
			if (typeof entry === 'string') {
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
			const obj = entry as { resources: unknown; matches?: unknown };
			entries.push({
				resources: stringArray(obj.resources),
				matches: stringArray(obj.matches)
			});
		}
		return entries;
	} catch {
		return [];
	}
}

function stripLeadingSlashes(value: string): string {
	return value.replace(/^\/+/, '');
}

function escapeRegExpChar(ch: string): string {
	return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * Anchored glob match where `*` matches any characters (including `/`).
 * Leading slashes are stripped from both sides before matching.
 */
function resourceGlobMatches(glob: string, value: string): boolean {
	const pattern = stripLeadingSlashes(glob);
	const target = stripLeadingSlashes(value);
	let source = '^';
	for (const ch of pattern) {
		source += ch === '*' ? '[\\s\\S]*' : escapeRegExpChar(ch);
	}
	source += '$';
	return new RegExp(source).test(target);
}

/**
 * Tests whether `resourcePath` is web-accessible to `requesterUrl`.
 *
 * An entry matches when any of its resource globs matches `resourcePath`
 * and any of its `matches` patterns matches `requesterUrl` via
 * `matchPattern`. Entries with an empty `matches` array never match.
 * Invalid inputs return false; never throws.
 */
export function isWebAccessible(
	ext: { manifest: any },
	resourcePath: string,
	requesterUrl: string
): boolean {
	try {
		if (!ext || typeof ext !== 'object') {
			return false;
		}
		if (typeof resourcePath !== 'string' || resourcePath.length === 0) {
			return false;
		}
		if (typeof requesterUrl !== 'string' || requesterUrl.length === 0) {
			return false;
		}
		if (stripLeadingSlashes(resourcePath).length === 0) {
			return false;
		}
		for (const entry of normalizedWarEntries(ext.manifest)) {
			if (!Array.isArray(entry.matches) || entry.matches.length === 0) {
				continue;
			}
			const resourceMatches = entry.resources.some(
				resource =>
					typeof resource === 'string' &&
					resourceGlobMatches(resource, resourcePath)
			);
			if (!resourceMatches) {
				continue;
			}
			if (entry.matches.some(pattern => matchPattern(pattern, requesterUrl))) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	}
}
