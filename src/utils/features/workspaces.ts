// Named workspaces (inspired by Zen/Floorp/Vivaldi): a small, pure,
// framework-free model that filters/assigns tabs by workspace and can
// auto-route URLs to a workspace via pinned host suffixes. No DOM, no
// storage, no framework imports — the caller owns persistence (see
// serializeWorkspaces/parseWorkspaceState) and rendering.
//
// Decisions (also covered by workspaces.test.mjs):
// - createWorkspace returns `null` (never throws) on an empty/invalid
//   name, an invalid or duplicate explicit id, or when MAX_WORKSPACES is
//   already reached. An unrecognized color repairs to the default "blue"
//   instead of failing, matching the repair-on-parse philosophy below.
// - Tab membership is the *effective* workspace: an explicit entry in
//   `assignments` wins; an unassigned tab (or one whose assignment points
//   at a missing workspace) effectively belongs to the first/default
//   workspace (`workspaces[0]`), never to any other workspace, so newly
//   opened tabs stay visible in the default workspace instead of
//   vanishing from every view. `assignTab(state, tabId, null)` therefore
//   means "back to the default workspace" (the assignment entry is
//   removed). `workspaceOfTab` returns this effective workspace, so
//   `tab ∈ tabsForWorkspace(w)` iff `workspaceOfTab(tab)?.id === w.id`.
//   With zero workspaces there is no default: tabsForWorkspace returns []
//   and workspaceOfTab returns null (callers may treat "no workspaces"
//   as "no filtering" and show every tab).
// - `tabsForWorkspace(tabs, state, null)` targets the active workspace;
//   any other string targets that workspace, and an unknown id yields [].
// - Active invariant: with >= 1 workspace exactly one is active. A
//   missing/unknown activeId repairs to the first workspace; with zero
//   workspaces activeId is null. Repair happens in parseWorkspaceState,
//   serializeWorkspaces, assignTab, tabsForWorkspace and workspaceOfTab.
// - assignTab is immutable-ish: on change it returns a new state object
//   with a new `assignments` record (the `workspaces` array reference is
//   reused, never mutated). No-op calls (invalid tab id, unknown
//   workspace, already assigned there, unassigning an unassigned tab, or
//   the MAX_ASSIGNMENTS cap for a brand-new tab) return the input state
//   object itself, unchanged.

export const WORKSPACE_COLORS = ["blue", "cyan", "purple", "green", "yellow", "red", "grey"] as const;
export type WorkspaceColor = (typeof WORKSPACE_COLORS)[number];

export interface Workspace {
    id: string;
    name: string;
    color: WorkspaceColor;
    // Host suffixes (e.g. "example.com", "docs.example.com"); a URL whose
    // hostname equals a suffix or ends with "." + suffix matches.
    pinnedHosts: string[];
    createdAt: number;
}

export interface WorkspaceState {
    workspaces: Workspace[];
    activeId: string | null;
    assignments: Record<string, string>;
}

export const MAX_WORKSPACES = 12;
export const MAX_WORKSPACE_NAME_LENGTH = 32;
export const MAX_WORKSPACE_ID_LENGTH = 64;
export const MAX_PINNED_HOSTS_PER_WORKSPACE = 20;
export const MAX_HOST_LENGTH = 253;
export const MAX_TAB_ID_LENGTH = 128;
export const MAX_ASSIGNMENTS = 500;

const DEFAULT_WORKSPACE_COLOR: WorkspaceColor = "blue";
const WORKSPACE_COLOR_VALUES: ReadonlySet<WorkspaceColor> = new Set(WORKSPACE_COLORS);

export function emptyWorkspaceState(): WorkspaceState {
    return { workspaces: [], activeId: null, assignments: {} };
}

export function sanitizeWorkspaceName(value: unknown): string {
    if (typeof value !== "string") return "";
    return value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_WORKSPACE_NAME_LENGTH)
        .trimEnd();
}

