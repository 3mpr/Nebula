/**
 * Manifest V2 permission splitting.
 *
 * In MV2, host patterns were declared inside `permissions` alongside API
 * permissions. An entry is a host pattern iff its trimmed value contains
 * '://', is exactly '<all_urls>', is a bare wildcard-host form such as
 * '*.example.com/*', or is a 'urn:*' pattern; everything else is an API
 * permission. Entries are trimmed, non-string and blank entries are
 * ignored, the `storage.session` alias is normalized to `storage`, and
 * each bucket is deduped while preserving first-seen order.
 */

const ALL_URLS = "<all_urls>";

function isHostPattern(trimmed: string): boolean {
	return (
		trimmed.includes("://") ||
		trimmed === ALL_URLS ||
		trimmed.startsWith("*.") ||
		/^urn:/i.test(trimmed)
	);
}

function dedupedStrings(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const seen = new Set<string>();
	const entries: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") continue;
		const trimmed = entry.trim();
		if (trimmed === "" || seen.has(trimmed)) continue;
		seen.add(trimmed);
		entries.push(trimmed);
	}
	return entries;
}

export function splitPermissions(permissions: string[]): { api: string[]; hosts: string[] } {
	const api: string[] = [];
	const hosts: string[] = [];
	if (!Array.isArray(permissions)) return { api, hosts };

	const seenApi = new Set<string>();
	const seenHosts = new Set<string>();
	for (const entry of permissions as unknown[]) {
		if (typeof entry !== "string") continue;
		let trimmed = entry.trim();
		if (trimmed === "") continue;
		if (trimmed === "storage.session") trimmed = "storage";

		if (isHostPattern(trimmed)) {
			if (!seenHosts.has(trimmed)) {
				seenHosts.add(trimmed);
				hosts.push(trimmed);
			}
		} else if (!seenApi.has(trimmed)) {
			seenApi.add(trimmed);
			api.push(trimmed);
		}
	}
	return { api, hosts };
}

export function extractHostPermissions(manifest: {
	permissions?: string[];
	host_permissions?: string[];
}): { api: string[]; hosts: string[] } {
	const source: { permissions?: string[]; host_permissions?: string[] } =
		manifest && typeof manifest === "object" ? manifest : {};
	const { api, hosts } = splitPermissions(source.permissions ?? []);

	const merged = dedupedStrings(source.host_permissions);
	const seen = new Set<string>(merged);
	for (const host of hosts) {
		if (!seen.has(host)) {
			seen.add(host);
			merged.push(host);
		}
	}
	return { api, hosts: merged };
}
