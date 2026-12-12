// Virtual Chrome DevTools Protocol (CDP) router + domains.
//
// A chrome.debugger shim and the host sit on top of this router: the host
// registers one CdpTargetAdapter per target frame (which knows how to
// evaluate in the main/isolated worlds, walk the DOM, navigate, and report
// layout/network/console state), extensions attach sessions, and all CDP
// commands/events flow through CdpRouter.sendCommand / publish*.
//
// Decisions (documented here so shim/host authors can rely on them):
// - onEvent() on an unknown session returns a no-op unsubscribe instead of
//   throwing, so listener registration racing a detach cannot crash a shim.
// - Runtime.evaluate never throws for page exceptions: failures come back
//   as {result: error RemoteObject, exceptionDetails} like real CDP.
//   contextId 2 (or executionContextId 2) selects the isolated world; any
//   other value is treated as the main world (1). Local-realm and
//   cross-realm (jsdom/iframe) values are both handled structurally.
// - Runtime.getProperties, Network.setCacheDisabled and
//   Network.getResponseBody throw CdpError(-32000, "... is not supported
//   by the virtual CDP server") rather than returning empty stubs.
// - DOM snapshots omit `children` at depth 0 (CDP-style) and include it
//   (possibly empty) when expanding. DOM.requestChildNodes returns
//   {nodes: [...]} — the child snapshots of the requested node, expanded
//   with the same depth semantics as DOM.getDocument (default depth 1).
//   DOM commands other than querySelector(All) throw CdpError(-32000) for
//   an unknown nodeId; querySelector(All) return 0/[] for an unknown base
//   node or no match, and throw -32000 for missing params/invalid selector.
// - Network.enable immediately publishes already-seen entries; Runtime/Log
//   enables do not replay — callers drive publishConsole(). publish*
//   diffs by a per-session seen count (a shrunk adapter list resets the
//   diff), and throwing event listeners are swallowed per listener.

import {
    type DevConsoleEntry,
    type DevNetworkEntry,
    serializeConsoleValue
} from "../features/devtools";

/** Default cap on simultaneous sessions when no maxSessions option is given. */
export const MAX_CDP_SESSIONS = 100;

/** Total DOM nodes one snapshot may contain before it is truncated. */
const MAX_SNAPSHOT_NODES = 2000;

const VOID_ELEMENTS = new Set([
    "area",
    "base",
    "br",
    "col",
    "embed",
    "hr",
    "img",
    "input",
    "link",
    "meta",
    "source",
    "track",
    "wbr"
]);

export interface CdpTargetAdapter {
    targetId: string;
    url(): string;
    title(): string;
    /** Synchronous main-world evaluation; throwing becomes Runtime exceptionDetails. */
    evaluateMain(expression: string): unknown;
    /** Isolated-world evaluation; the returned promise is always awaited. */
    evaluateIsolated(expression: string): Promise<unknown>;
    /** Structural DOM root element (real jsdom/browser node or plain fake). */
    documentRoot(): unknown | null;
    nodeIdFor(node: unknown): number;
    nodeForId(id: number): unknown | null;
    navigate(url: string): void;
    reload(): void;
    layoutMetrics(): {
        contentWidth: number;
        contentHeight: number;
        viewportWidth: number;
        viewportHeight: number;
    };
    networkEntries(): DevNetworkEntry[];
    consoleEntries(): DevConsoleEntry[];
}

export class CdpError extends Error {
    code: number;

    constructor(code: number, message: string) {
        super(message);
        this.name = "CdpError";
        this.code = code;
        Object.setPrototypeOf(this, CdpError.prototype);
    }
}

export type CdpEventListener = (method: string, params: Record<string, unknown>) => void;

/** Structural DOM node — real nodes and plain fakes both satisfy this. */
interface DomLike {
    nodeType?: unknown;
    tagName?: unknown;
    nodeName?: unknown;
    localName?: unknown;
    nodeValue?: unknown;
    textContent?: unknown;
    attributes?: unknown;
    childNodes?: unknown;
    children?: unknown;
    getAttribute?: (name: string) => unknown;
    setAttribute?: (name: string, value: string) => void;
    removeAttribute?: (name: string) => void;
    querySelector?: (selector: string) => unknown;
    querySelectorAll?: (selector: string) => unknown;
    outerHTML?: unknown;
}

interface SessionState {
    sessionId: string;
    extId: string;
    adapter: CdpTargetAdapter;
    listeners: Set<CdpEventListener>;
    runtimeEnabled: boolean;
    domEnabled: boolean;
    pageEnabled: boolean;
    networkEnabled: boolean;
    logEnabled: boolean;
    inspectorEnabled: boolean;
    seenNetworkCount: number;
    networkSeq: number;
    networkIdByKey: Map<string, string>;
    seenConsoleCount: number;
    publishingNetwork: boolean;
    publishingConsole: boolean;
}

