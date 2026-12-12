/**
 * Browser profiles (Chrome/Firefox-style profile menu) for this proxy browser.
 *
 * HONESTY / THREAT MODEL: a "profile" here ONLY namespaces local storage
 * keys (bookmarks/history/settings via `storageKeyForProfile`). It is NOT a
 * security or privacy isolation boundary. All profiles share the same
 * origin, the same same-origin proxy/service worker, and the browser's
 * cookies/storage for that origin; any script running on this origin can
 * read every profile's keys. Do not present profiles as incognito,
 * sandboxing, or separation between mutually distrusting users sharing a
 * device/browser origin.
 *
 * Pure and deterministic: no DOM/Astro/storage access. Time and ids are
 * injected by callers (`now`/`id` parameters) so tests need no clock or RNG.
 */

export const PROFILE_COLORS = [
    "blue",
    "cyan",
    "purple",
    "green",
    "yellow",
    "red",
    "grey",
    "orange"
] as const;

export type ProfileColor = (typeof PROFILE_COLORS)[number];

export interface BrowserProfile {
    id: string;
    name: string;
    color: ProfileColor;
    initial: string;
    createdAt: number;
    isDefault: boolean;
}

export const MAX_PROFILES = 8;
export const MAX_PROFILE_NAME_LENGTH = 32;
export const DEFAULT_PROFILE_COLOR: ProfileColor = "blue";
export const PROFILE_ID_PATTERN = /^[a-z0-9-]{1,64}$/i;
export const FALLBACK_PROFILE_ID = "default";

const PROFILE_COLOR_SET: ReadonlySet<string> = new Set(PROFILE_COLORS);
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

export function isValidProfileId(value: unknown): value is string {
    return typeof value === "string" && PROFILE_ID_PATTERN.test(value.trim());
}

export function isProfileColor(value: unknown): value is ProfileColor {
    return typeof value === "string" && PROFILE_COLOR_SET.has(value.trim().toLowerCase());
}

/** Lowercase a valid id; return null for anything else. */
function normalizeProfileId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!PROFILE_ID_PATTERN.test(trimmed)) return null;
    return trimmed.toLowerCase();
}

function normalizeColor(value: unknown): ProfileColor {
    if (typeof value === "string") {
        const lower = value.trim().toLowerCase();
        if (PROFILE_COLOR_SET.has(lower)) return lower as ProfileColor;
    }
    return DEFAULT_PROFILE_COLOR;
}

function normalizeCreatedAt(value: unknown): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return 0;
    return Math.max(0, Math.floor(value));
}

/**
 * Strip control characters, trim, and cap at 32 code points.
 * Returns "" for non-strings and names that are empty after cleaning.
 */
export function sanitizeProfileName(value: unknown): string {
    if (typeof value !== "string") return "";
    const cleaned = value.replace(CONTROL_CHARS, "").trim();
    if (!cleaned) return "";
    return Array.from(cleaned).slice(0, MAX_PROFILE_NAME_LENGTH).join("").trimEnd();
}

interface GraphemeSegment {
    segment: string;
}

interface GraphemeSegmenter {
    segment(input: string): Iterable<GraphemeSegment>;
}

function firstGrapheme(value: string): string {
    const SegmenterCtor = (
        Intl as unknown as {
            Segmenter?: new (
                locale?: string,
                options?: { granularity: string }
            ) => GraphemeSegmenter;
        }
    ).Segmenter;
    if (SegmenterCtor) {
        try {
            for (const part of new SegmenterCtor(undefined, { granularity: "grapheme" }).segment(
                value
            )) {
                return part.segment;
            }
            return "";
        } catch {
            // Fall through to the code-point fallback below.
        }
    }
    return Array.from(value)[0] ?? "";
}

/**
 * First grapheme of the sanitized name, uppercased (emoji/ZWJ sequences and
 * combining marks stay intact). Falls back to "?" for empty/invalid names.
 */
export function deriveInitial(name: unknown): string {
    const cleaned = sanitizeProfileName(name);
    if (!cleaned) return "?";
    const first = firstGrapheme(cleaned);
    return first ? first.toUpperCase() : "?";
}

