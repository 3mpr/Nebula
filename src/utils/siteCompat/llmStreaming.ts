// LLM streaming route-timeout policy (pure helpers).
//
// public/sw.js races every proxied request against ROUTE_TIMEOUT_MS
// (25s). That race settles when the controller RPC returns a Response
// whose body is a stream, i.e. it budgets time-to-headers/first chunk,
// not total body time: once headers arrive the timer is cleared and a
// multi-minute SSE body streams fine. The failure mode is a chat POST
// whose first byte legitimately takes longer than 25s — long reasoning
// before the first token, a large upload the transport buffers before
// sending (libcurl drains the request body fully first), a cold
// transport plus a TLS fallback retry, or a Cloudflare detour. Those
// requests currently answer 504 and leave the routed stream orphaned.
//
// Policy: long-body POSTs (chat completions, file uploads — anything
// that is not a document/iframe navigation) and long-poll GETs to the
// known LLM hosts get an extended headers budget. Everything else
// keeps the caller's base budget, and a larger base is never lowered.
// EventSource GETs deliberately keep the base budget: their headers
// arrive immediately by design, and a stuck pending fetch would
// otherwise suppress the browser's auto-reconnect forever.
//
// Callers in the service worker must pass the DECODED target URL (in
// sw.js, SF_DNR.decodeProxiedUrl(request.url)): the raw request URL
// seen by the worker is the proxied prefix URL, whose host is this
// origin, not the target host. Compose with the Cloudflare challenge
// budget (cloudflareRouteTimeoutMs) by taking the max of the two.
//
// This module only decides a timeout. It does not cancel streams,
// plumb AbortSignals, or retry anything; see the patch spec notes in
// the accompanying diagnosis for the orphan-cancel companion change.

export const DEFAULT_LLM_ROUTE_TIMEOUT_MS = 25000;
export const LLM_STREAMING_ROUTE_TIMEOUT_MS = 300000;

const LLM_HOSTS = ["chatgpt.com", "claude.ai", "gemini.google.com"] as const;

export interface LlmRouteRequestLike {
    url?: unknown;
    method?: unknown;
    mode?: unknown;
    destination?: unknown;
    headers?: unknown;
}

export type LlmRouteTimeoutReason =
    | "streaming-post"
    | "llm-host-fetch"
    | "eventsource"
    | "navigation"
    | "default";

export interface LlmRouteTimeoutDecision {
    timeoutMs: number;
    streaming: boolean;
    reason: LlmRouteTimeoutReason;
}

function asUrl(value: unknown): URL | null {
    try {
        if (value instanceof URL) return value;
        if (typeof value !== "string") return null;
        return new URL(value);
    } catch {
        return null;
    }
}

function normalizeBase(baseTimeoutMs: unknown): number {
    return typeof baseTimeoutMs === "number" && Number.isFinite(baseTimeoutMs) && baseTimeoutMs > 0
        ? Math.floor(baseTimeoutMs)
        : DEFAULT_LLM_ROUTE_TIMEOUT_MS;
}

function headerValue(headers: unknown, name: string): string {
    try {
        if (!headers || typeof headers !== "object") return "";
        const record = headers as Record<string, unknown>;
        if (typeof record.get === "function") {
            const value = (record.get as (n: string) => unknown).call(headers, name);
            return typeof value === "string" ? value : "";
        }
        if (typeof (headers as Iterable<unknown>)[Symbol.iterator] === "function") {
            // Entries iterable ([name, value][] or Headers-like entries()).
            // Arrays must be iterated directly: Array#entries() yields
            // [index, pair], not pairs.
            const entries = Array.isArray(headers)
                ? (headers as Iterable<unknown>)
                : typeof record.entries === "function"
                  ? (record.entries as () => Iterable<unknown>).call(headers)
                  : (headers as Iterable<unknown>);
            for (const entry of entries) {
                if (!Array.isArray(entry) || entry.length < 2) continue;
                if (
                    typeof entry[0] === "string" &&
                    entry[0].toLowerCase() === name &&
                    typeof entry[1] === "string"
                )
                    return entry[1];
            }
            return "";
        }
        const value = record[name] ?? record[name.toLowerCase()];
        return typeof value === "string" ? value : "";
    } catch {
        return "";
    }
}

function isLlmHost(hostname: string): boolean {
    return LLM_HOSTS.some((host) => hostname === host || hostname.endsWith(`.${host}`));
}

/**
 * Classify a proxied request for the route-timeout race. Pure and
 * fail-closed: anything unrecognized keeps the base budget.
 */
export function classifyLlmRouteRequest(req: LlmRouteRequestLike | null | undefined): {
    streaming: boolean;
    reason: LlmRouteTimeoutReason;
} {
    if (!req || typeof req !== "object") return { streaming: false, reason: "default" };
    const method = typeof req.method === "string" ? req.method.toUpperCase() : "GET";
    const destination = typeof req.destination === "string" ? req.destination : "";
    const isNavigation = destination === "document" || destination === "iframe";

    const accept = headerValue(req.headers, "accept").toLowerCase();
    if (accept.includes("text/event-stream")) return { streaming: false, reason: "eventsource" };

    if (isNavigation) return { streaming: false, reason: "navigation" };

    // Chat completions and uploads are POST fetch/XHR: the response
    // body streams for minutes, and first byte can be far slower than
    // an asset fetch (reasoning, full-body upload buffering, retries).
    if (method === "POST") return { streaming: true, reason: "streaming-post" };

    // Long-poll style streaming GETs only get the extension on the
    // known LLM hosts; a generic GET fetch cannot be told apart from
    // an asset fetch, so it keeps the base headers budget.
    if (method === "GET" && destination === "") {
        const url = asUrl(req.url);
        if (url && isLlmHost(url.hostname.toLowerCase()))
            return { streaming: true, reason: "llm-host-fetch" };
    }

    return { streaming: false, reason: "default" };
}

/**
 * Headers budget for one routed request: the extended streaming
 * budget for streaming candidates, otherwise the caller's base.
 * Never lowers a larger base budget.
 */
export function llmStreamingRouteTimeoutMs(
    req: LlmRouteRequestLike | null | undefined,
    baseTimeoutMs: unknown = DEFAULT_LLM_ROUTE_TIMEOUT_MS
): number {
    const base = normalizeBase(baseTimeoutMs);
    if (!classifyLlmRouteRequest(req).streaming) return base;
    return Math.max(base, LLM_STREAMING_ROUTE_TIMEOUT_MS);
}

/** Full decision record (timeout plus classification) for logging/tests. */
export function llmRouteTimeoutDecision(
    req: LlmRouteRequestLike | null | undefined,
    baseTimeoutMs: unknown = DEFAULT_LLM_ROUTE_TIMEOUT_MS
): LlmRouteTimeoutDecision {
    const { streaming, reason } = classifyLlmRouteRequest(req);
    return { timeoutMs: llmStreamingRouteTimeoutMs(req, baseTimeoutMs), streaming, reason };
}

interface BodyLike {
    cancel?: (reason?: unknown) => Promise<unknown> | unknown;
}

/**
 * Best-effort cancel of a response body that lost its timeout race,
 * so the transport stops filling an unread stream (libcurl enqueues
 * eagerly with no pull/backpressure; epoxy cancels its wasm source).
 * Never throws; a missing or broken body is a no-op.
 */
export async function cancelResponseBodyQuietly(
    response: { body?: BodyLike | null } | null | undefined
): Promise<void> {
    try {
        const body = response?.body;
        if (body && typeof body.cancel === "function") await body.cancel();
    } catch {
        // The stream is already broken; nothing else to clean up.
    }
}