const ADAPTER_METHODS = [
    "url",
    "title",
    "evaluateMain",
    "evaluateIsolated",
    "documentRoot",
    "nodeIdFor",
    "nodeForId",
    "navigate",
    "reload",
    "layoutMetrics",
    "networkEntries",
    "consoleEntries"
] as const;

function assertValidAdapter(adapter: CdpTargetAdapter): void {
    if (!adapter || typeof adapter !== "object" || Array.isArray(adapter)) {
        throw new CdpError(-32000, "CdpRouter.attach: adapter is required");
    }
    const record = adapter as unknown as Record<string, unknown>;
    if (typeof record.targetId !== "string") {
        throw new CdpError(-32000, "CdpRouter.attach: adapter.targetId must be a string");
    }
    for (const method of ADAPTER_METHODS) {
        if (typeof record[method] !== "function") {
            throw new CdpError(-32000, `CdpRouter.attach: adapter.${method} must be a function`);
        }
    }
}

function asDomLike(node: unknown): DomLike | null {
    return node !== null && typeof node === "object" ? (node as DomLike) : null;
}

function firstString(values: readonly unknown[]): string | null {
    for (const value of values) {
        if (typeof value === "string" && value !== "") return value;
    }
    return null;
}

function isErrorLike(value: unknown): boolean {
    if (value instanceof Error) return true;
    if (value === null || typeof value !== "object") return false;
    if (Object.prototype.toString.call(value) === "[object Error]") return true;
    const record = value as Record<string, unknown>;
    return typeof record.message === "string" && typeof record.name === "string";
}

function isDateLike(value: unknown): boolean {
    return (
        value !== null &&
        typeof value === "object" &&
        Object.prototype.toString.call(value) === "[object Date]"
    );
}

/** Display text for errors/dates, including cross-realm ones serializeConsoleValue cannot instanceof-check. */
function describeSpecialValue(value: unknown): string {
    if (isErrorLike(value)) {
        if (value instanceof Error) return serializeConsoleValue(value);
        const record = value as Record<string, unknown>;
        const head = `${typeof record.name === "string" && record.name ? record.name : "Error"}: ${String(record.message ?? "")}`;
        const stack =
            typeof record.stack === "string" && record.stack.trim() && record.stack !== head
                ? record.stack
                : "";
        return stack ? `${head}\n${stack}` : head;
    }
    if (isDateLike(value)) {
        const time = (value as { getTime?: unknown }).getTime;
        if (typeof time === "function") {
            try {
                const millis = (time as () => number).call(value);
                return Number.isNaN(millis)
                    ? "Date(Invalid)"
                    : `Date(${new Date(millis).toISOString()})`;
            } catch {
                return "Date(Invalid)";
            }
        }
        return serializeConsoleValue(value);
    }
    return serializeConsoleValue(value);
}

function errorMessage(error: unknown): string {
    if (typeof error === "string") return error;
    if (error !== null && typeof error === "object") {
        const message = (error as Record<string, unknown>).message;
        if (typeof message === "string") return message;
    }
    return describeSpecialValue(error);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
    return (
        value !== null &&
        (typeof value === "object" || typeof value === "function") &&
        typeof (value as { then?: unknown }).then === "function"
    );
}

function errorSubtype(value: unknown): string | undefined {
    if (isErrorLike(value)) return "error";
    if (isDateLike(value)) return "date";
    if (Array.isArray(value)) return "array";
    return undefined;
}

/**
 * Build a CDP RemoteObject for an evaluated value. With returnByValue,
 * primitives pass through and objects/arrays are JSON-cloned when possible
 * (errors/dates keep their subtype; unclonable values fall back to a
 * serialized description). Otherwise the description is the console
 * serialization and null/array/error/date subtypes are reported.
 */
function describeValue(value: unknown, returnByValue: boolean): Record<string, unknown> {
    if (returnByValue) {
        if (value === null) return { type: "object", subtype: "null", value: null };
        const kind = typeof value;
        if (kind === "string" || kind === "number" || kind === "boolean") {
            return { type: kind, value };
        }
        if (value === undefined) return { type: "undefined" };
        if (kind === "bigint") return { type: "bigint", value: String(value) };
        if (kind === "symbol" || kind === "function") {
            return { type: kind, description: serializeConsoleValue(value) };
        }
        const subtype = errorSubtype(value);
        if (isErrorLike(value)) {
            return { type: "object", subtype: "error", description: describeSpecialValue(value) };
        }
        try {
            const json = JSON.stringify(value);
            if (typeof json === "string") {
                const cloned: unknown = JSON.parse(json);
                const result: Record<string, unknown> = { type: "object", value: cloned };
                if (subtype !== undefined) result.subtype = subtype;
                return result;
            }
        } catch {
            // Circular / BigInt-bearing graphs: fall through to the description form.
        }
        const fallback: Record<string, unknown> = {
            type: "object",
            description: describeSpecialValue(value)
        };
        if (subtype !== undefined) fallback.subtype = subtype;
        return fallback;
    }
    if (value === null) return { type: "object", subtype: "null", description: "null" };
    if (typeof value !== "object") {
        return { type: typeof value, description: serializeConsoleValue(value) };
    }
    const described: Record<string, unknown> = {
        type: "object",
        description: describeSpecialValue(value)
    };
    const subtype = errorSubtype(value);
    if (subtype !== undefined) described.subtype = subtype;
    return described;
}