function rawEntries(raw: unknown): unknown[] {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === "string") {
        const trimmed = raw.trim();
        if (!trimmed) return [];
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch {
            return [];
        }
        // JSON.parse of a quoted string is strictly shorter, so this terminates.
        return rawEntries(parsed);
    }
    if (raw !== null && typeof raw === "object") {
        const record = raw as Record<string, unknown>;
        if ("version" in record && record.version !== 1) return [];
        if (Array.isArray(record.profiles)) return record.profiles;
        return [];
    }
    return [];
}

/**
 * Sanitize untrusted stored data into canonical profiles:
 * - entries with an invalid id or an empty sanitized name are dropped;
 * - ids dedupe case-insensitively (first wins, ids normalized lowercase),
 *   as do names case-insensitively (first wins);
 * - unknown colors fall back to "blue" (casing normalized), `initial` is
 *   always recomputed, non-finite/negative `createdAt` becomes 0;
 * - capped at MAX_PROFILES (first entries win);
 * - exactly one default is repaired: the first entry marked with the literal
 *   `isDefault === true` wins; if none is marked, the first profile becomes
 *   default. Empty/invalid input yields [].
 *
 * Accepts a profile array, a `{ version: 1, profiles }` wrapper, or a JSON
 * string of either (see `serializeProfiles`).
 */
export function parseProfiles(raw: unknown): BrowserProfile[] {
    const seenIds = new Set<string>();
    const seenNames = new Set<string>();
    const cleaned: BrowserProfile[] = [];
    for (const entry of rawEntries(raw)) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const record = entry as Record<string, unknown>;
        const id = normalizeProfileId(record.id);
        if (!id || seenIds.has(id)) continue;
        const name = sanitizeProfileName(record.name);
        if (!name) continue;
        const nameKey = name.toLowerCase();
        if (seenNames.has(nameKey)) continue;
        seenIds.add(id);
        seenNames.add(nameKey);
        cleaned.push({
            id,
            name,
            color: normalizeColor(record.color),
            initial: deriveInitial(name),
            createdAt: normalizeCreatedAt(record.createdAt),
            isDefault: record.isDefault === true
        });
        if (cleaned.length >= MAX_PROFILES) break;
    }
    if (cleaned.length === 0) return [];
    const firstMarked = cleaned.findIndex((profile) => profile.isDefault);
    const defaultIndex = firstMarked >= 0 ? firstMarked : 0;
    return cleaned.map((profile, index) => ({
        ...profile,
        isDefault: index === defaultIndex
    }));
}

/**
 * Serialize canonical profiles as `{ version: 1, profiles }` JSON.
 * Input is run through `parseProfiles`, so
 * `parseProfiles(serializeProfiles(x))` deep-equals `parseProfiles(x)`.
 */
export function serializeProfiles(profiles: readonly BrowserProfile[]): string {
    return JSON.stringify({ version: 1, profiles: parseProfiles(profiles) });
}

/**
 * Create a profile, or null when over MAX_PROFILES, the sanitized name is
 * empty, the name duplicates an existing one case-insensitively, or an
 * injected `id` is invalid/already taken. Unknown colors fall back to
 * "blue". The first profile becomes the default. `existing` is not mutated;
 * callers append the result and serialize. When `id` is omitted a
 * deterministic `p-<now>-<n>` id is generated (uniqueness enforced).
 */
export function createProfile(
    existing: readonly BrowserProfile[],
    name: string,
    color?: string,
    now?: number,
    id?: string
): BrowserProfile | null {
    const profiles = parseProfiles(existing);
    if (profiles.length >= MAX_PROFILES) return null;
    const cleanName = sanitizeProfileName(name);
    if (!cleanName) return null;
    const nameKey = cleanName.toLowerCase();
    if (profiles.some((profile) => profile.name.toLowerCase() === nameKey)) return null;

    const createdAt =
        typeof now === "number" && Number.isFinite(now)
            ? Math.max(0, Math.floor(now))
            : Math.floor(Date.now());

    let profileId: string;
    if (id !== undefined) {
        const normalized = normalizeProfileId(id);
        if (!normalized) return null;
        if (profiles.some((profile) => profile.id === normalized)) return null;
        profileId = normalized;
    } else {
        profileId = `p-${createdAt}-${profiles.length + 1}`;
        let suffix = 1;
        while (profiles.some((profile) => profile.id === profileId)) {
            suffix += 1;
            profileId = `p-${createdAt}-${profiles.length + 1}-${suffix}`;
        }
    }

    return {
        id: profileId,
        name: cleanName,
        color: normalizeColor(color),
        initial: deriveInitial(cleanName),
        createdAt,
        isDefault: profiles.length === 0
    };
}