function sanitizeWorkspaceColor(value: unknown): WorkspaceColor {
    if (typeof value !== "string") return DEFAULT_WORKSPACE_COLOR;
    const lower = value.trim().toLowerCase();
    return WORKSPACE_COLOR_VALUES.has(lower as WorkspaceColor) ? (lower as WorkspaceColor) : DEFAULT_WORKSPACE_COLOR;
}

function sanitizeWorkspaceId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const id = value.trim();
    if (!id || id.length > MAX_WORKSPACE_ID_LENGTH) return null;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) return null;
    return id;
}

function sanitizeTimestamp(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

// A pinned host is a bare host suffix only: lowercased, leading dot(s)
// and one trailing root dot stripped. Anything carrying a scheme, path,
// credentials, port, query/fragment, wildcard or whitespace is rejected
// by the label check below (labels are [a-z0-9-], 1-63 chars, and may
// not start or end with "-").
export function sanitizePinnedHost(value: unknown): string | null {
    if (typeof value !== "string") return null;
    let host = value.trim().toLowerCase().replace(/^\.+/, "");
    if (host.endsWith(".")) host = host.slice(0, -1);
    if (!host || host.length > MAX_HOST_LENGTH) return null;
    for (const label of host.split(".")) {
        if (label.length < 1 || label.length > 63) return null;
        if (!/^[a-z0-9-]+$/.test(label)) return null;
        if (label.startsWith("-") || label.endsWith("-")) return null;
    }
    return host;
}

function sanitizePinnedHosts(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const hosts: string[] = [];
    for (const entry of value) {
        const host = sanitizePinnedHost(entry);
        if (!host || seen.has(host)) continue;
        seen.add(host);
        hosts.push(host);
        if (hosts.length >= MAX_PINNED_HOSTS_PER_WORKSPACE) break;
    }
    return hosts;
}

function sanitizeTabId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const id = value.trim();
    if (!id || id.length > MAX_TAB_ID_LENGTH) return null;
    if (/[\u0000-\u001f\u007f-\u009f]/.test(id)) return null;
    return id;
}

export function parseWorkspaces(raw: unknown): Workspace[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const workspaces: Workspace[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const record = entry as Record<string, unknown>;
        const id = sanitizeWorkspaceId(record.id);
        const name = sanitizeWorkspaceName(record.name);
        if (!id || !name || seen.has(id)) continue;
        seen.add(id);
        workspaces.push({
            id,
            name,
            color: sanitizeWorkspaceColor(record.color),
            pinnedHosts: sanitizePinnedHosts(record.pinnedHosts),
            createdAt: sanitizeTimestamp(record.createdAt, 0),
        });
        if (workspaces.length >= MAX_WORKSPACES) break;
    }
    return workspaces;
}

// Positional signature (name, color?, existing?, now?, id?) so callers
// can inject a deterministic clock/id in tests. `existing` is re-parsed
// (sanitized + capped) before the cap/id-collision checks. Pass `pinnedHosts`
// is intentionally absent: a fresh workspace starts with none — build the
// stored list via parseWorkspaces/parseWorkspaceState.
export function createWorkspace(
    name: unknown,
    color?: unknown,
    existing?: readonly Workspace[],
    now?: number,
    id?: unknown,
): Workspace | null {
    const cleanName = sanitizeWorkspaceName(name);
    if (!cleanName) return null;
    const existingList = parseWorkspaces(existing ?? []);
    if (existingList.length >= MAX_WORKSPACES) return null;
    const createdAt = sanitizeTimestamp(now, Math.floor(Date.now()));
    let cleanId: string | null;
    if (id !== undefined) {
        cleanId = sanitizeWorkspaceId(id);
        if (!cleanId) return null;
        if (existingList.some((workspace) => workspace.id === cleanId)) return null;
    } else {
        const base = `ws-${createdAt}`;
        cleanId = base;
        let counter = 2;
        while (existingList.some((workspace) => workspace.id === cleanId)) {
            cleanId = `${base}-${counter}`;
            counter += 1;
        }
    }
    return {
        id: cleanId,
        name: cleanName,
        color: sanitizeWorkspaceColor(color),
        pinnedHosts: [],
        createdAt,
    };
}