function exceptionResult(error: unknown): Record<string, unknown> {
    const description = describeSpecialValue(error);
    return {
        result: { type: "object", subtype: "error", description },
        exceptionDetails: {
            text: errorMessage(error),
            exception: { description }
        }
    };
}

/** Node list from childNodes (preferred, keeps text nodes) or children. */
function childNodesOf(node: DomLike): unknown[] {
    const source = node.childNodes ?? node.children;
    return arrayLikeToNodes(source, 10000);
}

function arrayLikeToNodes(source: unknown, cap: number): unknown[] {
    const out: unknown[] = [];
    if (Array.isArray(source)) {
        for (const item of source) {
            if (out.length >= cap) break;
            if (item !== null && typeof item === "object") out.push(item);
        }
        return out;
    }
    if (source === null || typeof source !== "object") return out;
    const record = source as Record<string, unknown>;
    const length = record.length;
    if (typeof length === "number" && Number.isFinite(length) && length >= 0) {
        const count = Math.min(Math.floor(length), cap);
        for (let i = 0; i < count; i += 1) {
            const item = record[i];
            if (item !== null && typeof item === "object") out.push(item);
        }
        return out;
    }
    const iterable = (source as { [Symbol.iterator]?: unknown })[Symbol.iterator];
    if (typeof iterable === "function") {
        try {
            for (const item of source as Iterable<unknown>) {
                if (out.length >= cap) break;
                if (item !== null && typeof item === "object") out.push(item);
            }
        } catch {
            return out;
        }
    }
    return out;
}

/** Flattened [name, value, name, value, ...] attribute pairs from any supported shape. */
function attributePairs(node: DomLike): string[] {
    const out: string[] = [];
    const attrs = node.attributes;
    if (Array.isArray(attrs)) {
        for (const item of attrs) {
            if (Array.isArray(item) && item.length >= 2) {
                out.push(String(item[0] ?? ""), String(item[1] ?? ""));
            } else if (item !== null && typeof item === "object") {
                const attr = item as Record<string, unknown>;
                if (typeof attr.name === "string") {
                    out.push(attr.name, String(attr.value ?? ""));
                }
            }
            if (out.length >= 2000) break;
        }
        return out;
    }
    if (attrs === null || typeof attrs !== "object") return out;
    const record = attrs as Record<string, unknown>;
    const pushAttr = (attr: unknown): void => {
        if (attr !== null && typeof attr === "object") {
            const entry = attr as Record<string, unknown>;
            if (typeof entry.name === "string") out.push(entry.name, String(entry.value ?? ""));
        }
    };
    if (typeof record.item === "function" && typeof record.length === "number") {
        const itemFn = record.item as (index: number) => unknown;
        const count = Math.min(Math.max(0, Math.floor(record.length)), 10000);
        for (let i = 0; i < count; i += 1) {
            try {
                pushAttr(itemFn.call(attrs, i));
            } catch {
                // Skip attributes the host cannot read.
            }
        }
        return out;
    }
    if (typeof record.length === "number" && Number.isFinite(record.length)) {
        const count = Math.min(Math.max(0, Math.floor(record.length)), 10000);
        for (let i = 0; i < count; i += 1) pushAttr(record[i]);
        if (out.length) return out;
    }
    for (const [name, value] of Object.entries(record)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
            out.push(name, String(value));
        }
    }
    return out;
}

function textNodeValue(node: DomLike, nodeType: number | undefined): string | null {
    if (nodeType === 3) {
        if (typeof node.textContent === "string") return node.textContent;
        if (typeof node.nodeValue === "string") return node.nodeValue;
        return "";
    }
    if (
        nodeType === undefined &&
        typeof node.tagName !== "string" &&
        typeof node.localName !== "string" &&
        (node.nodeName === "#text" || node.nodeName === undefined)
    ) {
        if (typeof node.nodeValue === "string") return node.nodeValue;
        if (typeof node.textContent === "string") return node.textContent;
    }
    return null;
}

