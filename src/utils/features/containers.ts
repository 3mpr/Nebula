// Firefox Multi-Account Containers-inspired colored containers with
// per-site assignment rules. Pure and deterministic: all parsing from
// `unknown` input is sanitized and bounded, and parsing never invents
// a default container (see `ensureDefaultContainer`).

export type ContainerColor =
    | "blue"
    | "turquoise"
    | "green"
    | "yellow"
    | "orange"
    | "red"
    | "pink"
    | "purple"
    | "grey";

export interface BrowserContainer {
    id: string;
    name: string;
    color: ContainerColor;
    icon?: string;
}

export interface ContainerRule {
    hostSuffix: string;
    containerId: string;
    createdAt: number;
}

export interface ContainerState {
    containers: BrowserContainer[];
    rules: ContainerRule[];
}

// Minimal tab shape understood by the tab helpers. Extra fields on a
// concrete tab type are preserved by the copy-returning helpers.
export interface ContainerTab {
    id: string;
    url: string;
    containerId?: string;
}

export const DEFAULT_CONTAINER_ID = "default";
export const MAX_CONTAINERS = 16;
export const MAX_CONTAINER_RULES = 100;
export const MAX_CONTAINER_ID_LENGTH = 32;
export const MAX_CONTAINER_NAME_LENGTH = 32;
export const MAX_CONTAINER_ICON_LENGTH = 24;
export const MAX_HOST_SUFFIX_LENGTH = 253;

export const CONTAINER_COLORS: readonly ContainerColor[] = [
    "blue",
    "turquoise",
    "green",
    "yellow",
    "orange",
    "red",
    "pink",
    "purple",
    "grey",
];

export const DEFAULT_CONTAINER: BrowserContainer = {
    id: DEFAULT_CONTAINER_ID,
    name: "Default",
    color: "grey",
};

const CONTAINER_COLOR_SET = new Set<string>(CONTAINER_COLORS);
const MAX_SERIALIZED_STATE_LENGTH = 1_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === "object";
}

// Container ids and icons are short slug keys: lowercase alphanumerics
// and hyphens only, with any other run of characters collapsed to "-".
function slugify(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .trim()
        .toLocaleLowerCase()
        .replace(/[^a-z0-9-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, maxLength)
        .replace(/-+$/g, "");
    return cleaned || undefined;
}

export function sanitizeContainerId(value: unknown): string | undefined {
    return slugify(value, MAX_CONTAINER_ID_LENGTH);
}

export function sanitizeContainerIcon(value: unknown): string | undefined {
    return slugify(value, MAX_CONTAINER_ICON_LENGTH);
}

export function sanitizeContainerName(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_CONTAINER_NAME_LENGTH)
        .trimEnd();
    return cleaned || undefined;
}

