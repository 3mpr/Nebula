// Lightweight DevTools model (in the spirit of Eruda/vConsole, but native
// to Superfission): pure, framework-free helpers for the in-workspace
// DevTools panel — console value serialization, DOM tree snapshots,
// element search/paths, inline-style parsing, and network-entry
// sanitizing/summarizing. No DOM, storage, or eval happens here; the
// workspace owns frame access, hook injection, and rendering.
//
// Honest scope: values are serialized for display (truncated, circular-safe),
// network rows come from fetch/XHR hooks plus Performance resource timing,
// and nothing here claims Chrome DevTools parity beyond the panel features
// the workspace actually wires up (console eval, element inspect/picker,
// network list).

export type DevConsoleLevel = "log" | "info" | "warn" | "error" | "debug" | "result" | "command" | "system";

export interface DevConsoleEntry {
    level: DevConsoleLevel;
    text: string;
    time: number;
}

export interface DevNetworkEntry {
    url: string;
    method: string;
    /** HTTP status, or null while pending/unknown (e.g. resource timing). */
    status: number | null;
    /** Resource category: script, image, fetch, xhr, document, other, … */
    type: string;
    durationMs: number | null;
    sizeBytes: number | null;
    /** Ms epoch when the request started (observed time for timing rows). */
    time: number;
}

export interface DevElementSnapshot {
    index: number;
    tag: string;
    id: string;
    classes: string[];
    depth: number;
    /** CSS-ish path segment chain from the snapshot root, e.g. "html > body > div#app.card". */
    path: string;
    /** Collapsed direct text content, truncated. */
    text: string;
    childCount: number;
    attributes: Array<{ name: string; value: string }>;
}

export const MAX_CONSOLE_ENTRIES = 500;
export const MAX_CONSOLE_TEXT_LENGTH = 4000;
export const MAX_NETWORK_ENTRIES = 500;
export const MAX_NETWORK_URL_LENGTH = 4096;
export const MAX_DOM_SNAPSHOTS = 400;
export const MAX_DOM_DEPTH = 24;
export const MAX_ATTRIBUTE_COUNT = 32;
export const MAX_ATTRIBUTE_VALUE_LENGTH = 200;
export const MAX_ELEMENT_TEXT_LENGTH = 120;
export const DEFAULT_SERIALIZE_DEPTH = 3;
export const DEFAULT_SERIALIZE_ITEMS = 20;
export const DEFAULT_SERIALIZE_LENGTH = 2000;

const CONSOLE_LEVELS = new Set<DevConsoleLevel>(["log", "info", "warn", "error", "debug", "result", "command", "system"]);

/** Strip control chars (except tab/newline), collapse nothing else, cap length. */
export function sanitizeDevText(value: unknown, maxLength = MAX_CONSOLE_TEXT_LENGTH): string {
    if (typeof value !== "string") return "";
    const cleaned = value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, "");
    const cap = Number.isFinite(maxLength) && maxLength > 0 ? Math.floor(maxLength) : MAX_CONSOLE_TEXT_LENGTH;
    return cleaned.length > cap ? `${cleaned.slice(0, cap)}…` : cleaned;
}

function errorText(value: Error): string {
    const stack = typeof value.stack === "string" && value.stack.trim() ? value.stack : "";
    const head = `${value.name || "Error"}: ${value.message}`;
    return stack && stack !== head ? `${head}\n${stack}` : head;
}

