/**
 * Per-site capability permissions, modeled on Chrome/Firefox site
 * permissions (camera, microphone, notifications, geolocation, ...).
 *
 * This module is pure TypeScript: no DOM, no storage, no framework.
 * Persistence/serialization is left to the caller (`serialize*` helpers
 * below produce the exact string `parseSitePermissionSets` consumes).
 * The only impure input is the optional `now` timestamp of
 * `setPermission`, which defaults to `Date.now()`; callers needing
 * determinism pass `now` explicitly.
 *
 * Storage model and invariants (enforced on every read via
 * `parseSitePermissionSets`, and on writes via `setPermission`):
 *
 * - Entries are keyed by canonical origin only (`scheme +:// host
 *   [:non-default-port]`). Paths, queries, fragments and credentials
 *   never appear in a stored origin; non-http(s) URLs have no origin
 *   here at all.
 * - Matching is exact-origin only. There is deliberately NO suffix /
 *   registrable-domain matching: a decision for `example.com` must not
 *   apply to `sub.example.com`, and vice versa. A hostile or compromised
 *   subdomain is a different origin in the web security model, so
 *   inheriting an "allow camera" from its parent domain would silently
 *   grant a sensitive capability to a principal the user never approved.
 *   Scheme and port are part of the origin too: `http://example.com`,
 *   `https://example.com` and `https://example.com:8443` are three
 *   unrelated origins.
 * - An explicit `"ask"` is stored like any other state (it differs from
 *   absence: absence falls back to the caller's `defaults`, an explicit
 *   `"ask"` overrides them). Passing `null` to `setPermission` is the
 *   deletion operation; a set left with no permissions is removed.
 * - De-duplication in `parseSitePermissionSets`: the LAST valid entry
 *   for an origin wins entirely (its `permissions` and `updatedAt`
 *   replace the earlier entry's; permissions are not merged), and it
 *   occupies the position of that last occurrence. Entries that sanitize
 *   to zero valid permissions are discarded before de-duplication, so a
 *   trailing bogus entry cannot erase an earlier valid one.
 * - Cap: at most `MAX_SITE_PERMISSION_ORIGINS` (200) origins are kept.
 *   When over the cap, the 200 entries with the greatest `updatedAt`
 *   survive (ties broken by ascending origin, so the choice is fully
 *   deterministic); survivors keep their relative input order.
 * - `updatedAt` is sanitized to a non-negative integer millisecond
 *   timestamp: non-numbers, non-finite or negative values become `0`,
 *   fractional values are floored.
 * - Permission objects are rebuilt in `PERMISSIONS` order, so serialized
 *   output is byte-stable for a given logical state.
 *
 * All functions are total: invalid inputs never throw. They fall back
 * to `"ask"`, `[]`/an unchanged sanitized copy, or `null`, as documented
 * per function. Inputs are never mutated; writes return fresh arrays
 * built from sanitized clones.
 */

export const PERMISSIONS = [
    "camera",
    "microphone",
    "notifications",
    "geolocation",
    "clipboard-read",
    "midi"
] as const;

export type PermissionName = (typeof PERMISSIONS)[number];

export type PermissionState = "ask" | "allow" | "block";

/** Caller-supplied fallbacks used when a site has no explicit state. */
export type PermissionDefaults = Partial<
    Record<PermissionName, PermissionState>
>;

export interface SitePermissionSet {
    /** Canonical origin: scheme + host + non-default port only. */
    origin: string;
    permissions: Partial<Record<PermissionName, PermissionState>>;
    /** Millisecond timestamp of the last change to this set. */
    updatedAt: number;
}

/** Every known permission defaults to prompting ("ask"). */
export const DEFAULT_PERMISSIONS: Readonly<
    Record<PermissionName, PermissionState>
> = Object.freeze({
    camera: "ask",
    microphone: "ask",
    notifications: "ask",
    geolocation: "ask",
    "clipboard-read": "ask",
    midi: "ask"
} satisfies Record<PermissionName, PermissionState>);

/** Maximum number of origins retained; see the cap policy above. */
export const MAX_SITE_PERMISSION_ORIGINS = 200;

/** Alias for {@link MAX_SITE_PERMISSION_ORIGINS}. */
export const MAX_ORIGINS = MAX_SITE_PERMISSION_ORIGINS;