// A host suffix is a bare DNS suffix ("example.com"), never a glob or a
// URL. A leading "*." or "." typed by a user is stripped; every label
// must be a valid 1-63 char DNS label and the total length is capped.
export function sanitizeHostSuffix(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    let candidate = value.trim().toLocaleLowerCase();
    if (candidate.startsWith("*.")) candidate = candidate.slice(2);
    candidate = candidate.replace(/^\.+/g, "").replace(/\.+$/g, "");
    if (!candidate || candidate.length > MAX_HOST_SUFFIX_LENGTH) return undefined;
    for (const label of candidate.split(".")) {
        if (label.length < 1 || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return undefined;
    }
    return candidate;
}

function sanitizeColor(value: unknown): ContainerColor {
    if (typeof value === "string") {
        const cleaned = value.trim().toLocaleLowerCase();
        if (CONTAINER_COLOR_SET.has(cleaned)) return cleaned as ContainerColor;
    }
    return "grey";
}

function sanitizeCreatedAt(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

// Sanitize containers from unknown input: first valid entry per id wins,
// invalid colors fall back to "grey", invalid icons are omitted, and the
// result is capped at MAX_CONTAINERS. This only sanitizes; it does not
// add a default container (use `ensureDefaultContainer` for that).
export function parseContainers(raw: unknown): BrowserContainer[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const containers: BrowserContainer[] = [];
    for (const entry of raw) {
        if (!isRecord(entry)) continue;
        const id = sanitizeContainerId(entry.id);
        const name = sanitizeContainerName(entry.name);
        if (!id || !name || seen.has(id)) continue;
        const icon = sanitizeContainerIcon(entry.icon);
        seen.add(id);
        containers.push({ id, name, color: sanitizeColor(entry.color), ...(icon ? { icon } : {}) });
        if (containers.length >= MAX_CONTAINERS) break;
    }
    return containers;
}

// Return the sanitized containers with the default container present.
// When it must be added it is prepended (the default container is first,
// as in Firefox) and the MAX_CONTAINERS cap is preserved.
export function ensureDefaultContainer(containers: unknown): BrowserContainer[] {
    const parsed = parseContainers(containers);
    if (parsed.some((container) => container.id === DEFAULT_CONTAINER_ID)) return parsed;
    return [{ ...DEFAULT_CONTAINER }, ...parsed].slice(0, MAX_CONTAINERS);
}

function parseRulesWithIds(raw: unknown, validIds: ReadonlySet<string>): ContainerRule[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const rules: ContainerRule[] = [];
    for (const entry of raw) {
        if (!isRecord(entry)) continue;
        const hostSuffix = sanitizeHostSuffix(entry.hostSuffix);
        const containerId = sanitizeContainerId(entry.containerId);
        // Rules pointing at an unknown container are dropped, as are
        // later duplicates of an already-kept host suffix (first wins).
        if (!hostSuffix || !containerId || !validIds.has(containerId) || seen.has(hostSuffix)) continue;
        seen.add(hostSuffix);
        rules.push({ hostSuffix, containerId, createdAt: sanitizeCreatedAt(entry.createdAt) });
        if (rules.length >= MAX_CONTAINER_RULES) break;
    }
    return rules;
}

export function parseContainerRules(raw: unknown, containers: BrowserContainer[]): ContainerRule[] {
    const parsed = parseContainers(containers);
    return parseRulesWithIds(raw, new Set(parsed.map((container) => container.id)));
}

function httpHostname(value: unknown): string | null {
    if (typeof value !== "string" || value.length > 4096) return null;
    try {
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
        return url.hostname.toLocaleLowerCase().replace(/\.+$/g, "") || null;
    } catch {
        return null;
    }
}

// Resolve the container for a URL by site rule. Only credential-free
// http/https URLs match; the hostname must equal the rule suffix or end
// with "." + suffix (so lookalikes such as "notexample.com" or
// "example.com.evil.com" never match "example.com"), and the longest
// matching suffix wins. Returns null when no rule matches.
export function containerForUrl(
    url: string,
    containers: BrowserContainer[],
    rules: ContainerRule[],
): BrowserContainer | null {
    const hostname = httpHostname(url);
    if (!hostname) return null;
    const parsedContainers = parseContainers(containers);
    const byId = new Map<string, BrowserContainer>(parsedContainers.map((container) => [container.id, container]));
    const parsedRules = parseRulesWithIds(rules, new Set(byId.keys()));
    let bestRule: ContainerRule | null = null;
    for (const rule of parsedRules) {
        if (hostname === rule.hostSuffix || hostname.endsWith(`.${rule.hostSuffix}`)) {
            if (!bestRule || rule.hostSuffix.length > bestRule.hostSuffix.length) bestRule = rule;
        }
    }
    return bestRule ? byId.get(bestRule.containerId) ?? null : null;
}

// Resolve the container a tab belongs to. A tab's own manually assigned
// `containerId` (when it names a known container) always wins over site
// rules; a dangling manual id is ignored and resolution falls through to
// the rules, then to the default container when one is present. Unlike
// `containerForUrl`, an unmatched tab therefore resolves to the default
// container instead of null. A bare URL string may be passed instead of
// a tab, in which case it behaves exactly like `containerForUrl`.
export function containerOfTabUrl(
    tab: ContainerTab | string,
    containers: BrowserContainer[],
    rules?: ContainerRule[],
): BrowserContainer | null {
    if (typeof tab === "string") return containerForUrl(tab, containers, rules ?? []);
    if (!isRecord(tab)) return null;
    const parsedContainers = parseContainers(containers);
    const manualId = sanitizeContainerId(tab.containerId);
    if (manualId) {
        const manual = parsedContainers.find((container) => container.id === manualId);
        if (manual) return manual;
    }
    const resolved = containerForUrl(typeof tab.url === "string" ? tab.url : "", parsedContainers, rules ?? []);
    if (resolved) return resolved;
    return parsedContainers.find((container) => container.id === DEFAULT_CONTAINER_ID) ?? null;
}

// Return a copy of the tab with a manual container assignment. Passing
// null/undefined/an empty slug clears the assignment. When `containers`
// is given, an unknown container id is a no-op (the previous assignment
// is kept); without it the sanitized id is applied unchecked.
export function setTabContainer<T extends ContainerTab>(
    tab: T,
    containerId: string | null | undefined,
    containers?: BrowserContainer[],
): T {
    if (!isRecord(tab)) return tab;
    const copy: T = { ...tab };
    const cleaned = sanitizeContainerId(containerId);
    if (!cleaned) {
        delete copy.containerId;
        return copy;
    }
    if (containers !== undefined && !parseContainers(containers).some((container) => container.id === cleaned)) {
        return copy;
    }
    copy.containerId = cleaned;
    return copy;
}

// Return a copy of the tab with `containerId` resolved: a valid manual
// assignment wins over site rules, then the longest matching rule, then
// the default container when present. When nothing resolves (no manual
// container, no rule, and no default container) the copy has no
// `containerId`, including stale ids that name unknown containers.
export function assignContainerForUrl<T extends ContainerTab>(
    tab: T,
    containers: BrowserContainer[],
    rules: ContainerRule[],
): T {
    if (!isRecord(tab)) return tab;
    const resolved = containerOfTabUrl(tab, containers, rules);
    const copy: T = { ...tab };
    if (resolved) copy.containerId = resolved.id;
    else delete copy.containerId;
    return copy;
}

export function serializeContainerState(state: ContainerState): string {
    const record: Record<string, unknown> = isRecord(state) ? state : {};
    const containers = parseContainers(record.containers);
    const rules = parseRulesWithIds(record.rules, new Set(containers.map((container) => container.id)));
    return JSON.stringify({ version: 1, containers, rules });
}

// Parse a serialized container state (JSON string or already-decoded
// value), sanitizing containers and rules and dropping rules that point
// at unknown containers. Malformed or unknown-version input yields an
// empty state. Parsing does not add a default container.
export function parseContainerState(raw: unknown): ContainerState {
    let value: unknown = raw;
    if (typeof raw === "string") {
        if (raw.length > MAX_SERIALIZED_STATE_LENGTH) return { containers: [], rules: [] };
        try {
            value = JSON.parse(raw);
        } catch {
            return { containers: [], rules: [] };
        }
    }
    if (!isRecord(value)) return { containers: [], rules: [] };
    if ("version" in value && value.version !== 1) return { containers: [], rules: [] };
    const containers = parseContainers(value.containers);
    return { containers, rules: parseRulesWithIds(value.rules, new Set(containers.map((container) => container.id))) };
}