function escapeText(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttribute(text: string): string {
    return escapeText(text).replace(/"/g, "&quot;");
}

/** Minimal outerHTML serializer for nodes without a native outerHTML. */
function serializeNodeFallback(node: unknown, seen: Set<object>): string {
    const dom = asDomLike(node);
    if (!dom || seen.has(dom)) return "";
    seen.add(dom);
    try {
        const nodeType = typeof dom.nodeType === "number" ? dom.nodeType : undefined;
        const text = textNodeValue(dom, nodeType);
        if (text !== null) return escapeText(text);
        const children = childNodesOf(dom)
            .map((child) => serializeNodeFallback(child, seen))
            .join("");
        if (nodeType === 9) return children;
        const tag = firstString([dom.localName, dom.tagName, dom.nodeName])?.toLowerCase() ?? "";
        if (!tag || tag.startsWith("#"))
            return children || escapeText(String(dom.textContent ?? ""));
        const pairs = attributePairs(dom);
        let attrs = "";
        for (let i = 0; i + 1 < pairs.length; i += 2) {
            attrs += ` ${pairs[i]}="${escapeAttribute(pairs[i + 1])}"`;
        }
        if (VOID_ELEMENTS.has(tag)) return `<${tag}${attrs}>`;
        return `<${tag}${attrs}>${children}</${tag}>`;
    } finally {
        seen.delete(dom);
    }
}

function parseDepth(value: unknown, fallback: number): number {
    if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
    if (value === -1) return Number.POSITIVE_INFINITY;
    if (value < 0) return fallback;
    return Math.floor(value);
}

function mapConsoleLevel(level: string): string {
    return level === "warn" ? "warning" : level;
}

export class CdpRouter {
    private readonly sessions = new Map<string, SessionState>();
    private readonly maxSessions: number;
    private readonly now: () => number;
    private nextSessionSeq = 1;

    constructor(opts?: { maxSessions?: number; now?: () => number }) {
        this.maxSessions =
            opts?.maxSessions !== undefined && Number.isFinite(opts.maxSessions)
                ? Math.max(0, Math.floor(opts.maxSessions))
                : MAX_CDP_SESSIONS;
        this.now = typeof opts?.now === "function" ? opts.now : () => Date.now();
    }

    attach(extId: string, adapter: CdpTargetAdapter): { sessionId: string } {
        if (typeof extId !== "string" || extId.trim() === "") {
            throw new CdpError(-32000, "CdpRouter.attach: extId must be a non-empty string");
        }
        assertValidAdapter(adapter);
        if (this.sessions.size >= this.maxSessions) {
            throw new CdpError(
                -32000,
                `Maximum number of CDP sessions (${this.maxSessions}) reached`
            );
        }
        const sessionId = `sf-cdp-${this.nextSessionSeq}`;
        this.nextSessionSeq += 1;
        this.sessions.set(sessionId, {
            sessionId,
            extId,
            adapter,
            listeners: new Set(),
            runtimeEnabled: false,
            domEnabled: false,
            pageEnabled: false,
            networkEnabled: false,
            logEnabled: false,
            inspectorEnabled: false,
            seenNetworkCount: 0,
            networkSeq: 0,
            networkIdByKey: new Map(),
            seenConsoleCount: 0,
            publishingNetwork: false,
            publishingConsole: false
        });
        return { sessionId };
    }

    detach(sessionId: string): boolean {
        return this.sessions.delete(sessionId);
    }

    hasSession(sessionId: string): boolean {
        return this.sessions.has(sessionId);
    }

    sessionCount(): number {
        return this.sessions.size;
    }

    detachAllForExt(extId: string): number {
        if (typeof extId !== "string") return 0;
        let removed = 0;
        for (const [sessionId, session] of [...this.sessions]) {
            if (session.extId === extId) {
                this.sessions.delete(sessionId);
                removed += 1;
            }
        }
        return removed;
    }

    /**
     * Register an event listener for a session and return an idempotent
     * unsubscribe. Unknown session (or a non-function listener) returns a
     * no-op unsubscribe instead of throwing.
     */
    onEvent(sessionId: string, listener: CdpEventListener): () => void {
        const session = this.sessions.get(sessionId);
        if (!session || typeof listener !== "function") return () => {};
        session.listeners.add(listener);
        return () => {
            session.listeners.delete(listener);
        };
    }

    /** Emit Network.requestWillBeSent/responseReceived for new network entries on enabled sessions. */
    publishNetwork(): void {
        for (const session of [...this.sessions.values()]) {
            if (session.networkEnabled) this.publishNetworkForSession(session);
        }
    }

    /** Emit Runtime.consoleAPICalled and/or Log.entryAdded for new console entries. */
    publishConsole(): void {
        for (const session of [...this.sessions.values()]) {
            if (session.runtimeEnabled || session.logEnabled) {
                this.publishConsoleForSession(session);
            }
        }
    }

    async sendCommand(
        sessionId: string,
        method: string,
        params?: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
        const session = this.sessions.get(sessionId);
        if (!session) throw new CdpError(-32000, "Session not found");
        const args: Record<string, unknown> =
            params !== null && typeof params === "object" && !Array.isArray(params) ? params : {};

        switch (method) {
            case "Runtime.enable":
                session.runtimeEnabled = true;
                return {};
            case "Runtime.disable":
                session.runtimeEnabled = false;
                return {};
            case "Runtime.evaluate":
                return this.evaluateRuntime(session, args);
            case "Runtime.getProperties":
                throw new CdpError(
                    -32000,
                    "Runtime.getProperties is not supported by the virtual CDP server"
                );
            case "Runtime.releaseObject":
                return {};
            case "DOM.enable":
                session.domEnabled = true;
                return {};
            case "DOM.disable":
                session.domEnabled = false;
                return {};
            case "DOM.getDocument":
                return this.domGetDocument(session, args);
            case "DOM.querySelector":
                return this.domQuerySelector(session, args, false);
            case "DOM.querySelectorAll":
                return this.domQuerySelector(session, args, true);
            case "DOM.describeNode":
                return this.domDescribeNode(session, args);
            case "DOM.getOuterHTML":
                return this.domGetOuterHTML(session, args);
            case "DOM.getAttributes":
                return this.domGetAttributes(session, args);
            case "DOM.setAttributeValue":
                return this.domSetAttribute(session, args);
            case "DOM.removeAttribute":
                return this.domRemoveAttribute(session, args);
            case "DOM.requestChildNodes":
                return this.domRequestChildNodes(session, args);
            case "Page.enable":
                session.pageEnabled = true;
                return {};
            case "Page.disable":
                session.pageEnabled = false;
                return {};
            case "Page.navigate":
                return this.pageNavigate(session, args);
            case "Page.reload":
                return this.pageReload(session);
            case "Page.getLayoutMetrics":
                return this.pageGetLayoutMetrics(session);
            case "Page.getFrameTree":
                return this.pageGetFrameTree(session);
            case "Network.enable":
                session.networkEnabled = true;
                this.publishNetworkForSession(session);
                return {};
            case "Network.disable":
                session.networkEnabled = false;
                return {};
            case "Network.setCacheDisabled":
                throw new CdpError(
                    -32000,
                    "Network.setCacheDisabled is not supported by the virtual CDP server"
                );
            case "Network.getResponseBody":
                throw new CdpError(
                    -32000,
                    "Network.getResponseBody is not supported by the virtual CDP server"
                );
            case "Log.enable":
                session.logEnabled = true;
                return {};
            case "Log.disable":
                session.logEnabled = false;
                return {};
            case "Inspector.enable":
                session.inspectorEnabled = true;
                return {};
            case "Inspector.disable":
                session.inspectorEnabled = false;
                return {};
            default:
                throw new CdpError(-32601, `'${method}' wasn't found`);
        }
    }

    private emit(session: SessionState, method: string, params: Record<string, unknown>): void {
        for (const listener of [...session.listeners]) {
            try {
                listener(method, params);
            } catch {
                // A throwing listener must not break publishing for others.
            }
        }
    }

    private publishNetworkForSession(session: SessionState): void {
        if (session.publishingNetwork) return;
        session.publishingNetwork = true;
        try {
            let entries: DevNetworkEntry[];
            try {
                const raw: unknown = session.adapter.networkEntries();
                if (!Array.isArray(raw)) return;
                entries = raw as DevNetworkEntry[];
            } catch {
                return;
            }
            let start = session.seenNetworkCount;
            if (entries.length < start) {
                // Adapter list shrank (truncated/replaced): re-diff from scratch,
                // keeping the id sequence monotonic so ids stay unique.
                start = 0;
                session.networkIdByKey.clear();
            }
            for (let index = start; index < entries.length; index += 1) {
                const entry = entries[index] as Partial<DevNetworkEntry> | null | undefined;
                session.seenNetworkCount = index + 1;
                if (!entry || typeof entry !== "object") continue;
                const url = typeof entry.url === "string" ? entry.url : "";
                const requestMethod =
                    typeof entry.method === "string" && entry.method ? entry.method : "GET";
                const type = typeof entry.type === "string" && entry.type ? entry.type : "other";
                const timeMs =
                    typeof entry.time === "number" && Number.isFinite(entry.time)
                        ? entry.time
                        : this.now();
                const timestamp = timeMs / 1000;
                const key = `${url}|${timeMs}|${requestMethod}`;
                let requestId = session.networkIdByKey.get(key);
                if (requestId === undefined) {
                    requestId = `sf-net-${session.networkSeq}`;
                    session.networkSeq += 1;
                    session.networkIdByKey.set(key, requestId);
                }
                this.emit(session, "Network.requestWillBeSent", {
                    requestId,
                    timestamp,
                    request: { url, method: requestMethod },
                    type
                });
                if (typeof entry.status === "number" && Number.isFinite(entry.status)) {
                    this.emit(session, "Network.responseReceived", {
                        requestId,
                        timestamp,
                        response: { url, status: entry.status, mimeType: "", type }
                    });
                }
            }
        } finally {
            session.publishingNetwork = false;
        }
    }

    private publishConsoleForSession(session: SessionState): void {
        if (session.publishingConsole) return;
        session.publishingConsole = true;
        try {
            let entries: DevConsoleEntry[];
            try {
                const raw: unknown = session.adapter.consoleEntries();
                if (!Array.isArray(raw)) return;
                entries = raw as DevConsoleEntry[];
            } catch {
                return;
            }
            let start = session.seenConsoleCount;
            if (entries.length < start) start = 0;
            for (let index = start; index < entries.length; index += 1) {
                const entry = entries[index] as Partial<DevConsoleEntry> | null | undefined;
                session.seenConsoleCount = index + 1;
                if (!entry || typeof entry !== "object") continue;
                const level = typeof entry.level === "string" && entry.level ? entry.level : "log";
                const text = typeof entry.text === "string" ? entry.text : String(entry.text ?? "");
                const timeMs =
                    typeof entry.time === "number" && Number.isFinite(entry.time)
                        ? entry.time
                        : this.now();
                const timestamp = timeMs / 1000;
                if (session.runtimeEnabled) {
                    this.emit(session, "Runtime.consoleAPICalled", {
                        type: mapConsoleLevel(level),
                        args: [{ type: "string", value: text }],
                        executionContextId: 1,
                        timestamp
                    });
                }
                if (session.logEnabled) {
                    this.emit(session, "Log.entryAdded", {
                        entry: { level, text, timestamp }
                    });
                }
            }
        } finally {
            session.publishingConsole = false;
        }
    }

    private async evaluateRuntime(
        session: SessionState,
        params: Record<string, unknown>
    ): Promise<Record<string, unknown>> {
        const expression = params.expression;
        if (typeof expression !== "string") {
            throw new CdpError(-32000, "Runtime.evaluate requires a string 'expression' parameter");
        }
        const contextParam = params.contextId ?? params.executionContextId;
        const isolated = contextParam === 2;
        const contextId = isolated ? 2 : 1;
        const awaitPromise = params.awaitPromise === true;
        const returnByValue = params.returnByValue === true;
        let value: unknown;
        try {
            if (isolated) {
                value = await session.adapter.evaluateIsolated(expression);
            } else {
                value = session.adapter.evaluateMain(expression);
                if (awaitPromise && isThenable(value)) value = await value;
            }
        } catch (error) {
            return exceptionResult(error);
        }
        return { result: describeValue(value, returnByValue), contextId };
    }

    private nodeIdOf(adapter: CdpTargetAdapter, node: unknown): number {
        try {
            const id: unknown = adapter.nodeIdFor(node);
            return typeof id === "number" && Number.isFinite(id) ? Math.floor(id) : 0;
        } catch {
            return 0;
        }
    }

    private snapshotNode(
        adapter: CdpTargetAdapter,
        node: unknown,
        depthRemaining: number,
        budget: { remaining: number }
    ): Record<string, unknown> | null {
        if (budget.remaining <= 0) return null;
        const dom = asDomLike(node);
        if (!dom) return null;
        budget.remaining -= 1;
        const nodeId = this.nodeIdOf(adapter, node);
        const nodeType =
            typeof dom.nodeType === "number" && Number.isFinite(dom.nodeType)
                ? Math.floor(dom.nodeType)
                : undefined;
        const text = textNodeValue(dom, nodeType);
        if (text !== null) {
            return { nodeId, nodeType: 3, nodeName: "#text", nodeValue: text, childNodeCount: 0 };
        }
        const childNodes = childNodesOf(dom);
        let snapshot: Record<string, unknown>;
        if (nodeType === 9) {
            snapshot = {
                nodeId,
                nodeType: 9,
                nodeName: typeof dom.nodeName === "string" ? dom.nodeName : "#document",
                childNodeCount: childNodes.length
            };
        } else if (nodeType !== undefined && nodeType !== 1) {
            snapshot = {
                nodeId,
                nodeType,
                nodeName: typeof dom.nodeName === "string" ? dom.nodeName : "",
                childNodeCount: nodeType === 8 ? 0 : childNodes.length
            };
            if (typeof dom.nodeValue === "string") snapshot.nodeValue = dom.nodeValue;
            else if (typeof dom.textContent === "string") snapshot.nodeValue = dom.textContent;
        } else {
            const tag = firstString([dom.tagName, dom.nodeName, dom.localName]);
            const local = firstString([dom.localName, tag]);
            snapshot = {
                nodeId,
                nodeType: 1,
                nodeName: tag !== null && !tag.startsWith("#") ? tag.toUpperCase() : "ELEMENT",
                localName: local !== null ? local.toLowerCase() : "",
                attributes: attributePairs(dom),
                childNodeCount: childNodes.length
            };
        }
        if (depthRemaining > 0) {
            const children: Record<string, unknown>[] = [];
            for (const child of childNodes) {
                if (budget.remaining <= 0) break;
                const childSnapshot = this.snapshotNode(adapter, child, depthRemaining - 1, budget);
                if (childSnapshot) children.push(childSnapshot);
            }
            snapshot.children = children;
        }
        return snapshot;
    }

    private requireNodeId(params: Record<string, unknown>, method: string): number {
        const nodeId = params.nodeId;
        if (typeof nodeId !== "number" || !Number.isFinite(nodeId)) {
            throw new CdpError(-32000, `${method} requires a numeric 'nodeId' parameter`);
        }
        return Math.floor(nodeId);
    }

    private requireNode(
        session: SessionState,
        method: string,
        params: Record<string, unknown>
    ): { node: unknown; dom: DomLike } {
        const nodeId = this.requireNodeId(params, method);
        let node: unknown;
        try {
            node = session.adapter.nodeForId(nodeId);
        } catch (error) {
            throw new CdpError(-32000, `${method}: ${errorMessage(error)}`);
        }
        const dom = asDomLike(node);
        if (!dom) {
            throw new CdpError(-32000, `${method}: node not found for nodeId ${nodeId}`);
        }
        return { node, dom };
    }

    private requireStringParam(
        params: Record<string, unknown>,
        name: string,
        method: string
    ): string {
        const value = params[name];
        if (typeof value !== "string" || value === "") {
            throw new CdpError(-32000, `${method} requires a string '${name}' parameter`);
        }
        return value;
    }

    private domGetDocument(
        session: SessionState,
        params: Record<string, unknown>
    ): Record<string, unknown> {
        const depth = parseDepth(params.depth, 1);
        let root: unknown;
        try {
            root = session.adapter.documentRoot();
        } catch (error) {
            throw new CdpError(-32000, `DOM.getDocument: ${errorMessage(error)}`);
        }
        if (root === null || root === undefined) {
            throw new CdpError(-32000, "DOM.getDocument: no document available");
        }
        const snapshot = this.snapshotNode(session.adapter, root, depth, {
            remaining: MAX_SNAPSHOT_NODES
        });
        if (!snapshot) {
            throw new CdpError(-32000, "DOM.getDocument: no document available");
        }
        return { root: snapshot };
    }

    private domQuerySelector(
        session: SessionState,
        params: Record<string, unknown>,
        all: boolean
    ): Record<string, unknown> {
        const method = all ? "DOM.querySelectorAll" : "DOM.querySelector";
        const nodeId = this.requireNodeId(params, method);
        const selector = this.requireStringParam(params, "selector", method);
        let node: unknown;
        try {
            node = session.adapter.nodeForId(nodeId);
        } catch {
            return all ? { nodeIds: [] } : { nodeId: 0 };
        }
        const dom = asDomLike(node);
        if (!dom) return all ? { nodeIds: [] } : { nodeId: 0 };
        const query = all ? dom.querySelectorAll : dom.querySelector;
        if (typeof query !== "function") return all ? { nodeIds: [] } : { nodeId: 0 };
        let found: unknown;
        try {
            found = all
                ? (dom.querySelectorAll as (s: string) => unknown).call(node, selector)
                : (dom.querySelector as (s: string) => unknown).call(node, selector);
        } catch (error) {
            throw new CdpError(
                -32000,
                `${method}: invalid selector '${selector}': ${errorMessage(error)}`
            );
        }
        if (all) {
            const nodes = arrayLikeToNodes(found, MAX_SNAPSHOT_NODES);
            return { nodeIds: nodes.map((item) => this.nodeIdOf(session.adapter, item)) };
        }
        if (found === null || found === undefined || typeof found !== "object") {
            return { nodeId: 0 };
        }
        return { nodeId: this.nodeIdOf(session.adapter, found) };
    }

    private domDescribeNode(
        session: SessionState,
        params: Record<string, unknown>
    ): Record<string, unknown> {
        const { node } = this.requireNode(session, "DOM.describeNode", params);
        const snapshot = this.snapshotNode(session.adapter, node, 0, {
            remaining: MAX_SNAPSHOT_NODES
        });
        return { node: snapshot };
    }

    private domGetOuterHTML(
        session: SessionState,
        params: Record<string, unknown>
    ): Record<string, unknown> {
        const { node, dom } = this.requireNode(session, "DOM.getOuterHTML", params);
        if (typeof dom.outerHTML === "string") return { outerHTML: dom.outerHTML };
        return { outerHTML: serializeNodeFallback(node, new Set()) };
    }

    private domGetAttributes(
        session: SessionState,
        params: Record<string, unknown>
    ): Record<string, unknown> {
        const { dom } = this.requireNode(session, "DOM.getAttributes", params);
        return { attributes: attributePairs(dom) };
    }

    private domSetAttribute(
        session: SessionState,
        params: Record<string, unknown>
    ): Record<string, unknown> {
        const method = "DOM.setAttributeValue";
        const { node, dom } = this.requireNode(session, method, params);
        const name = this.requireStringParam(params, "name", method);
        if (typeof params.value !== "string") {
            throw new CdpError(-32000, `${method} requires a string 'value' parameter`);
        }
        const value = params.value;
        if (typeof dom.setAttribute !== "function") {
            throw new CdpError(-32000, `${method}: node does not support setAttribute`);
        }
        try {
            (dom.setAttribute as (n: string, v: string) => void).call(node, name, value);
        } catch (error) {
            throw new CdpError(-32000, `${method}: ${errorMessage(error)}`);
        }
        return {};
    }

    private domRemoveAttribute(
        session: SessionState,
        params: Record<string, unknown>
    ): Record<string, unknown> {
        const method = "DOM.removeAttribute";
        const { node, dom } = this.requireNode(session, method, params);
        const name = this.requireStringParam(params, "name", method);
        if (typeof dom.removeAttribute !== "function") {
            throw new CdpError(-32000, `${method}: node does not support removeAttribute`);
        }
        try {
            (dom.removeAttribute as (n: string) => void).call(node, name);
        } catch (error) {
            throw new CdpError(-32000, `${method}: ${errorMessage(error)}`);
        }
        return {};
    }

    private domRequestChildNodes(
        session: SessionState,
        params: Record<string, unknown>
    ): Record<string, unknown> {
        const { node } = this.requireNode(session, "DOM.requestChildNodes", params);
        const depth = parseDepth(params.depth, 1);
        const snapshot = this.snapshotNode(session.adapter, node, depth, {
            remaining: MAX_SNAPSHOT_NODES
        });
        const nodes = snapshot && Array.isArray(snapshot.children) ? snapshot.children : [];
        return { nodes };
    }

    private pageNavigate(
        session: SessionState,
        params: Record<string, unknown>
    ): Record<string, unknown> {
        const url = this.requireStringParam(params, "url", "Page.navigate");
        try {
            session.adapter.navigate(url);
            return { frameId: "sf-main", loaderId: "sf-loader" };
        } catch (error) {
            // Real CDP reports navigation failures via errorText, not a protocol error.
            return { frameId: "sf-main", loaderId: "sf-loader", errorText: errorMessage(error) };
        }
    }

    private pageReload(session: SessionState): Record<string, unknown> {
        try {
            session.adapter.reload();
        } catch (error) {
            throw new CdpError(-32000, `Page.reload: ${errorMessage(error)}`);
        }
        return {};
    }

    private pageGetLayoutMetrics(session: SessionState): Record<string, unknown> {
        let metrics: Record<string, unknown>;
        try {
            const raw: unknown = session.adapter.layoutMetrics();
            metrics =
                raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
        } catch (error) {
            throw new CdpError(-32000, `Page.getLayoutMetrics: ${errorMessage(error)}`);
        }
        const num = (value: unknown): number =>
            typeof value === "number" && Number.isFinite(value) ? value : 0;
        const viewportWidth = num(metrics.viewportWidth);
        const viewportHeight = num(metrics.viewportHeight);
        const contentWidth = num(metrics.contentWidth);
        const contentHeight = num(metrics.contentHeight);
        const layoutViewport = {
            pageX: 0,
            pageY: 0,
            clientWidth: viewportWidth,
            clientHeight: viewportHeight
        };
        const contentSize = { x: 0, y: 0, width: contentWidth, height: contentHeight };
        return {
            layoutViewport,
            visualViewport: { ...layoutViewport, scale: 1 },
            contentSize,
            cssLayoutViewport: { ...layoutViewport },
            cssVisualViewport: { ...layoutViewport, scale: 1 },
            cssContentSize: { ...contentSize }
        };
    }

    private pageGetFrameTree(session: SessionState): Record<string, unknown> {
        let url = "";
        try {
            const raw: unknown = session.adapter.url();
            url = typeof raw === "string" ? raw : String(raw ?? "");
        } catch {
            url = "";
        }
        return {
            frameTree: {
                frame: { id: "sf-main", url, loaderId: "sf-loader" },
                childFrames: []
            }
        };
    }
}