function serializeValue(value: unknown, depth: number, maxDepth: number, maxItems: number, seen: Set<object>): string {
    if (value === null) return "null";
    if (value === undefined) return "undefined";
    const kind = typeof value;
    if (kind === "string") return JSON.stringify(value);
    if (kind === "number" || kind === "boolean") return String(value);
    if (kind === "bigint") return `${String(value)}n`;
    if (kind === "symbol") return String(value);
    if (kind === "function") return `[Function ${(value as { name?: unknown }).name || "anonymous"}]`;
    if (value instanceof Error) return errorText(value);
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Date(Invalid)" : `Date(${value.toISOString()})`;
    if (value instanceof RegExp) return String(value);
    if (typeof value !== "object") return String(value);

    const obj = value as object;
    if (seen.has(obj)) return "[Circular]";
    if (depth >= maxDepth) return Array.isArray(value) ? "[…]" : "{…}";

    seen.add(obj);
    try {
        if (Array.isArray(value)) {
            if (!value.length) return "[]";
            const parts: string[] = [];
            const shown = Math.min(value.length, maxItems);
            for (let i = 0; i < shown; i += 1) {
                parts.push(serializeValue(value[i], depth + 1, maxDepth, maxItems, seen));
            }
            if (value.length > shown) parts.push(`…(${value.length - shown} more)`);
            return `[${parts.join(", ")}]`;
        }
        // Typed arrays / ArrayBuffer views render compactly.
        if (ArrayBuffer.isView(value)) {
            const view = value as unknown as ArrayLike<number>;
            const parts: string[] = [];
            const shown = Math.min(view.length ?? 0, maxItems);
            for (let i = 0; i < shown; i += 1) parts.push(String(view[i]));
            if ((view.length ?? 0) > shown) parts.push("…");
            return `${obj.constructor?.name || "TypedArray"}[${parts.join(", ")}]`;
        }
        const keys = Object.keys(value as Record<string, unknown>);
        if (!keys.length) return "{}";
        const parts: string[] = [];
        const shown = Math.min(keys.length, maxItems);
        for (let i = 0; i < shown; i += 1) {
            const key = keys[i];
            parts.push(`${JSON.stringify(key)}: ${serializeValue((value as Record<string, unknown>)[key], depth + 1, maxDepth, maxItems, seen)}`);
        }
        if (keys.length > shown) parts.push(`…(${keys.length - shown} more keys)`);
        return `{${parts.join(", ")}}`;
    } finally {
        seen.delete(obj);
    }
}

/**
 * Chrome-console-style display string for an evaluated/logged value.
 * Strings are quoted like the real console; circular and very deep graphs
 * truncate; total output is capped.
 */
export function serializeConsoleValue(
    value: unknown,
    options?: { maxDepth?: number; maxItems?: number; maxLength?: number },
): string {
    const maxDepth = options?.maxDepth !== undefined && Number.isFinite(options.maxDepth)
        ? Math.max(1, Math.min(8, Math.floor(options.maxDepth)))
        : DEFAULT_SERIALIZE_DEPTH;
    const maxItems = options?.maxItems !== undefined && Number.isFinite(options.maxItems)
        ? Math.max(1, Math.min(100, Math.floor(options.maxItems)))
        : DEFAULT_SERIALIZE_ITEMS;
    const maxLength = options?.maxLength !== undefined && Number.isFinite(options.maxLength) && options.maxLength > 0
        ? Math.floor(options.maxLength)
        : DEFAULT_SERIALIZE_LENGTH;
    const text = serializeValue(value, 0, maxDepth, maxItems, new Set());
    return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** Join console.log-style arguments the way browsers display them. */
export function formatConsoleArgs(args: readonly unknown[]): string {
    return args.map((arg) => (typeof arg === "string" ? arg : serializeConsoleValue(arg))).join(" ");
}

export function sanitizeConsoleEntry(raw: unknown): DevConsoleEntry | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const level = typeof record.level === "string" && CONSOLE_LEVELS.has(record.level as DevConsoleLevel)
        ? (record.level as DevConsoleLevel)
        : "log";
    const text = record.text === undefined && record.message !== undefined
        ? sanitizeDevText(typeof record.message === "string" ? record.message : serializeConsoleValue(record.message))
        : sanitizeDevText(record.text);
    if (!text) return null;
    const time = typeof record.time === "number" && Number.isFinite(record.time) && record.time >= 0
        ? Math.floor(record.time)
        : 0;
    return { level, text, time };
}

