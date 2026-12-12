// Firefox View-inspired recency list: recently closed tabs/windows and
// recently visited pages grouped by local calendar recency. Pure and
// deterministic — the caller injects "now" (epoch ms or Date); this module
// never reads the clock, the DOM, or any storage.
//
// Decisions (pinned by firefoxView.test.mjs):
// - URLs must be absolute http/https with a hostname and no embedded
//   credentials; the canonical href is stored, so case/default-port
//   variants dedupe together (mirrors webUrl in browserData.ts).
// - parseViewEntries returns entries sorted by visitedAt descending and
//   capped at the newest MAX_VIEW_ENTRIES after dedupe. Dedupe is by
//   (kind, canonical url); the newest visitedAt wins, ties keep the first
//   occurrence encountered.
// - Missing/invalid kind defaults to "history" (legacy history/closed-tab
//   records carry no kind); missing/invalid visitedAt defaults to 0.
// - Title is trimmed, truncated to 200 chars, and falls back to the
//   hostname when missing or blank.
// - Buckets use local calendar days, not rolling 24h windows: Today is the
//   same local day as now, Yesterday the previous local day, "Last 7 days"
//   is 2–7 calendar days ago inclusive, and Older is 8+ days ago. Future
//   timestamps (including future calendar days) clamp into Today. Empty
//   buckets are omitted; entries sort by visitedAt descending per bucket.
// - relativeDayLabel: "Today" (incl. future), "Yesterday", "N days ago"
//   for 2–7 days, otherwise "D MMM" in English with no leading zero and no
//   year (e.g. "12 Jan"). It uses local-time getters, so callers/tests
//   should construct timestamps from local Date components for TZ-safe
//   results. An invalid visitedAt yields "Older"; an invalid now yields
//   the plain "D MMM" date label.
// - groupViewEntries re-runs parseViewEntries, so it is idempotent on
//   already-parsed entries and safe on raw ones. searchViewEntries is a
//   plain order-preserving filter over the entries it is given.

export type ViewEntryKind = "closed-tab" | "history" | "snapshot";

export interface ViewEntry {
    id?: string;
    url: string;
    title: string;
    visitedAt: number;
    kind: ViewEntryKind;
}

export type ViewGroupLabel = "Today" | "Yesterday" | "Last 7 days" | "Older";

export interface ViewGroup {
    label: ViewGroupLabel;
    entries: ViewEntry[];
}

export const MAX_VIEW_ENTRIES = 500;
export const MAX_VIEW_TITLE_LENGTH = 200;

const MAX_VIEW_URL_LENGTH = 4096;
const MAX_VIEW_ID_LENGTH = 200;
const DAY_MS = 86_400_000;
const VIEW_KINDS = new Set<ViewEntryKind>(["closed-tab", "history", "snapshot"]);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const GROUP_ORDER: ViewGroupLabel[] = ["Today", "Yesterday", "Last 7 days", "Older"];

function parseWebUrl(value: unknown): URL | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_VIEW_URL_LENGTH) return null;
    try {
        const url = new URL(trimmed);
        if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
        if (!url.hostname) return null;
        return url;
    } catch {
        return null;
    }
}

function sanitizeTitle(value: unknown, hostname: string): string {
    if (typeof value !== "string") return hostname;
    const cleaned = value.trim().slice(0, MAX_VIEW_TITLE_LENGTH).trimEnd();
    return cleaned || hostname;
}

function sanitizeKind(value: unknown): ViewEntryKind {
    return typeof value === "string" && VIEW_KINDS.has(value as ViewEntryKind)
        ? (value as ViewEntryKind)
        : "history";
}

function sanitizeId(value: unknown): string | undefined {
    if (typeof value === "string") {
        const cleaned = value.trim().slice(0, MAX_VIEW_ID_LENGTH).trimEnd();
        return cleaned || undefined;
    }
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return undefined;
}