/**
 * Rename a profile in a new array (input not mutated), recomputing its
 * initial. Returns null for an unknown/invalid id, an empty sanitized name,
 * or a name duplicating another profile case-insensitively (renaming to the
 * same name with different casing is allowed).
 */
export function renameProfile(
    profiles: readonly BrowserProfile[],
    id: string,
    name: string
): BrowserProfile[] | null {
    const cleaned = parseProfiles(profiles);
    const profileId = normalizeProfileId(id);
    if (!profileId) return null;
    const index = cleaned.findIndex((profile) => profile.id === profileId);
    if (index < 0) return null;
    const cleanName = sanitizeProfileName(name);
    if (!cleanName) return null;
    const nameKey = cleanName.toLowerCase();
    if (
        cleaned.some(
            (profile, otherIndex) => otherIndex !== index && profile.name.toLowerCase() === nameKey
        )
    ) {
        return null;
    }
    return cleaned.map((profile, profileIndex) =>
        profileIndex === index
            ? { ...profile, name: cleanName, initial: deriveInitial(cleanName) }
            : profile
    );
}

/**
 * Return a new array with exactly the given profile marked default.
 * Returns null for an unknown/invalid id (including empty input).
 */
export function setDefaultProfile(
    profiles: readonly BrowserProfile[],
    id: string
): BrowserProfile[] | null {
    const cleaned = parseProfiles(profiles);
    const profileId = normalizeProfileId(id);
    if (!profileId) return null;
    const index = cleaned.findIndex((profile) => profile.id === profileId);
    if (index < 0) return null;
    return cleaned.map((profile, profileIndex) => ({
        ...profile,
        isDefault: profileIndex === index
    }));
}

/**
 * Remove a profile in a new array (input not mutated). The only remaining
 * profile can never be deleted (returns null), so a successful result is
 * never empty. Deleting the default promotes the first remaining profile;
 * deleting a non-default preserves the existing default. Returns null for
 * an unknown/invalid id (including empty input).
 */
export function deleteProfile(
    profiles: readonly BrowserProfile[],
    id: string
): BrowserProfile[] | null {
    const cleaned = parseProfiles(profiles);
    if (cleaned.length <= 1) return null;
    const profileId = normalizeProfileId(id);
    if (!profileId) return null;
    const index = cleaned.findIndex((profile) => profile.id === profileId);
    if (index < 0) return null;
    const remaining = cleaned.filter((_, profileIndex) => profileIndex !== index);
    if (!cleaned[index].isDefault) return remaining;
    return remaining.map((profile, profileIndex) => ({
        ...profile,
        isDefault: profileIndex === 0
    }));
}

/**
 * Namespaced local storage key: `profile:<id>:<key>`.
 * Ids must match /^[a-z0-9-]{1,64}$/i (trimmed, lowercased); anything else
 * falls back to "default" instead of throwing, so a corrupt stored id can
 * never collide with or escape another profile's namespace. The key is
 * stripped of control characters and trimmed; empty/invalid keys fall back
 * to "default". Remember: this is namespacing only, not isolation (see the
 * file header).
 */
export function storageKeyForProfile(profileId: string, key: string): string {
    const idPart = normalizeProfileId(profileId) ?? FALLBACK_PROFILE_ID;
    let keyPart = "";
    if (typeof key === "string") keyPart = key.replace(CONTROL_CHARS, "").trim();
    if (!keyPart) keyPart = FALLBACK_PROFILE_ID;
    return `profile:${idPart}:${keyPart}`;
}