export function parseConsoleEntries(raw: unknown, limit = MAX_CONSOLE_ENTRIES): DevConsoleEntry[] {
    if (!Array.isArray(raw)) return [];
    const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : MAX_CONSOLE_ENTRIES;
    const entries: DevConsoleEntry[] = [];
    for (const entry of raw) {
        const clean = sanitizeConsoleEntry(entry);
        if (clean) entries.push(clean);
        if (entries.length >= cap) break;
    }
    return entries;
}

function sanitizeUrl(value: unknown): string | null {
    if (typeof value !== "string" || !value || value.length > MAX_NETWORK_URL_LENGTH) return null;
    if (/[\u0000-\u001f\u007f-\u009f]/.test(value)) return null;
    if (value.startsWith("/") && !value.startsWith("//")) return value;
    try {
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
        return url.href;
    } catch {
        return null;
    }
}

function finiteOrNull(value: unknown, min = 0): number | null {
    return typeof value === "number" && Number.isFinite(value) && value >= min ? value : null;
}

export function sanitizeNetworkEntry(raw: unknown): DevNetworkEntry | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const url = sanitizeUrl(record.url);
    if (!url) return null;
    const method = typeof record.method === "string" && /^[A-Za-z]{1,12}$/.test(record.method.trim())
        ? record.method.trim().toUpperCase()
        : "GET";
    const statusRaw = record.status;
    const status = typeof statusRaw === "number" && Number.isFinite(statusRaw) && statusRaw >= 0 && statusRaw <= 599
        ? Math.floor(statusRaw)
        : null;
    const type = typeof record.type === "string" && record.type.trim() && record.type.length <= 32
        ? record.type.trim().toLowerCase()
        : "other";
    return {
        url,
        method,
        status,
        type,
        durationMs: finiteOrNull(record.durationMs),
        sizeBytes: finiteOrNull(record.sizeBytes),
        time: finiteOrNull(record.time) ?? 0,
    };
}

export function parseNetworkEntries(raw: unknown, limit = MAX_NETWORK_ENTRIES): DevNetworkEntry[] {
    if (!Array.isArray(raw)) return [];
    const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : MAX_NETWORK_ENTRIES;
    const entries: DevNetworkEntry[] = [];
    for (const entry of raw) {
        const clean = sanitizeNetworkEntry(entry);
        if (clean) entries.push(clean);
        if (entries.length >= cap) break;
    }
    return entries;
}

export interface NetworkSummary {
    total: number;
    errors: number;
    pending: number;
    byType: Record<string, number>;
}

export function summarizeNetwork(entries: readonly DevNetworkEntry[]): NetworkSummary {
    const byType: Record<string, number> = {};
    let errors = 0;
    let pending = 0;
    for (const entry of entries) {
        byType[entry.type] = (byType[entry.type] ?? 0) + 1;
        if (entry.status === null) pending += 1;
        else if (entry.status >= 400) errors += 1;
    }
    return { total: entries.length, errors, pending, byType };
}

export function filterNetworkEntries(
    entries: readonly DevNetworkEntry[],
    query: string,
    type?: string | null,
): DevNetworkEntry[] {
    const needle = typeof query === "string" ? query.trim().toLocaleLowerCase() : "";
    const wantedType = typeof type === "string" && type.trim() ? type.trim().toLowerCase() : "";
    return entries.filter((entry) => {
        if (wantedType && entry.type !== wantedType) return false;
        if (!needle) return true;
        return entry.url.toLocaleLowerCase().includes(needle)
            || entry.method.toLocaleLowerCase().includes(needle)
            || String(entry.status ?? "").includes(needle);
    });
}

export function formatDevDuration(durationMs: number | null | undefined): string {
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || durationMs < 0) return "—";
    if (durationMs < 1000) return `${Math.round(durationMs)} ms`;
    return `${(durationMs / 1000).toFixed(1)} s`;
}