// Longest pinned-host suffix wins; ties keep the earliest workspace.
// Only http/https URLs without credentials resolve, and re-sanitizing
// each stored suffix means raw (unparsed) workspace objects still match
// safely. "evil-example.com" never matches suffix "example.com" because
// equality or a "." boundary is required.
export function resolveWorkspaceForUrl(url: unknown, workspaces: readonly Workspace[]): Workspace | null {
    if (typeof url !== "string" || url.length > 4096 || !Array.isArray(workspaces)) return null;
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return null;
    }
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return null;
    const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!hostname) return null;
    let best: Workspace | null = null;
    let bestLength = -1;
    for (const workspace of workspaces) {
        if (!workspace || typeof workspace !== "object") continue;
        for (const suffix of sanitizePinnedHosts(workspace.pinnedHosts)) {
            if (hostname !== suffix && !hostname.endsWith(`.${suffix}`)) continue;
            if (suffix.length > bestLength) {
                best = workspace;
                bestLength = suffix.length;
            }
        }
    }
    return best;
}

// Lightweight view over a (possibly raw) workspace list: first entry per
// valid id, capped like parseWorkspaces, keeping the caller's objects.
function collectWorkspaces(value: unknown): Workspace[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const workspaces: Workspace[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== "object") continue;
        const id = sanitizeWorkspaceId((entry as { id?: unknown }).id);
        if (!id || seen.has(id)) continue;
        seen.add(id);
        workspaces.push(entry as Workspace);
        if (workspaces.length >= MAX_WORKSPACES) break;
    }
    return workspaces;
}

function resolveActiveId(state: WorkspaceState, workspaces: readonly Workspace[]): string | null {
    const activeId = sanitizeWorkspaceId((state as { activeId?: unknown }).activeId);
    if (activeId && workspaces.some((workspace) => workspace.id === activeId)) return activeId;
    return workspaces[0]?.id ?? null;
}

function assignmentsRecord(state: WorkspaceState): Record<string, unknown> {
    const assignments = (state as { assignments?: unknown }).assignments;
    return assignments && typeof assignments === "object" && !Array.isArray(assignments)
        ? (assignments as Record<string, unknown>)
        : {};
}

function effectiveWorkspaceId(state: WorkspaceState, workspaces: readonly Workspace[], tabId: string): string | null {
    if (!workspaces.length) return null;
    const assigned = assignmentsRecord(state)[tabId];
    const assignedId = sanitizeWorkspaceId(assigned);
    if (assignedId && workspaces.some((workspace) => workspace.id === assignedId)) return assignedId;
    return workspaces[0].id;
}

export function assignTab(state: WorkspaceState, tabId: string, workspaceId: string | null): WorkspaceState {
    if (!state || typeof state !== "object" || !Array.isArray(state.workspaces)) return state;
    const cleanTabId = sanitizeTabId(tabId);
    if (!cleanTabId) return state;
    const workspaces = collectWorkspaces(state.workspaces);
    const current = assignmentsRecord(state);
    if (workspaceId === null) {
        if (!(cleanTabId in current)) return state;
        const assignments: Record<string, string> = {};
        for (const [key, value] of Object.entries(current)) {
            if (key !== cleanTabId && typeof value === "string") assignments[key] = value;
        }
        return { workspaces: state.workspaces, activeId: resolveActiveId(state, workspaces), assignments };
    }
    const cleanWorkspaceId = sanitizeWorkspaceId(workspaceId);
    if (!cleanWorkspaceId || !workspaces.some((workspace) => workspace.id === cleanWorkspaceId)) return state;
    if (current[cleanTabId] === cleanWorkspaceId) return state;
    if (!(cleanTabId in current) && Object.keys(current).length >= MAX_ASSIGNMENTS) return state;
    const assignments: Record<string, string> = {};
    for (const [key, value] of Object.entries(current)) {
        if (typeof value === "string") assignments[key] = value;
    }
    assignments[cleanTabId] = cleanWorkspaceId;
    return { workspaces: state.workspaces, activeId: resolveActiveId(state, workspaces), assignments };
}

