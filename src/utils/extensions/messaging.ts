/**
 * Shared `postMessage` protocol between the extension content-script shim,
 * the background worker shim, and the host.
 *
 * Requests are created with {@link makeExtMessage}. Replies reuse the
 * request's `kind`/`extId` and correlate back via `responseFor`
 * (see {@link ExtResponse} / {@link extMessageResponse}).
 */

export const EXT_MESSAGE_NS = "superfission-ext";

export type ExtMessageKind =
    | "runtime-message"
    | "runtime-external-message"
    | "storage"
    | "tabs"
    | "action"
    | "alarms"
    | "scripting"
    | "permissions"
    | "declarative-net-request"
    | "cookies"
    | "downloads"
    | "history"
    | "bookmarks"
    | "context-menus"
    | "windows"
    | "notifications"
    | "webnavigation"
    | "side-panel"
    | "open-options-page"
    | "ready";

export interface ExtMessageSender {
    id?: string;
    url?: string;
    frameId?: number;
    tab?: unknown;
}

export interface ExtMessage {
    ns: typeof EXT_MESSAGE_NS;
    extId: string;
    kind: ExtMessageKind;
    id: string;
    payload?: unknown;
    sender?: ExtMessageSender;
}

export interface ExtResponse extends ExtMessage {
    /** `id` of the `ExtMessage` this response replies to. */
    responseFor: string;
    ok: boolean;
    /** Human-readable failure reason; only set when `ok` is false. */
    error?: string;
}

const EXT_MESSAGE_KINDS: ReadonlySet<string> = new Set<string>([
    "runtime-message",
    "runtime-external-message",
    "storage",
    "tabs",
    "action",
    "alarms",
    "scripting",
    "permissions",
    "declarative-net-request",
    "cookies",
    "downloads",
    "history",
    "bookmarks",
    "context-menus",
    "windows",
    "notifications",
    "webnavigation",
    "side-panel",
    "open-options-page",
    "ready"
]);

function randomId(): string {
    const cryptoObj = globalThis.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
        try {
            return cryptoObj.randomUUID();
        } catch {
            // Fall through to the Math.random fallback below.
        }
    }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function errorMessage(value: unknown): string {
    if (typeof value === "string") return value || "Unknown error";
    if (value instanceof Error) return value.message || "Unknown error";
    if (value !== null && typeof value === "object" && "message" in value) {
        const message = (value as { message: unknown }).message;
        if (typeof message === "string") return message || "Unknown error";
    }
    if (value === null || value === undefined) return "Unknown error";
    try {
        return String(value) || "Unknown error";
    } catch {
        return "Unknown error";
    }
}

/** Type guard for messages travelling over the extension `postMessage` bridge. */
export function isExtMessage(data: unknown): data is ExtMessage {
    if (data === null || typeof data !== "object" || Array.isArray(data)) return false;
    const candidate = data as Record<string, unknown>;
    return (
        candidate.ns === EXT_MESSAGE_NS &&
        typeof candidate.extId === "string" &&
        typeof candidate.kind === "string" &&
        EXT_MESSAGE_KINDS.has(candidate.kind) &&
        typeof candidate.id === "string"
    );
}

export function makeExtMessage(
    extId: string,
    kind: ExtMessageKind,
    payload?: unknown,
    sender?: ExtMessageSender
): ExtMessage {
    const message: ExtMessage = {
        ns: EXT_MESSAGE_NS,
        extId,
        kind,
        id: randomId()
    };
    if (payload !== undefined) message.payload = payload;
    if (sender !== undefined) message.sender = sender;
    return message;
}

/**
 * Build a reply to `msg`, keeping its `kind`/`extId` and correlating it via
 * `responseFor`. On success `payloadOrError` becomes `payload`; on failure it
 * is normalized into the `error` string.
 */
export function extMessageResponse(
    msg: ExtMessage,
    ok: boolean,
    payloadOrError?: unknown
): ExtResponse {
    const response: ExtResponse = {
        ns: EXT_MESSAGE_NS,
        extId: msg.extId,
        kind: msg.kind,
        id: randomId(),
        responseFor: msg.id,
        ok
    };
    if (msg.sender !== undefined) response.sender = msg.sender;
    if (ok) {
        if (payloadOrError !== undefined) response.payload = payloadOrError;
    } else {
        response.error = errorMessage(payloadOrError);
    }
    return response;
}