/** "div#app.card.big" style segment for one element. */
export function elementPathSegment(tag: unknown, id: unknown, classes: readonly string[]): string {
    const safeTag = typeof tag === "string" && /^[A-Za-z][A-Za-z0-9-]*$/.test(tag.trim())
        ? tag.trim().toLowerCase()
        : "element";
    const safeId = typeof id === "string" ? id.trim() : "";
    const idPart = safeId && !/\s/.test(safeId) ? `#${safeId}` : "";
    const classPart = classes
        .filter((name) => typeof name === "string" && name.trim() && !/\s/.test(name))
        .map((name) => `.${name.trim()}`)
        .join("");
    return `${safeTag}${idPart}${classPart}`;
}

interface DomNodeLike {
    tagName?: unknown;
    nodeType?: unknown;
    id?: unknown;
    className?: unknown;
    textContent?: unknown;
    attributes?: unknown;
    children?: unknown;
    childNodes?: unknown;
    getAttribute?: unknown;
}

function nodeChildren(node: DomNodeLike): DomNodeLike[] {
    const source = node.children ?? node.childNodes;
    if (!source || typeof source !== "object") return [];
    const list = source as { length?: unknown };
    const length = typeof list.length === "number" && Number.isFinite(list.length)
        ? Math.max(0, Math.min(Math.floor(list.length), 10000))
        : 0;
    const out: DomNodeLike[] = [];
    for (let i = 0; i < length; i += 1) {
        const child = (source as Record<number, unknown>)[i];
        if (child && typeof child === "object") out.push(child as DomNodeLike);
    }
    return out;
}

function nodeClasses(node: DomNodeLike): string[] {
    const raw = node.className;
    let text = "";
    if (typeof raw === "string") text = raw;
    else if (raw && typeof raw === "object" && typeof (raw as { baseVal?: unknown }).baseVal === "string") {
        text = (raw as { baseVal: string }).baseVal;
    }
    return text.split(/\s+/).map((name) => name.trim()).filter(Boolean).slice(0, 16);
}

function nodeAttributes(node: DomNodeLike): Array<{ name: string; value: string }> {
    const out: Array<{ name: string; value: string }> = [];
    const attrs = node.attributes as { length?: unknown; item?: unknown } | null | undefined;
    if (attrs && typeof attrs === "object" && typeof attrs.item === "function") {
        const length = typeof attrs.length === "number" && Number.isFinite(attrs.length)
            ? Math.max(0, Math.min(Math.floor(attrs.length), MAX_ATTRIBUTE_COUNT))
            : 0;
        const item = attrs.item as (index: number) => { name?: unknown; value?: unknown } | null;
        for (let i = 0; i < length; i += 1) {
            try {
                const attr = item.call(attrs, i);
                if (!attr || typeof attr.name !== "string") continue;
                out.push({ name: attr.name.slice(0, 64), value: sanitizeDevText(String(attr.value ?? ""), MAX_ATTRIBUTE_VALUE_LENGTH) });
            } catch { /* cross-realm oddities: skip this attribute */ }
        }
    }
    return out;
}

function directText(node: DomNodeLike): string {
    // Own text = text-node children only (childNodes, not element children),
    // so "Hello <span>World</span>" reports "Hello" for the div.
    const rawNodes = node.childNodes;
    if (rawNodes && typeof rawNodes === "object") {
        const list = rawNodes as { length?: unknown };
        const length = typeof list.length === "number" && Number.isFinite(list.length)
            ? Math.max(0, Math.min(Math.floor(list.length), 10000))
            : 0;
        const parts: string[] = [];
        for (let i = 0; i < length; i += 1) {
            const child = (rawNodes as Record<number, unknown>)[i] as DomNodeLike | undefined;
            if (child && child.nodeType === 3 && typeof child.textContent === "string") parts.push(child.textContent);
        }
        if (parts.length) {
            return sanitizeDevText(parts.join(" ").replace(/\s+/g, " ").trim(), MAX_ELEMENT_TEXT_LENGTH);
        }
        return "";
    }
    const text = typeof node.textContent === "string" ? node.textContent : "";
    return sanitizeDevText(text.replace(/\s+/g, " ").trim(), MAX_ELEMENT_TEXT_LENGTH);
}

