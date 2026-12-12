/**
 * Named session snapshots (inspired by Vivaldi Sessions / Opera session
 * snapshots): a named, restorable copy of a whole tab set.
 *
 * Pure TypeScript with no DOM/Astro dependencies. Time and ids are injected
 * by callers (`now` / `id` options) so behaviour is deterministic in tests;
 * production callers may omit them and get `Date.now()` / a generated id.
 *
 * Validation is standalone but mirrors the session rules in
 * `src/utils/browserData.ts` (`savedPages(..., includeSessionMeta)`):
 * http/https URLs only with no credentials, titles capped at 200 chars,
 * group colours limited to a whitelist, group names sanitized and capped
 * at 32 chars, zoom clamped to 50..200, and boolean restore flags kept
 * only when literally `true`.
 *
 * Active-tab model: a snapshot stores `activeIndex` only. Per-page `active`
 * flags (as used by raw browserData session entries) are NOT supported here
 * and are dropped during sanitization.
 *
 * `MAX_PAGES_PER_SNAPSHOT` (24) deliberately exceeds browserData's
 * `MAX_TABS` (12): a snapshot is stored data, not a live tab set. The
 * integration layer may chunk a {@link restorePlan} into batches of at most
 * `MAX_TABS` pages when actually opening tabs. This module never opens tabs.
 */

export interface SnapshotPage {
    url: string;
    title: string;
    visitedAt: number;
    pinned?: boolean;
    groupColor?: string;
    groupName?: string;
    zoom?: number;
    discarded?: boolean;
    collapsed?: boolean;
}

export interface SessionSnapshot {
    id: string;
    name: string;
    createdAt: number;
    pages: SnapshotPage[];
    activeIndex: number;
}

export interface CreateSnapshotOptions {
    now?: number;
    id?: string;
    activeIndex?: number;
}

export interface RestorePlan {
    pages: SnapshotPage[];
    activeIndex: number;
}

export interface SnapshotDiff {
    /**
     * URLs in the snapshot but not in the current pages: restoring the
     * snapshot would newly open these.
     */
    added: string[];
    /**
     * URLs in the current pages but not in the snapshot.
     */
    removed: string[];
    /**
     * URLs present in both the snapshot and the current pages.
     */
    kept: string[];
}

export const MAX_SNAPSHOTS = 20;
export const MAX_PAGES_PER_SNAPSHOT = 24;
export const MAX_SNAPSHOT_NAME_LENGTH = 48;
export const DEFAULT_SNAPSHOT_NAME = "Untitled snapshot";

const MAX_SNAPSHOT_ID_LENGTH = 128;
const MAX_PAGE_TITLE_LENGTH = 200;
const MAX_GROUP_NAME_LENGTH = 32;
const SESSION_GROUP_COLORS = new Set(["blue", "cyan", "purple", "green", "yellow", "red"]);

let fallbackIdCounter = 0;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

// Mirrors `webUrl` in browserData.ts: absolute http(s) only, no credentials.
function webUrl(value: unknown): string | null {
    if (typeof value !== "string" || value.length > 4096) return null;
    try {
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
        return url.href;
    } catch {
        return null;
    }
}

function cleanSnapshotName(value: unknown): string {
    if (typeof value !== "string") return "";
    return value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_SNAPSHOT_NAME_LENGTH)
        .trimEnd();
}

function snapshotNameOrDefault(value: unknown): string {
    return cleanSnapshotName(value) || DEFAULT_SNAPSHOT_NAME;
}

function cleanSnapshotId(value: unknown): string {
    if (typeof value !== "string") return "";
    return value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_SNAPSHOT_ID_LENGTH)
        .trimEnd();
}

