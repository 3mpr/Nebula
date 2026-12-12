/**
 * Browser notes (Vivaldi Notes / Opera notes / Arc notes-to-self style):
 * free-form text snippets kept in the browser, optionally pinned, tagged,
 * and attached to the page URL they were captured from. Pure and
 * deterministic: no DOM, storage, or imports. Clock and id sources are
 * injectable (`now` / `id` parameters) so callers and tests never depend on
 * the wall clock. URL sanitization mirrors browserData.webUrl locally
 * (absolute http(s) only, no embedded credentials, 4096-char cap) instead of
 * importing it, keeping this module standalone.
 *
 * Decisions where the shape left room:
 * - Titles are never empty: an empty/missing title derives from the first
 *   non-empty body line, falling back to "Untitled" for an empty body.
 * - `parseNotes` keeps at most MAX_NOTES notes in input order (it does not
 *   sort; see sortNotes), skips entries that are not objects or have no
 *   valid id, and the first entry wins per id. Junk timestamps are repaired
 *   to 0, and `updatedAt` is repaired up to `createdAt` when it is earlier.
 * - `updateNote` returns a new note and never mutates its input. `updatedAt`
 *   bumps only on a real (post-sanitization) field change, to
 *   max(resolved now, previous updatedAt + 1) so a bump is always strictly
 *   newer even with a stale/backwards clock; a no-op patch keeps the old
 *   `updatedAt`. Patching `id`/`createdAt`/`updatedAt` is ignored, and a
 *   body-only patch keeps the existing title (an explicitly blank patched
 *   title re-derives from the resulting body).
 * - `togglePinned` takes no clock, so it flips `pinned` only and leaves
 *   both timestamps untouched.
 * - Search is case-insensitive substring matching ANDed over whitespace
 *   tokens across title/body/tags/url, in input order (never re-sorted).
 *   A `#`-prefixed token matches tags only (still substring, against the
 *   slugified token); a bare `#` token is ignored.
 */

export const MAX_NOTES = 500;
export const MAX_NOTE_TITLE_LENGTH = 120;
export const MAX_NOTE_BODY_LENGTH = 10000;
export const MAX_TAGS_PER_NOTE = 10;
export const MAX_TAG_LENGTH = 24;
export const MAX_URL_LENGTH = 4096;
export const MAX_ID_LENGTH = 128;

const UNTITLED = "Untitled";

export interface BrowserNote {
    id: string;
    title: string;
    body: string;
    tags: string[];
    pinned: boolean;
    url?: string | null;
    createdAt: number;
    updatedAt: number;
}

/** Input for createNote; `title` falls back to the first body line. */
export interface CreateNoteInput {
    title?: string;
    body: string;
    tags?: string[];
    url?: string | null;
}

/** Patch for updateNote; `id` and timestamps in a patch are ignored. */
export interface UpdateNotePatch {
    title?: string;
    body?: string;
    tags?: string[];
    pinned?: boolean;
    url?: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function isNoteLike(value: unknown): value is BrowserNote {
    return isRecord(value);
}

function resolveNow(now?: number): number {
    if (now === undefined) return Date.now();
    return typeof now === "number" && Number.isFinite(now) && now >= 0 ? now : 0;
}

function sanitizeTimestamp(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

// Local mirror of the browserData.webUrl rules: string input up to 4096
// chars, absolute http:/https: URL, no username/password; the canonical
// href is returned (e.g. "https://example.com" -> "https://example.com/").
function sanitizeUrl(value: unknown): string | null {
    if (typeof value !== "string" || value.length > MAX_URL_LENGTH) return null;
    try {
        const url = new URL(value);
        if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
            return null;
        }
        return url.href;
    } catch {
        return null;
    }
}

function sanitizeId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const id = value.trim();
    if (!id || id.length > MAX_ID_LENGTH) return null;
    if (/[\s\u0000-\u001f\u007f-\u009f]/.test(id)) return null;
    return id;
}

function cleanSingleLine(value: string): string {
    return value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_NOTE_TITLE_LENGTH)
        .trimEnd();
}

function sanitizeTitle(value: unknown): string {
    return typeof value === "string" ? cleanSingleLine(value) : "";
}

// Bodies keep newlines/tabs; other control characters become spaces,
// CRLF/CR normalize to LF, and outer whitespace is trimmed.
function sanitizeBody(value: unknown): string {
    if (typeof value !== "string") return "";
    return value
        .replace(/\r\n?/g, "\n")
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ")
        .slice(0, MAX_NOTE_BODY_LENGTH)
        .trim();
}

function deriveTitle(body: string): string {
    for (const line of body.split("\n")) {
        const cleaned = cleanSingleLine(line);
        if (cleaned) return cleaned;
    }
    return UNTITLED;
}