/**
 * Flatten a DOM subtree (real nodes or structural fakes) into display
 * snapshots in document order. Text nodes are folded into their parent's
 * text; only element nodes produce rows.
 */
export function flattenDomTree(
    root: unknown,
    options?: { maxNodes?: number; maxDepth?: number },
): DevElementSnapshot[] {
    if (!root || typeof root !== "object") return [];
    const maxNodes = options?.maxNodes !== undefined && Number.isFinite(options.maxNodes) && options.maxNodes > 0
        ? Math.min(Math.floor(options.maxNodes), MAX_DOM_SNAPSHOTS)
        : MAX_DOM_SNAPSHOTS;
    const maxDepth = options?.maxDepth !== undefined && Number.isFinite(options.maxDepth) && options.maxDepth >= 0
        ? Math.min(Math.floor(options.maxDepth), MAX_DOM_DEPTH)
        : MAX_DOM_DEPTH;
    const snapshots: DevElementSnapshot[] = [];

    const visit = (node: DomNodeLike, depth: number, parentPath: string): void => {
        if (snapshots.length >= maxNodes) return;
        const tag = typeof node.tagName === "string" && node.tagName.trim() ? node.tagName.trim().toLowerCase() : "";
        const isElement = node.nodeType === 1 || (tag !== "" && node.nodeType === undefined);
        if (!isElement || !tag) return;
        const id = typeof node.id === "string" ? node.id : "";
        const classes = nodeClasses(node);
        const segment = elementPathSegment(tag, id, classes);
        const path = parentPath ? `${parentPath} > ${segment}` : segment;
        const children = nodeChildren(node);
        const elementChildren = children.filter((child) =>
            child.nodeType === 1 || (typeof child.tagName === "string" && child.tagName.trim() !== ""));
        snapshots.push({
            index: snapshots.length,
            tag,
            id,
            classes,
            depth,
            path,
            text: directText(node),
            childCount: elementChildren.length,
            attributes: nodeAttributes(node),
        });
        if (depth >= maxDepth) return;
        for (const child of elementChildren) {
            visit(child, depth + 1, path);
            if (snapshots.length >= maxNodes) return;
        }
    };

    visit(root as DomNodeLike, 0, "");
    return snapshots;
}

export function searchElementSnapshots(
    snapshots: readonly DevElementSnapshot[],
    query: string,
): DevElementSnapshot[] {
    const needle = typeof query === "string" ? query.trim().toLocaleLowerCase() : "";
    if (!needle) return [...snapshots];
    return snapshots.filter((node) => {
        const haystacks = [
            node.tag,
            node.id,
            node.classes.join(" "),
            node.path,
            node.text,
            ...node.attributes.map((attr) => `${attr.name}=${attr.value}`),
        ];
        return haystacks.some((text) => text.toLocaleLowerCase().includes(needle));
    });
}

/** Parse an inline style string ("color: red; margin: 0") into entries. */
export function parseStyleText(cssText: unknown): Array<{ name: string; value: string }> {
    if (typeof cssText !== "string") return [];
    const out: Array<{ name: string; value: string }> = [];
    for (const declaration of cssText.split(";")) {
        const colon = declaration.indexOf(":");
        if (colon <= 0) continue;
        const name = declaration.slice(0, colon).trim().toLowerCase();
        const value = declaration.slice(colon + 1).trim();
        if (!name || !value || name.length > 64 || value.length > 300) continue;
        if (!/^-{0,2}[a-z][a-z0-9-]*$/.test(name)) continue;
        out.push({ name, value: sanitizeDevText(value, 300) });
        if (out.length >= 100) break;
    }
    return out;
}