const PERMISSION_NAMES: ReadonlySet<string> = new Set(PERMISSIONS);
const PERMISSION_STATES: ReadonlySet<string> = new Set([
    "ask",
    "allow",
    "block"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === "object" && value !== null && !Array.isArray(value)
    );
}

function isPermissionName(value: unknown): value is PermissionName {
    return typeof value === "string" && PERMISSION_NAMES.has(value);
}

function isPermissionState(value: unknown): value is PermissionState {
    return typeof value === "string" && PERMISSION_STATES.has(value);
}

function sanitizeUpdatedAt(value: unknown): number {
    return typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0
        ? Math.floor(value)
        : 0;
}

function compareStrings(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * True when the authority component of a `scheme://` URL contains an
 * `@`, i.e. userinfo is present — including the empty-userinfo form
 * (`https://@host/`), which the URL parser silently drops.
 */
function authorityHasUserinfo(value: string): boolean {
    const separator = value.indexOf("://");
    if (separator === -1) {
        return false;
    }
    const rest = value.slice(separator + 3);
    const end = rest.search(/[\/?#\\]/);
    const authority = end === -1 ? rest : rest.slice(0, end);
    return authority.includes("@");
}

/**
 * Canonical origin (`scheme://host[:port]`) for a web URL, or null.
 *
 * Canonicalization is delegated to the WHATWG URL parser: scheme and
 * host are lower-cased, IDNA/punycode and IPv4 shorthand are normalized,
 * default ports (`:80` for http, `:443` for https) are dropped,
 * non-default ports are kept, and path/query/fragment are discarded.
 *
 * Returns null for: non-string/non-URL input, unparsable strings,
 * non-http(s) schemes (`ftp:`, `file:`, `ws:`, `data:`, ...), URLs with
 * credentials (any userinfo, even empty `@host` userinfo in a string),
 * and URLs with no host.
 */
export function originOf(url: unknown): string | null {
    try {
        let raw: string;
        if (typeof url === "string") {
            raw = url;
        } else if (typeof URL !== "undefined" && url instanceof URL) {
            raw = url.href;
        } else {
            return null;
        }
        const trimmed = raw.trim();
        if (!trimmed) {
            return null;
        }
        if (authorityHasUserinfo(trimmed)) {
            return null;
        }
        let parsed: URL;
        try {
            parsed = new URL(trimmed);
        } catch {
            return null;
        }
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return null;
        }
        if (parsed.username || parsed.password) {
            return null;
        }
        if (!parsed.hostname) {
            return null;
        }
        const origin = parsed.origin;
        return origin && origin !== "null" ? origin : null;
    } catch {
        return null;
    }
}

/** Rebuilds a permissions object in canonical `PERMISSIONS` order. */
function orderedPermissions(
    source: Partial<Record<PermissionName, PermissionState>>
): Partial<Record<PermissionName, PermissionState>> {
    const result: Partial<Record<PermissionName, PermissionState>> = {};
    for (const name of PERMISSIONS) {
        const value = source[name];
        if (isPermissionState(value)) {
            result[name] = value;
        }
    }
    return result;
}

function sanitizeEntry(entry: unknown): SitePermissionSet | null {
    if (!isRecord(entry)) {
        return null;
    }
    const origin = originOf(entry.origin);
    if (!origin) {
        return null;
    }
    if (!isRecord(entry.permissions)) {
        return null;
    }
    const permissions: Partial<Record<PermissionName, PermissionState>> = {};
    for (const name of PERMISSIONS) {
        const value = entry.permissions[name];
        if (isPermissionState(value)) {
            permissions[name] = value;
        }
    }
    if (Object.keys(permissions).length === 0) {
        return null;
    }
    return {
        origin,
        permissions,
        updatedAt: sanitizeUpdatedAt(entry.updatedAt)
    };
}

/**
 * Enforces the origin cap (see module docs): keep the entries with the
 * greatest `updatedAt`, breaking ties by ascending origin, preserving
 * the survivors' relative order.
 */
function applyOriginCap(
    entries: SitePermissionSet[]
): SitePermissionSet[] {
    if (entries.length <= MAX_SITE_PERMISSION_ORIGINS) {
        return entries;
    }
    const ranked = [...entries].sort(
        (a, b) =>
            b.updatedAt - a.updatedAt || compareStrings(a.origin, b.origin)
    );
    const keep = new Set(
        ranked
            .slice(0, MAX_SITE_PERMISSION_ORIGINS)
            .map(entry => entry.origin)
    );
    return entries.filter(entry => keep.has(entry.origin));
}

function sanitizeSetsArray(raw: readonly unknown[]): SitePermissionSet[] {
    const byOrigin = new Map<string, SitePermissionSet>();
    for (const entry of raw) {
        const sanitized = sanitizeEntry(entry);
        if (!sanitized) {
            continue;
        }
        // Last valid entry wins entirely, at its own (last) position.
        byOrigin.delete(sanitized.origin);
        byOrigin.set(sanitized.origin, sanitized);
    }
    return applyOriginCap([...byOrigin.values()]);
}

/**
 * Sanitizes untrusted input (stored JSON, a parsed value, or an in-memory
 * array) into a clean `SitePermissionSet[]`.
 *
 * Accepts either an array or a JSON string encoding one (so
 * `parseSitePermissionSets(serializeSitePermissionSets(sets))`
 * round-trips). Anything else — invalid JSON, non-array JSON, null,
 * numbers, objects — yields `[]`. Per-entry rules (valid origins,
 * known permissions with valid states only, dropped empty sets,
 * last-valid-wins de-duplication, `updatedAt` sanitization, the
 * 200-origin cap) are described in the module docs.
 */
export function parseSitePermissionSets(raw: unknown): SitePermissionSet[] {
    try {
        if (typeof raw === "string") {
            const trimmed = raw.trim();
            if (!trimmed) {
                return [];
            }
            let parsed: unknown;
            try {
                parsed = JSON.parse(trimmed);
            } catch {
                return [];
            }
            return Array.isArray(parsed) ? sanitizeSetsArray(parsed) : [];
        }
        return Array.isArray(raw) ? sanitizeSetsArray(raw) : [];
    } catch {
        return [];
    }
}

/** Alias for {@link parseSitePermissionSets}. */
export const parseSitePermissions = parseSitePermissionSets;

/**
 * Serializes permission sets to the JSON string that
 * `parseSitePermissionSets` consumes. The input is sanitized first, so
 * the output only ever contains canonical origins, known permissions
 * and valid states, within the origin cap.
 */
export function serializeSitePermissionSets(
    sets: readonly SitePermissionSet[]
): string {
    try {
        return JSON.stringify(parseSitePermissionSets(sets));
    } catch {
        return "[]";
    }
}

/** Alias for {@link serializeSitePermissionSets}. */
export const serializeSitePermissions = serializeSitePermissionSets;

function fallbackState(
    name: PermissionName,
    defaults?: PermissionDefaults | null
): PermissionState {
    if (isRecord(defaults)) {
        const value = defaults[name];
        if (isPermissionState(value)) {
            return value;
        }
    }
    return "ask";
}

/**
 * Resolves the effective state for `name` at `urlOrOrigin` (a full URL
 * or a bare origin string).
 *
 * Lookup order:
 * 1. An exact-origin entry's explicit state for `name` (including an
 *    explicit `"ask"`, which therefore overrides `defaults`).
 * 2. `defaults[name]` when it is a valid state.
 * 3. `"ask"`.
 *
 * Matching is exact-origin only (see module docs): suffix matches never
 * apply, so `sub.example.com` does not inherit `example.com`'s decision.
 *
 * An invalid `name`, an unparseable/non-web/credentialed URL, or
 * non-array `sets` input simply falls through to step 2/3. Never throws.
 */
export function getPermission(
    sets: readonly SitePermissionSet[],
    urlOrOrigin: unknown,
    name: PermissionName,
    defaults?: PermissionDefaults | null
): PermissionState {
    if (!isPermissionName(name)) {
        return "ask";
    }
    const fallback = fallbackState(name, defaults);
    try {
        const origin = originOf(urlOrOrigin);
        if (!origin) {
            return fallback;
        }
        const entry = parseSitePermissionSets(sets).find(
            candidate => candidate.origin === origin
        );
        const value = entry?.permissions[name];
        return isPermissionState(value) ? value : fallback;
    } catch {
        return fallback;
    }
}

/**
 * Returns a NEW sanitized array with the permission `name` for the
 * origin of `url` set to `state`; the input is never mutated.
 *
 * - `state` is `"ask" | "allow" | "block"`: stored explicitly (an
 *   explicit `"ask"` overrides caller defaults in `getPermission`).
 * - `state` is `null`: that permission is deleted from the site's set,
 *   and the set itself is removed when it becomes empty. Deleting a
 *   permission the site does not have is a no-op (in particular,
 *   `updatedAt` is not bumped).
 * - An existing origin keeps its position in the array; a new origin is
 *   appended. Adding a new origin beyond the 200-origin cap evicts the
 *   least-recently-updated entries first (module cap policy).
 * - `now` (ms epoch) becomes the site's `updatedAt`; invalid values
 *   (negative, non-finite, non-number) fall back to `Date.now()`.
 * - Invalid `name`, invalid non-null `state`, or a URL with no web
 *   origin: returns a sanitized copy of `sets`, unchanged. Never throws.
 */
export function setPermission(
    sets: readonly SitePermissionSet[],
    url: unknown,
    name: PermissionName,
    state: PermissionState | null,
    now?: number
): SitePermissionSet[] {
    try {
        const sanitized = parseSitePermissionSets(sets);
        if (!isPermissionName(name)) {
            return sanitized;
        }
        if (state !== null && !isPermissionState(state)) {
            return sanitized;
        }
        const origin = originOf(url);
        if (!origin) {
            return sanitized;
        }
        const timestamp =
            typeof now === "number" && Number.isFinite(now) && now >= 0
                ? Math.floor(now)
                : Math.floor(Date.now());
        const index = sanitized.findIndex(
            candidate => candidate.origin === origin
        );
        const existing = index === -1 ? undefined : sanitized[index];
        if (!existing) {
            if (state === null) {
                return sanitized;
            }
            const permissions: Partial<
                Record<PermissionName, PermissionState>
            > = {};
            permissions[name] = state;
            return applyOriginCap([
                ...sanitized,
                { origin, permissions, updatedAt: timestamp }
            ]);
        }
        if (state === null) {
            if (!(name in existing.permissions)) {
                return sanitized;
            }
            const permissions = orderedPermissions(existing.permissions);
            delete permissions[name];
            if (Object.keys(permissions).length === 0) {
                return sanitized.filter(
                    (_entry, entryIndex) => entryIndex !== index
                );
            }
            const result = [...sanitized];
            result[index] = { origin, permissions, updatedAt: timestamp };
            return result;
        }
        const permissions = orderedPermissions(existing.permissions);
        permissions[name] = state;
        const result = [...sanitized];
        result[index] = { origin, permissions, updatedAt: timestamp };
        return result;
    } catch {
        return parseSitePermissionSets(sets);
    }
}

/**
 * Returns a NEW sanitized array with the exact-origin entry for `url`
 * removed entirely (all of its permissions). Other origins, including
 * subdomains/parents of `url`, are unaffected. A URL with no web origin
 * leaves the (sanitized) sets unchanged. Never throws.
 */
export function clearSitePermissions(
    sets: readonly SitePermissionSet[],
    url: unknown
): SitePermissionSet[] {
    try {
        const sanitized = parseSitePermissionSets(sets);
        const origin = originOf(url);
        if (!origin) {
            return sanitized;
        }
        return sanitized.filter(entry => entry.origin !== origin);
    } catch {
        return parseSitePermissionSets(sets);
    }
}

/**
 * Lists the sites to show on a settings page: sanitized sets that carry
 * a non-`"ask"` state — for `name` when given, otherwise for any known
 * permission. Sites whose only states are explicit `"ask"` (or that have
 * no states at all) are excluded. The result is sorted by origin
 * ascending (plain code-point order, locale-independent) so the list is
 * deterministic. An invalid runtime `name` yields `[]`. Never throws.
 */
export function sitesWithAnySetting(
    sets: readonly SitePermissionSet[],
    name?: PermissionName
): SitePermissionSet[] {
    try {
        if (name !== undefined && !isPermissionName(name)) {
            return [];
        }
        const sanitized = parseSitePermissionSets(sets);
        const filtered = sanitized.filter(entry => {
            if (name !== undefined) {
                const value = entry.permissions[name];
                return value !== undefined && value !== "ask";
            }
            return PERMISSIONS.some(permissionName => {
                const value = entry.permissions[permissionName];
                return value !== undefined && value !== "ask";
            });
        });
        return filtered.sort((a, b) => compareStrings(a.origin, b.origin));
    } catch {
        return [];
    }
}