/**
 * Sanitize a tag list: strings only, leading `#`s stripped, lowercased,
 * slugified (any run of non-letter/non-digit characters becomes a single
 * `-`, edge hyphens trimmed), capped at MAX_TAG_LENGTH chars (a hyphen cut
 * at the boundary is trimmed), deduped first-wins, at most
 * MAX_TAGS_PER_NOTE tags. Non-array input yields [].
 */
export function sanitizeTags(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const entry of value) {
        if (tags.length >= MAX_TAGS_PER_NOTE) break;
        if (typeof entry !== "string") continue;
        const slug = entry
            .trim()
            .replace(/^#+/, "")
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, MAX_TAG_LENGTH)
            .replace(/-+$/, "");
        if (!slug || seen.has(slug)) continue;
        seen.add(slug);
        tags.push(slug);
    }
    return tags;
}

let idCounter = 0;

function generateId(now: number): string {
    idCounter += 1;
    const random = Math.random().toString(36).slice(2, 8);
    return `note_${now.toString(36)}_${idCounter.toString(36)}${random}`;
}

function toNote(record: Record<string, unknown>, id: string): BrowserNote {
    const body = sanitizeBody(record.body);
    const createdAt = sanitizeTimestamp(record.createdAt, 0);
    return {
        id,
        title: sanitizeTitle(record.title) || deriveTitle(body),
        body,
        tags: sanitizeTags(record.tags),
        pinned: record.pinned === true,
        url: sanitizeUrl(record.url),
        createdAt,
        updatedAt: Math.max(sanitizeTimestamp(record.updatedAt, createdAt), createdAt),
    };
}

/**
 * Sanitize untrusted data into notes. Accepts an already-parsed value or a
 * JSON string (see serializeNotes): an array of entries, or an object with
 * a `notes` array. At most MAX_NOTES notes are kept, in input order; the
 * first entry wins for duplicate ids; non-object entries and entries with
 * an invalid id are skipped; titles derive from the body when empty;
 * timestamps that are not finite numbers >= 0 are repaired (createdAt to
 * 0, updatedAt up to createdAt); only a literal `pinned: true` pins; a URL
 * that is not a credential-free http(s) URL becomes null; unknown fields
 * are stripped. Non-array / unparseable input yields [].
 */
export function parseNotes(raw: unknown): BrowserNote[] {
    let value: unknown = raw;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            return [];
        }
    }
    let entries: unknown[] | null = null;
    if (Array.isArray(value)) {
        entries = value;
    } else if (isRecord(value) && Array.isArray(value.notes)) {
        entries = value.notes;
    }
    if (!entries) return [];
    const seenIds = new Set<string>();
    const notes: BrowserNote[] = [];
    for (const entry of entries) {
        if (notes.length >= MAX_NOTES) break;
        if (!isRecord(entry)) continue;
        const id = sanitizeId(entry.id);
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        notes.push(toNote(entry, id));
    }
    return notes;
}

/** Serialize by sanitizing first, so storage never holds unsanitized data. */
export function serializeNotes(notes: BrowserNote[]): string {
    return JSON.stringify(parseNotes(notes));
}

/**
 * Create a note. `createdAt`/`updatedAt` are the resolved `now` (injected
 * value, else Date.now(), else 0 for an explicitly invalid `now`); an
 * invalid supplied `id` falls back to a generated one. The title derives
 * from the first non-empty body line when empty ("Untitled" if the body is
 * empty too); tags and URL are sanitized as in parseNotes; new notes start
 * unpinned with `url: null` when no valid URL is given.
 */
export function createNote(input: CreateNoteInput, now?: number, id?: string): BrowserNote {
    const record: Record<string, unknown> = isRecord(input) ? input : {};
    const ts = resolveNow(now);
    const body = sanitizeBody(record.body);
    return {
        id: sanitizeId(id) ?? generateId(ts),
        title: sanitizeTitle(record.title) || deriveTitle(body),
        body,
        tags: sanitizeTags(record.tags),
        pinned: false,
        url: sanitizeUrl(record.url),
        createdAt: ts,
        updatedAt: ts,
    };
}

// Sanitize a note-like value into a valid note (used by update/toggle so
// hand-built notes behave like parsed ones). A bogus value becomes an
// empty, untitled note with an empty id and zero timestamps.
function coerceNote(note: unknown): BrowserNote {
    if (!isRecord(note)) return toNote({}, "");
    return toNote(note, sanitizeId(note.id) ?? "");
}

function bumpedTimestamp(now: number, current: number): number {
    return Math.max(now, current + 1);
}

/**
 * Apply a patch (title/body/tags/pinned/url, sanitized as in parseNotes;
 * `id` and timestamps in the patch are ignored). Returns a new note; the
 * input is never mutated. `updatedAt` bumps only when a field really
 * changes after sanitization (tag order counts as a change), to
 * max(resolved `now`, previous `updatedAt` + 1); a no-op patch keeps the
 * previous `updatedAt`. A body-only patch keeps the existing title; a
 * patched blank title re-derives from the resulting body.
 */