function sanitizeVisitedAt(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

export function parseViewEntries(raw: unknown): ViewEntry[] {
    if (!Array.isArray(raw)) return [];
    const byKey = new Map<string, ViewEntry>();
    for (const item of raw) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        const record = item as Record<string, unknown>;
        const parsedUrl = parseWebUrl(record.url);
        if (!parsedUrl) continue;
        const kind = sanitizeKind(record.kind);
        const visitedAt = sanitizeVisitedAt(record.visitedAt);
        const id = sanitizeId(record.id);
        const entry: ViewEntry = {
            ...(id !== undefined ? { id } : {}),
            url: parsedUrl.href,
            title: sanitizeTitle(record.title, parsedUrl.hostname),
            visitedAt,
            kind,
        };
        const key = `${kind}\n${entry.url}`;
        const existing = byKey.get(key);
        if (!existing || visitedAt > existing.visitedAt) byKey.set(key, entry);
    }
    return [...byKey.values()]
        .sort((a, b) => b.visitedAt - a.visitedAt)
        .slice(0, MAX_VIEW_ENTRIES);
}

function timestampOf(value: number | Date): number {
    if (value instanceof Date) return value.getTime();
    return typeof value === "number" ? value : Number.NaN;
}

// Ordinal of the local calendar day (via its Y/M/D components in UTC, so
// DST-shifted local days still differ by exactly 1).
function localDayOrdinal(date: Date): number {
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / DAY_MS;
}

function calendarDaysAgo(visited: Date, now: Date): number {
    return localDayOrdinal(now) - localDayOrdinal(visited);
}

export function groupViewEntries(entries: readonly ViewEntry[], now: number | Date): ViewGroup[] {
    const parsed = parseViewEntries(entries);
    if (!parsed.length) return [];
    const nowMs = timestampOf(now);
    const nowDate = Number.isFinite(nowMs) ? new Date(nowMs) : null;
    if (!nowDate || Number.isNaN(nowDate.getTime())) {
        return [{ label: "Older", entries: parsed }];
    }
    const buckets = new Map<ViewGroupLabel, ViewEntry[]>(GROUP_ORDER.map((label) => [label, []]));
    for (const entry of parsed) {
        const daysAgo = calendarDaysAgo(new Date(entry.visitedAt), nowDate);
        const label: ViewGroupLabel = daysAgo <= 0
            ? "Today"
            : daysAgo === 1
              ? "Yesterday"
              : daysAgo <= 7
                ? "Last 7 days"
                : "Older";
        buckets.get(label)?.push(entry);
    }
    return GROUP_ORDER
        .map((label) => ({ label, entries: buckets.get(label) ?? [] }))
        .filter((group) => group.entries.length > 0);
}

export function searchViewEntries(entries: readonly ViewEntry[], query: string): ViewEntry[] {
    if (!Array.isArray(entries)) return [];
    const needle = (typeof query === "string" ? query.trim() : "").toLowerCase();
    if (!needle) return [...entries];
    return entries.filter((entry) => {
        if (!entry || typeof entry !== "object") return false;
        const record = entry as { title?: unknown; url?: unknown };
        const title = typeof record.title === "string" ? record.title : "";
        const url = typeof record.url === "string" ? record.url : "";
        let host = "";
        try {
            host = new URL(url).hostname;
        } catch {
            host = "";
        }
        return title.toLowerCase().includes(needle)
            || url.toLowerCase().includes(needle)
            || host.toLowerCase().includes(needle);
    });
}

export function relativeDayLabel(visitedAt: number | Date, now: number | Date): string {
    const visitedMs = timestampOf(visitedAt);
    const visitedDate = Number.isFinite(visitedMs) ? new Date(visitedMs) : null;
    if (!visitedDate || Number.isNaN(visitedDate.getTime())) return "Older";
    const dateLabel = `${visitedDate.getDate()} ${MONTHS[visitedDate.getMonth()]}`;
    const nowMs = timestampOf(now);
    const nowDate = Number.isFinite(nowMs) ? new Date(nowMs) : null;
    if (!nowDate || Number.isNaN(nowDate.getTime())) return dateLabel;
    const daysAgo = calendarDaysAgo(visitedDate, nowDate);
    if (daysAgo <= 0) return "Today";
    if (daysAgo === 1) return "Yesterday";
    if (daysAgo <= 7) return `${daysAgo} days ago`;
    return dateLabel;
}

export function mergeViewEntries(a: unknown, b: unknown): ViewEntry[] {
    return parseViewEntries([
        ...(Array.isArray(a) ? a : []),
        ...(Array.isArray(b) ? b : []),
    ]);
}
