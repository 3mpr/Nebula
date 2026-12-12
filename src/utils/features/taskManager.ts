/**
 * Model rows for a browser-internal Task Manager (Chrome's Shift+Esc dialog).
 *
 * This module is pure and UI-agnostic: it resolves plain task records into
 * display rows and provides sorting, filtering, summarising, and end-task
 * eligibility. It intentionally has no DOM, Astro, time, or random inputs.
 *
 * Honesty note: Nebula (Superfission) tabs, extensions, and workspaces are
 * not separate OS processes with reliably attributable resident memory or
 * CPU counters. `memoryMb` is therefore a deterministic heuristic estimate
 * (unless the caller supplies a value), and `cpuPercent` is passed through
 * when supplied and `0` ("unknown") otherwise -- it is never sampled here.
 * Treat both as ordering/display estimates, not measured OS metrics.
 */

export type TaskKind = "tab" | "extension" | "workspace";

export type TaskSortKey = "memoryMb" | "cpuPercent" | "title" | "lastActiveAt";

export type TaskSortDirection = "asc" | "desc";

export interface TaskRowInput {
    id: string;
    kind: TaskKind;
    title: string;
    host?: string;
    cpuPercent?: number;
    memoryMb?: number;
    audible?: boolean;
    pinned?: boolean;
    discarded?: boolean;
    loading?: boolean;
    lastActiveAt?: number;
}

/** A task row with numeric fields resolved: `cpuPercent >= 0`, `memoryMb` in `1..4096`. */
export interface TaskRow extends TaskRowInput {
    cpuPercent: number;
    memoryMb: number;
}

export interface TaskSummary {
    count: number;
    tabs: number;
    extensions: number;
    totalMemoryMb: number;
    totalCpuPercent: number;
    audibleCount: number;
    discardedCount: number;
}

export interface CanEndTaskResult {
    ok: boolean;
    reason?: string;
}

export type EndTaskDecision = CanEndTaskResult;

export const MAX_TASK_ROWS = 100;
export const MAX_TASK_TITLE_LENGTH = 200;
export const MIN_MEMORY_MB = 1;
export const MAX_MEMORY_MB = 4096;

const MAX_HOST_LENGTH = 253;
const MAX_ID_LENGTH = 512;

// Heuristic bases (MB) and adjustments. See `estimateMemoryMb`.
const BASE_MEMORY_MB: Record<TaskKind, number> = {
    tab: 90,
    extension: 35,
    workspace: 60,
};
const DISCARDED_MEMORY_MB: Record<TaskKind, number> = {
    tab: 4,
    extension: 2,
    workspace: 3,
};
const AUDIBLE_MEMORY_MB = 45;
const LOADING_MEMORY_MB = 30;
const PINNED_MEMORY_MB = 8;

const TASK_KINDS = new Set<string>(["tab", "extension", "workspace"]);
const SORT_KEYS = new Set<string>(["memoryMb", "cpuPercent", "title", "lastActiveAt"]);

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength)
        .trimEnd();
    return cleaned || undefined;
}

function sanitizeKind(value: unknown): TaskKind {
    return typeof value === "string" && TASK_KINDS.has(value) ? (value as TaskKind) : "tab";
}

function clampMemoryMb(value: number): number {
    return Math.min(MAX_MEMORY_MB, Math.max(MIN_MEMORY_MB, Math.round(value)));
}

/** A caller-provided memory value wins, rounded then clamped to `1..4096`; anything else yields `undefined`. */
function providedMemoryMb(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? clampMemoryMb(value) : undefined;
}