export function updateNote(note: BrowserNote, patch: UpdateNotePatch, now?: number): BrowserNote {
    const base = coerceNote(note);
    const record: Record<string, unknown> = isRecord(patch) ? patch : {};
    const has = (field: string): boolean => Object.prototype.hasOwnProperty.call(record, field);
    const body = has("body") ? sanitizeBody(record.body) : base.body;
    const title = has("title") ? sanitizeTitle(record.title) || deriveTitle(body) : base.title;
    const tags = has("tags") ? sanitizeTags(record.tags) : [...base.tags];
    const pinned = has("pinned") ? record.pinned === true : base.pinned;
    const url = has("url") ? sanitizeUrl(record.url) : base.url;
    const changed =
        title !== base.title ||
        body !== base.body ||
        pinned !== base.pinned ||
        url !== base.url ||
        tags.length !== base.tags.length ||
        tags.some((tag, index) => tag !== base.tags[index]);
    return {
        id: base.id,
        title,
        body,
        tags,
        pinned,
        url,
        createdAt: base.createdAt,
        updatedAt: changed ? bumpedTimestamp(resolveNow(now), base.updatedAt) : base.updatedAt,
    };
}

/**
 * Flip `pinned`, returning a new note with a copied tag list; the input is
 * not mutated. No clock is taken, so `createdAt`/`updatedAt` are unchanged.
 */
export function togglePinned(note: BrowserNote): BrowserNote {
    const base = coerceNote(note);
    return { ...base, tags: [...base.tags], pinned: !base.pinned };
}

/**
 * Case-insensitive substring search over title/body/tags/url. The query is
 * split on whitespace and every token must match (AND, possibly across
 * different fields); results keep input order and reference the input
 * notes. A `#`-prefixed token matches tags only, against the slugified
 * token (substring within a tag); a bare `#` is ignored. An empty query
 * matches every (object) note.
 */
export function searchNotes(notes: BrowserNote[], query: string): BrowserNote[] {
    if (!Array.isArray(notes)) return [];
    const tokens: Array<{ tagOnly: boolean; needle: string }> = [];
    const rawTokens =
        typeof query === "string" ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];
    for (const token of rawTokens) {
        if (token.startsWith("#")) {
            const needle = sanitizeTags([token])[0];
            if (needle) tokens.push({ tagOnly: true, needle });
        } else {
            tokens.push({ tagOnly: false, needle: token });
        }
    }
    return notes.filter((note) => {
        if (!isNoteLike(note)) return false;
        const record = note as unknown as Record<string, unknown>;
        const tags = Array.isArray(record.tags)
            ? record.tags.filter((tag): tag is string => typeof tag === "string").map((tag) => tag.toLowerCase())
            : [];
        const fields = [record.title, record.body, record.url].map((value) =>
            typeof value === "string" ? value.toLowerCase() : ""
        );
        return tokens.every(({ tagOnly, needle }) =>
            tagOnly
                ? tags.some((tag) => tag.includes(needle))
                : fields.some((field) => field.includes(needle)) ||
                  tags.some((tag) => tag.includes(needle))
        );
    });
}

/**
 * Notes attached to exactly this URL: both sides are canonicalized
 * (credential-free http(s) href) before comparing, so host case and the
 * implicit trailing slash do not matter, but scheme, path, query, port,
 * and fragment all do. An unusable query URL matches nothing. Input order
 * is preserved.
 */
export function notesForUrl(notes: BrowserNote[], url: string): BrowserNote[] {
    const target = sanitizeUrl(url);
    if (!target || !Array.isArray(notes)) return [];
    return notes.filter((note) => {
        if (!isNoteLike(note)) return false;
        const record = note as unknown as Record<string, unknown>;
        return sanitizeUrl(record.url) === target;
    });
}

/**
 * Order notes pinned-first, then by `updatedAt` descending. Ties keep
 * their original relative order (stable, via an explicit index tiebreak).
 * Returns a new array referencing the input notes; the input array is not
 * mutated.
 */
export function sortNotes(notes: BrowserNote[]): BrowserNote[] {
    if (!Array.isArray(notes)) return [];
    const decorated = notes
        .filter(isNoteLike)
        .map((note, index) => ({ note, index }));
    decorated.sort((a, b) => {
        const aPinned = (a.note as unknown as Record<string, unknown>).pinned === true;
        const bPinned = (b.note as unknown as Record<string, unknown>).pinned === true;
        if (aPinned !== bPinned) return aPinned ? -1 : 1;
        const aUpdated = sanitizeTimestamp((a.note as unknown as Record<string, unknown>).updatedAt, 0);
        const bUpdated = sanitizeTimestamp((b.note as unknown as Record<string, unknown>).updatedAt, 0);
        if (aUpdated !== bUpdated) return bUpdated - aUpdated;
        return a.index - b.index;
    });
    return decorated.map(({ note }) => note);
}