export function workspaceOfTab(state: WorkspaceState, tabId: string): Workspace | null {
    if (!state || typeof state !== "object" || !Array.isArray(state.workspaces)) return null;
    const cleanTabId = sanitizeTabId(tabId);
    if (!cleanTabId) return null;
    const workspaces = collectWorkspaces(state.workspaces);
    const effectiveId = effectiveWorkspaceId(state, workspaces, cleanTabId);
    if (!effectiveId) return null;
    return workspaces.find((workspace) => workspace.id === effectiveId) ?? null;
}

export function tabsForWorkspace<T extends { id: string }>(
    tabs: readonly T[],
    state: WorkspaceState,
    workspaceId: string | null,
): T[] {
    if (!Array.isArray(tabs) || !state || typeof state !== "object" || !Array.isArray(state.workspaces)) return [];
    const workspaces = collectWorkspaces(state.workspaces);
    if (!workspaces.length) return [];
    let targetId: string | null;
    if (workspaceId === null) {
        targetId = resolveActiveId(state, workspaces);
    } else {
        const cleanId = sanitizeWorkspaceId(workspaceId);
        if (!cleanId || !workspaces.some((workspace) => workspace.id === cleanId)) return [];
        targetId = cleanId;
    }
    if (!targetId) return [];
    return tabs.filter((tab) => {
        if (!tab || typeof tab !== "object") return false;
        const cleanTabId = sanitizeTabId(tab.id);
        if (!cleanTabId) return false;
        return effectiveWorkspaceId(state, workspaces, cleanTabId) === targetId;
    });
}

function normalizeWorkspaceState(value: unknown): WorkspaceState {
    if (!value || typeof value !== "object" || Array.isArray(value)) return emptyWorkspaceState();
    const record = value as Record<string, unknown>;
    const workspaces = parseWorkspaces(record.workspaces);
    const ids = new Set(workspaces.map((workspace) => workspace.id));
    const activeId =
        typeof record.activeId === "string" && ids.has(record.activeId)
            ? record.activeId
            : (workspaces[0]?.id ?? null);
    const assignments: Record<string, string> = {};
    const rawAssignments = record.assignments;
    if (rawAssignments && typeof rawAssignments === "object" && !Array.isArray(rawAssignments)) {
        for (const [tabId, workspaceId] of Object.entries(rawAssignments as Record<string, unknown>)) {
            const cleanTabId = sanitizeTabId(tabId);
            if (!cleanTabId || cleanTabId in assignments) continue;
            if (typeof workspaceId !== "string" || !ids.has(workspaceId)) continue;
            assignments[cleanTabId] = workspaceId;
            if (Object.keys(assignments).length >= MAX_ASSIGNMENTS) break;
        }
    }
    return { workspaces, activeId, assignments };
}

// Storage-ready JSON string (version 1). The state is normalized first,
// so bogus fields repair exactly as parseWorkspaceState would repair them.
export function serializeWorkspaces(state: WorkspaceState): string {
    const normalized = normalizeWorkspaceState(state);
    return JSON.stringify({
        version: 1,
        workspaces: normalized.workspaces,
        activeId: normalized.activeId,
        assignments: normalized.assignments,
    });
}

// Accepts the serializeWorkspaces JSON string (double-encoded strings are
// unwrapped once more), a plain parsed object, or anything else (which
// yields the empty state). A present `version` other than 1 is rejected
// to the empty state, following readBrowserData; a missing version is
// accepted leniently. Active/assignment repairs are described above.
export function parseWorkspaceState(raw: unknown): WorkspaceState {
    let value: unknown = raw;
    for (let attempt = 0; attempt < 2 && typeof value === "string"; attempt += 1) {
        const text = value.trim();
        if (!text) return emptyWorkspaceState();
        try {
            value = JSON.parse(text);
        } catch {
            return emptyWorkspaceState();
        }
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return emptyWorkspaceState();
    const record = value as Record<string, unknown>;
    if ("version" in record && record.version !== 1) return emptyWorkspaceState();
    return normalizeWorkspaceState(value);
}