function sanitizeCpuPercent(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

function sanitizeLastActiveAt(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : undefined;
}

function sanitizeId(value: unknown, index: number): string {
    const text = cleanText(value, MAX_ID_LENGTH);
    if (text) return text;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return `task-${index + 1}`;
}

/**
 * Estimate memory use in MB for a task.
 *
 * Heuristic (deterministic; estimates only, not measured RSS):
 * - If `memoryMb` is a finite number it wins: rounded and clamped to `1..4096`.
 * - A discarded task is already unloaded, so it collapses to a small residue
 *   (tab 4 MB, extension 2 MB, workspace 3 MB) regardless of other flags.
 * - Otherwise: base by kind (tab 90, extension 35, workspace 60 MB), plus
 *   +45 MB when audible (media decode/buffers), +30 MB while loading, and
 *   +8 MB when pinned (small retention overhead for kept-alive state).
 * - The result is clamped to `1..4096`. Unknown kinds fall back to the tab base.
 */
export function estimateMemoryMb(input: TaskRowInput): number {
    if (!isRecord(input)) return MIN_MEMORY_MB;
    const provided = providedMemoryMb(input.memoryMb);
    if (provided !== undefined) return provided;
    const kind = sanitizeKind(input.kind);
    if (input.discarded === true) return DISCARDED_MEMORY_MB[kind];
    let memoryMb = BASE_MEMORY_MB[kind];
    if (input.audible === true) memoryMb += AUDIBLE_MEMORY_MB;
    if (input.loading === true) memoryMb += LOADING_MEMORY_MB;
    if (input.pinned === true) memoryMb += PINNED_MEMORY_MB;
    return clampMemoryMb(memoryMb);
}

/**
 * Resolve untrusted/raw task records into display rows.
 *
 * - Non-arrays yield `[]`; non-object entries are skipped. At most 100 rows.
 * - Unknown/missing `kind` defaults to `"tab"`; unknown/missing/invalid
 *   `cpuPercent` resolves to `0` ("unknown", never sampled), negatives to `0`.
 * - `memoryMb` resolves via {@link estimateMemoryMb} (provided value clamped,
 *   otherwise the documented heuristic).
 * - Boolean flags resolve only on literal `true`; invalid `host`/`lastActiveAt`
 *   are omitted rather than set to `undefined`.
 * - `title` is cleaned and truncated to 200 chars, falling back to the cleaned
 *   `host`, then `"Untitled"`. Missing ids get a deterministic `task-<n>` id.
 * - Input records are never mutated.
 */
export function sanitizeTaskRows(raw: unknown): TaskRow[] {
    if (!Array.isArray(raw)) return [];
    const rows: TaskRow[] = [];
    for (let index = 0; index < raw.length && rows.length < MAX_TASK_ROWS; index++) {
        const entry: unknown = raw[index];
        if (!isRecord(entry)) continue;
        const kind = sanitizeKind(entry.kind);
        const host = cleanText(entry.host, MAX_HOST_LENGTH);
        const title =
            cleanText(entry.title, MAX_TASK_TITLE_LENGTH) ??
            (host ? host.slice(0, MAX_TASK_TITLE_LENGTH) : "Untitled");
        const audible = entry.audible === true;
        const pinned = entry.pinned === true;
        const discarded = entry.discarded === true;
        const loading = entry.loading === true;
        const lastActiveAt = sanitizeLastActiveAt(entry.lastActiveAt);
        const memoryMb =
            providedMemoryMb(entry.memoryMb) ??
            estimateMemoryMb({ id: "", kind, title, host, audible, pinned, discarded, loading });
        rows.push({
            id: sanitizeId(entry.id, index),
            kind,
            title,
            cpuPercent: sanitizeCpuPercent(entry.cpuPercent),
            memoryMb,
            audible,
            pinned,
            discarded,
            loading,
            ...(host ? { host } : {}),
            ...(lastActiveAt !== undefined ? { lastActiveAt } : {}),
        });
    }
    return rows;
}

function numericField(row: TaskRow, key: "memoryMb" | "cpuPercent"): number {
    const value: unknown = (row as unknown as { [field: string]: unknown })[key];
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function lastActiveField(row: TaskRow): number {
    const value: unknown = row.lastActiveAt;
    return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function titleField(row: TaskRow): string {
    return typeof row.title === "string" ? row.title.toLowerCase() : "";
}

/**
 * Sort rows by `key`/`dir` without mutating the input array.
 *
 * Stable in both directions: rows whose keys compare equal always keep their
 * original relative order (descending reverses the key comparison only, never
 * the tie order). Missing/invalid numeric keys count as `0`; titles compare
 * case-insensitively by code point (no locale dependence). Defaults when
 * omitted/invalid: key `"memoryMb"`, direction `"desc"` (numeric/timestamp
 * keys) or `"asc"` (title).
 */
export function sortTaskRows(
    rows: readonly TaskRow[],
    key: TaskSortKey = "memoryMb",
    dir?: TaskSortDirection,
): TaskRow[] {
    if (!Array.isArray(rows)) return [];
    const safeKey: TaskSortKey =
        typeof key === "string" && SORT_KEYS.has(key) ? key : "memoryMb";
    const safeDir: TaskSortDirection =
        dir === "asc" || dir === "desc" ? dir : safeKey === "title" ? "asc" : "desc";
    const factor = safeDir === "asc" ? 1 : -1;
    const decorated = rows.map((row, index) => ({ row, index }));
    decorated.sort((left, right) => {
        let comparison = 0;
        if (safeKey === "title") {
            const a = titleField(left.row);
            const b = titleField(right.row);
            comparison = a < b ? -1 : a > b ? 1 : 0;
        } else if (safeKey === "lastActiveAt") {
            comparison = lastActiveField(left.row) - lastActiveField(right.row);
        } else {
            comparison = numericField(left.row, safeKey) - numericField(right.row, safeKey);
        }
        if (comparison !== 0) return comparison * factor;
        return left.index - right.index;
    });
    return decorated.map((entry) => entry.row);
}

/**
 * Keep rows whose title, host, or kind contains `query` (case-insensitive,
 * trimmed substring). An empty/blank query returns a copy of all rows.
 * Input order is preserved and the input array is not mutated.
 */
export function filterTaskRows(
    rows: readonly TaskRow[],
    query: string | null | undefined,
): TaskRow[] {
    if (!Array.isArray(rows)) return [];
    const needle =
        typeof query === "string" || query == null
            ? (query ?? "").trim().toLowerCase()
            : String(query).trim().toLowerCase();
    if (!needle) return rows.slice();
    return rows.filter((row) => {
        if (!isRecord(row)) return false;
        return [row.title, row.host, row.kind].some(
            (value) => typeof value === "string" && value.toLowerCase().includes(needle),
        );
    });
}

/**
 * Totals over resolved rows. `count` includes workspaces, while `tabs` and
 * `extensions` count only those kinds. Per-row memory uses
 * {@link estimateMemoryMb} (provided values clamped, missing values estimated)
 * so totals are the estimated footprint; missing/invalid CPU counts as `0`.
 * `totalCpuPercent` is rounded to two decimals to avoid float noise.
 */
export function summarizeTasks(rows: readonly TaskRow[]): TaskSummary {
    const summary: TaskSummary = {
        count: 0,
        tabs: 0,
        extensions: 0,
        totalMemoryMb: 0,
        totalCpuPercent: 0,
        audibleCount: 0,
        discardedCount: 0,
    };
    if (!Array.isArray(rows)) return summary;
    for (const row of rows) {
        if (!isRecord(row)) continue;
        const input = row as unknown as TaskRowInput;
        summary.count += 1;
        if (row.kind === "tab") summary.tabs += 1;
        else if (row.kind === "extension") summary.extensions += 1;
        summary.totalMemoryMb += estimateMemoryMb(input);
        summary.totalCpuPercent += sanitizeCpuPercent(row.cpuPercent);
        if (row.audible === true) summary.audibleCount += 1;
        if (row.discarded === true) summary.discardedCount += 1;
    }
    summary.totalCpuPercent = Math.round(summary.totalCpuPercent * 100) / 100;
    return summary;
}

/**
 * Whether the Task Manager's "End task" action may target this row.
 *
 * Rules:
 * - Discarded tasks (any kind) cannot be ended: they are already unloaded.
 * - Workspaces cannot be ended directly (that would implicitly close every
 *   tab inside them); end an individual tab in the workspace instead.
 * - Unknown kinds and missing tasks cannot be ended.
 * - Normal and pinned tabs/extensions may be ended; pinning or loading does
 *   not block an explicit end action.
 */
export function canEndTask(row: TaskRowInput | null | undefined): CanEndTaskResult {
    if (!isRecord(row)) return { ok: false, reason: "Task not found." };
    if (row.discarded === true) {
        return { ok: false, reason: "Discarded tasks are already unloaded and cannot be ended." };
    }
    if (row.kind === "workspace") {
        return {
            ok: false,
            reason: "Workspaces cannot be ended directly; end a tab in the workspace instead.",
        };
    }
    if (row.kind !== "tab" && row.kind !== "extension") {
        return { ok: false, reason: "Unknown task type." };
    }
    return { ok: true };
}

/**
 * Format MB for display: whole MB below 1 GiB (`"850 MB"`), otherwise GB
 * with one decimal (`"1.0 GB"`, `"1.2 GB"`). The unit is chosen before
 * rounding, except values that round up to 1024 MB promote to `"1.0 GB"`.
 * Negative, non-finite, or non-number input formats as `"0 MB"`.
 */
export function formatMemoryMb(mb: number): string {
    const value = typeof mb === "number" && Number.isFinite(mb) ? Math.max(0, mb) : 0;
    if (value < 1024 && Math.round(value) < 1024) return `${Math.round(value)} MB`;
    return `${(value / 1024).toFixed(1)} GB`;
}
