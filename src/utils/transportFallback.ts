import type { ProxyTransport } from "@mercuryworkshop/proxy-transports";

/**
 * Resilient transport wrapper: when the selected transport (Libcurl or
 * Epoxy) fails a request with a TLS/connect-class error — curl code 35
 * "SSL connect error" is the common one against Google hosts — the same
 * request is retried once through the *other* transport (created lazily
 * over the same Wisp endpoint), and the winning transport is remembered
 * per host for the rest of the session. Non-retryable errors and
 * non-replayable bodies propagate immediately.
 */

export type TransportFactory = () => Promise<ProxyTransport> | ProxyTransport;

export interface TransportFallbackInfo {
    url: string;
    host: string;
    error: unknown;
    from: "primary" | "fallback";
}

export interface TransportFallbackOptions {
    isRetryable?: (error: unknown) => boolean;
    onFallback?: (info: TransportFallbackInfo) => void;
}

const RETRYABLE_CODES = new Set([7, 35, 52, 56]);
const RETRYABLE_TEXT =
    /code 35\b|ssl|tls|handshake|certificate|x509|econnreset|connection reset|econnrefused|connect error|failed to connect|connection closed|websocket.*(fail|error)|send failure|recv failure/i;

/** TLS/connect-class failures worth retrying on the other transport. */
export function isRetryableTransportError(error: unknown): boolean {
    if (error && typeof error === "object") {
        const record = error as Record<string, unknown>;
        const code = record.code ?? record.errno ?? record.curlCode;
        if (typeof code === "number" && RETRYABLE_CODES.has(code)) return true;
        if (typeof code === "string" && /^\d+$/.test(code) && RETRYABLE_CODES.has(Number(code))) return true;
    }
    const text = error instanceof Error ? error.message : String(error ?? "");
    return RETRYABLE_TEXT.test(text);
}

function isReplayableBody(body: unknown): boolean {
    if (body === null || body === undefined) return true;
    if (typeof body === "string") return true;
    if (body instanceof ArrayBuffer) return true;
    if (ArrayBuffer.isView(body)) return true;
    if (typeof Blob !== "undefined" && body instanceof Blob) return true;
    return false;
}

type TransportRole = "primary" | "fallback";

export function wrapTransportWithFallback(
    primary: ProxyTransport,
    fallbackFactory: TransportFactory,
    options?: TransportFallbackOptions,
): ProxyTransport {
    const isRetryable = options?.isRetryable ?? isRetryableTransportError;
    let fallbackPromise: Promise<ProxyTransport> | null = null;
    let fallbackInstance: ProxyTransport | null = null;
    const hostPreference = new Map<string, TransportRole>();

    const ensureFallback = (): Promise<ProxyTransport> => {
        if (!fallbackPromise) {
            fallbackPromise = (async () => {
                const instance = await fallbackFactory();
                fallbackInstance = instance;
                try {
                    await instance.init?.();
                } catch {
                    // init is best-effort; request() will surface real errors.
                }
                return instance;
            })();
            fallbackPromise.catch(() => {
                fallbackPromise = null;
                fallbackInstance = null;
            });
        }
        return fallbackPromise;
    };

    const attemptOrder = (host: string): TransportRole[] =>
        hostPreference.get(host) === "fallback" ? ["fallback", "primary"] : ["primary", "fallback"];

    const transportFor = async (role: TransportRole): Promise<ProxyTransport> =>
        role === "primary" ? primary : ensureFallback();

    const wrapped: ProxyTransport = {
        get ready(): boolean {
            return primary.ready;
        },
        async init(): Promise<void> {
            await primary.init();
        },
        async request(remote, method, body, headers, signal) {
            const url = String((remote as URL)?.href ?? remote ?? "");
            let host = "";
            try {
                host = new URL(url).hostname.toLowerCase();
            } catch {
                host = "";
            }
            const order = attemptOrder(host);
            const replayable = isReplayableBody(body);
            let lastError: unknown;
            for (let index = 0; index < order.length; index += 1) {
                const role = order[index];
                if (signal?.aborted) {
                    throw (lastError ?? new Error("Request aborted"));
                }
                try {
                    const candidate = await transportFor(role);
                    const response = await candidate.request(remote, method, body, headers, signal);
                    if (role !== order[0] && host) hostPreference.set(host, role);
                    return response;
                } catch (error) {
                    lastError = error;
                    const isLast = index === order.length - 1;
                    if (isLast || signal?.aborted || !replayable || !isRetryable(error)) {
                        throw error;
                    }
                    try {
                        options?.onFallback?.({ url, host, error, from: role });
                    } catch {
                        // Observer errors must not break the fallback path.
                    }
                }
            }
            throw lastError ?? new Error("Transport request failed");
        },
        connect(url, protocols, headers, onopen, onmessage, onclose, onerror) {
            // WebSocket upgrades fail asynchronously via onerror (before
            // open). On a retryable pre-open failure, lazily create the
            // fallback transport and retry the upgrade through it once,
            // consulting the per-host preference learned from HTTP. Sends
            // issued while the fallback is starting are queued and
            // flushed on open.
            type Handle = ReturnType<ProxyTransport["connect"]>;
            let current: Handle | null = null;
            let opened = false;
            let fellBack = false;
            let startingFallback = false;
            let closedByCaller = false;
            const pendingSends: Array<Parameters<Handle[0]>[0]> = [];
            let host = "";
            try {
                host = new URL(String(url)).hostname.toLowerCase();
            } catch {
                host = "";
            }
            const wrappedOpen = (...args: unknown[]) => {
                opened = true;
                (onopen as (...a: unknown[]) => void)(...args);
                if (current) {
                    const queued = pendingSends.splice(0, pendingSends.length);
                    for (const data of queued) {
                        try { current[0](data); } catch {}
                    }
                }
            };
            const startWith = (candidate: ProxyTransport): Handle => {
                return candidate.connect(url, protocols, headers, wrappedOpen, onmessage, onclose, handleError);
            };
            const startFallback = (): void => {
                if (startingFallback || opened || closedByCaller) return;
                startingFallback = true;
                void ensureFallback()
                    .then((instance) => {
                        if (opened || closedByCaller) return;
                        try {
                            current = startWith(instance);
                        } catch (error) {
                            onerror(String(error instanceof Error ? error.message : error));
                        }
                    })
                    .catch((error) => {
                        onerror(String(error instanceof Error ? error.message : error));
                    })
                    .finally(() => {
                        startingFallback = false;
                    });
            };
            const handleError = (error: string): void => {
                if (!opened && !fellBack && isRetryable(error)) {
                    fellBack = true;
                    if (host) hostPreference.set(host, "fallback");
                    try {
                        options?.onFallback?.({ url: String(url), host, error, from: "primary" });
                    } catch {}
                    startFallback();
                    return;
                }
                onerror(error);
            };
            if (host && hostPreference.get(host) === "fallback" && fallbackInstance) {
                fellBack = true;
                current = startWith(fallbackInstance);
            } else {
                current = primary.connect(url, protocols, headers, wrappedOpen, onmessage, onclose, handleError);
            }
            const send = (data: Parameters<Handle[0]>[0]) => {
                if (!opened && (fellBack || startingFallback)) {
                    pendingSends.push(data);
                    return;
                }
                current?.[0](data);
            };
            const close = (code: number, reason: string) => {
                closedByCaller = true;
                current?.[1](code, reason);
            };
            return [send, close];
        },
    };
    return wrapped;
}