function sanitizeTimestamp(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function resolveNow(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : Date.now();
}

function generateSnapshotId(createdAt: number): string {
    const cryptoObject = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
    try {
        const generated = cryptoObject?.randomUUID?.();
        if (generated) return generated;
    } catch {
        // Fall through to the deterministic counter-based id below.
    }
    fallbackIdCounter += 1;
    return `snapshot-${createdAt}-${fallbackIdCounter}`;
}

// Finite values are truncated and clamped into [0, pageCount - 1];
// missing/non-finite values (NaN, Infinity, non-numbers) repair to 0.
function clampActiveIndex(value: unknown, pageCount: number): number {
    if (pageCount <= 0) return 0;
    if (typeof value !== "number" || !Number.isFinite(value)) return 0;
    const index = Math.trunc(value);
    if (index < 0) return 0;
    if (index >= pageCount) return pageCount - 1;
    return index;
}

function sanitizePages(value: unknown, limit = MAX_PAGES_PER_SNAPSHOT): SnapshotPage[] {
    if (!Array.isArray(value) || limit <= 0) return [];
    const seen = new Set<string>();
    const pages: SnapshotPage[] = [];
    for (const entry of value) {
        if (!isRecord(entry)) continue;
        const url = webUrl(entry.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const page: SnapshotPage = {
            url,
            title:
                typeof entry.title === "string"
                    ? entry.title.slice(0, MAX_PAGE_TITLE_LENGTH)
                    : new URL(url).hostname,
            visitedAt: sanitizeTimestamp(entry.visitedAt),
        };
        if (entry.pinned === true) page.pinned = true;
        if (typeof entry.groupColor === "string" && SESSION_GROUP_COLORS.has(entry.groupColor)) {
            page.groupColor = entry.groupColor;
        }
        if (typeof entry.groupName === "string") {
            const groupName = entry.groupName
                .replace(/[\u0000-\u001f\u007f-\u009f"\\]/g, " ")
                .replace(/\s+/g, " ")
                .trim()
                .slice(0, MAX_GROUP_NAME_LENGTH)
                .trimEnd();
            if (groupName) page.groupName = groupName;
        }
        if (typeof entry.zoom === "number" && Number.isFinite(entry.zoom)) {
            page.zoom = Math.max(50, Math.min(200, Math.round(entry.zoom)));
        }
        if (entry.discarded === true) page.discarded = true;
        // Deliberately no `active` handling: snapshots use activeIndex only.
        if (entry.collapsed === true) page.collapsed = true;
        pages.push(page);
        if (pages.length >= limit) break;
    }
    return pages;
}

function sanitizeSnapshotEntry(value: unknown): SessionSnapshot | null {
    if (!isRecord(value)) return null;
    const id = cleanSnapshotId(value.id);
    if (!id) return null;
    const pages = sanitizePages(value.pages);
    if (pages.length === 0) return null;
    return {
        id,
        name: snapshotNameOrDefault(value.name),
        createdAt: sanitizeTimestamp(value.createdAt),
        pages,
        activeIndex: clampActiveIndex(value.activeIndex, pages.length),
    };
}

function clonePages(pages: readonly SnapshotPage[]): SnapshotPage[] {
    return pages.map((page) => ({ ...page }));
}

/**
 * Create a snapshot from `pages`, sanitizing and deduplicating by canonical
 * URL (first page per URL wins) and capping at `MAX_PAGES_PER_SNAPSHOT`.
 * `activeIndex` comes from `opts.activeIndex` only (per-page `active` flags
 * are dropped): a finite value is truncated and clamped to a valid index,
 * anything else becomes 0. Returns `null` when no valid pages remain.
 * An empty/invalid `name` falls back to `DEFAULT_SNAPSHOT_NAME`.
 */
export function createSnapshot(
    name: string,
    pages: readonly SnapshotPage[],
    opts: CreateSnapshotOptions = {}
): SessionSnapshot | null {
    const cleanPages = sanitizePages(pages);
    if (cleanPages.length === 0) return null;
    const options: CreateSnapshotOptions = isRecord(opts) ? opts : {};
    const createdAt = resolveNow(options.now);
    return {
        id: cleanSnapshotId(options.id) || generateSnapshotId(createdAt),
        name: snapshotNameOrDefault(name),
        createdAt,
        pages: cleanPages,
        activeIndex: clampActiveIndex(options.activeIndex, cleanPages.length),
    };
}

/**
 * Sanitize untrusted snapshot data into a snapshot list. Accepts a JSON
 * string, an already-parsed array, or an envelope object with a `snapshots`
 * array; anything else (including malformed JSON) yields `[]`.
 *
 * Every field is sanitized with the session rules described above, snapshot
 * ids are deduplicated (first wins), snapshots with no valid id or no valid
 * pages are dropped, `activeIndex` is repaired by truncation/clamping (see
 * {@link clampActiveIndex} behaviour: out-of-range clamps, NaN repairs to
 * 0), input order is preserved (no sorting), and the result is capped at
 * `MAX_SNAPSHOTS` entries.
 */
export function parseSessionSnapshots(raw: unknown): SessionSnapshot[] {
    let value: unknown = raw;
    if (typeof value === "string") {
        if (!value.trim()) return [];
        try {
            value = JSON.parse(value);
        } catch {
            return [];
        }
    }
    let list: unknown[];
    if (Array.isArray(value)) {
        list = value;
    } else if (isRecord(value) && Array.isArray(value.snapshots)) {
        list = value.snapshots;
    } else {
        return [];
    }
    const seen = new Set<string>();
    const snapshots: SessionSnapshot[] = [];
    for (const entry of list) {
        const snapshot = sanitizeSnapshotEntry(entry);
        if (!snapshot || seen.has(snapshot.id)) continue;
        seen.add(snapshot.id);
        snapshots.push(snapshot);
        if (snapshots.length >= MAX_SNAPSHOTS) break;
    }
    return snapshots;
}

/**
 * Serialize snapshots to a JSON string (a bare array). The output is already
 * sanitized via {@link parseSessionSnapshots}, so
 * `parseSessionSnapshots(serializeSessionSnapshots(x))` round-trips.
 */
export function serializeSessionSnapshots(snapshots: readonly SessionSnapshot[]): string {
    return JSON.stringify(parseSessionSnapshots(snapshots));
}

/**
 * Rename the snapshot with `id`, returning a new list (the input is not
 * mutated). The new name is sanitized and capped at 48 chars; an
 * empty/invalid name leaves the snapshot unchanged. Unknown ids also leave
 * the (sanitized) list unchanged.
 */
export function renameSnapshot(
    snapshots: readonly SessionSnapshot[],
    id: string,
    name: string
): SessionSnapshot[] {
    const list = parseSessionSnapshots(snapshots);
    const targetId = cleanSnapshotId(id);
    const cleanName = cleanSnapshotName(name);
    if (!targetId || !cleanName) return list;
    return list.map((snapshot) =>
        snapshot.id === targetId
            ? { ...snapshot, name: cleanName, pages: clonePages(snapshot.pages) }
            : snapshot
    );
}

/**
 * Delete the snapshot with `id`, returning a new list (the input is not
 * mutated). Unknown ids leave the (sanitized) list unchanged.
 */
export function deleteSnapshot(
    snapshots: readonly SessionSnapshot[],
    id: string
): SessionSnapshot[] {
    const targetId = cleanSnapshotId(id);
    return parseSessionSnapshots(snapshots).filter((snapshot) => snapshot.id !== targetId);
}

/**
 * Duplicate a snapshot with a fresh id/creation time and the name
 * `"<name> (copy)"` (the base name is truncated so the result stays within
 * 48 chars). `now`/`id` may be injected for determinism. Returns `null`
 * when the source sanitizes to no valid pages or has no valid id.
 */
export function duplicateSnapshot(
    snapshot: SessionSnapshot,
    now?: number,
    id?: string
): SessionSnapshot | null {
    const source = sanitizeSnapshotEntry(snapshot);
    if (!source) return null;
    const createdAt = resolveNow(now);
    const suffix = " (copy)";
    const copyName = `${source.name
        .slice(0, MAX_SNAPSHOT_NAME_LENGTH - suffix.length)
        .trimEnd()}${suffix}`;
    return {
        id: cleanSnapshotId(id) || generateSnapshotId(createdAt),
        name: copyName,
        createdAt,
        pages: clonePages(source.pages),
        activeIndex: source.activeIndex,
    };
}

function sanitizeCurrentUrls(currentPages: unknown): string[] {
    if (!Array.isArray(currentPages)) return [];
    const seen = new Set<string>();
    const urls: string[] = [];
    for (const entry of currentPages) {
        const rawUrl = typeof entry === "string" ? entry : isRecord(entry) ? entry.url : undefined;
        const url = webUrl(rawUrl);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        urls.push(url);
    }
    return urls;
}

/**
 * Compare a snapshot against the current pages by canonical URL:
 * - `added`: in the snapshot but not current (restoring would open these)
 * - `removed`: in the current pages but not the snapshot
 * - `kept`: in both
 *
 * `added`/`kept` follow snapshot page order; `removed` follows current-page
 * order. Invalid URLs are dropped and duplicates collapse (first wins).
 */
export function diffSnapshot(
    snapshot: SessionSnapshot,
    currentPages: readonly { url: string }[]
): SnapshotDiff {
    const sanitized = sanitizeSnapshotEntry(snapshot);
    const snapshotUrls = sanitized ? sanitized.pages.map((page) => page.url) : [];
    const snapshotSet = new Set(snapshotUrls);
    const currentUrls = sanitizeCurrentUrls(currentPages);
    const currentSet = new Set(currentUrls);
    return {
        added: snapshotUrls.filter((url) => !currentSet.has(url)),
        removed: currentUrls.filter((url) => !snapshotSet.has(url)),
        kept: snapshotUrls.filter((url) => currentSet.has(url)),
    };
}

/**
 * The pages to restore, in snapshot order, plus the clamped `activeIndex`.
 * Always returns fresh copies; an invalid/empty snapshot yields
 * `{ pages: [], activeIndex: 0 }`. The caller may chunk `pages` into
 * batches of at most `MAX_TABS` (see module docs) before opening tabs.
 */
export function restorePlan(snapshot: SessionSnapshot): RestorePlan {
    const sanitized = sanitizeSnapshotEntry(snapshot);
    if (!sanitized) return { pages: [], activeIndex: 0 };
    return { pages: clonePages(sanitized.pages), activeIndex: sanitized.activeIndex };
}
