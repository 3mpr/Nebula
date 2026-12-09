import { backgroundShimSource } from "./backgroundShim";
import { getExtensionFileText } from "./store";
import { EXT_MESSAGE_NS, isExtMessage, makeExtMessage } from "./messaging";
import type { InstalledExtension } from "./types";

export interface BackgroundWorkerHandle {
    extId: string;
    worker: Worker;
    post: (payload: unknown) => void;
    terminate: () => void;
    onMessage: (cb: (msg: any) => void) => void;
}

type RuntimeLike = {
    onMessage: (extId: string, msg: any, reply: (r: any) => void) => void;
};

type NotifyRuntime = (msg: any, reply: (r: any) => void) => void;
type ReadFileText = (extId: string, path: string) => Promise<string | null>;

function firstNonEmptyString(...values: unknown[]): string {
    for (const value of values) {
        if (typeof value === "string" && value.length > 0) return value;
    }
    return "";
}

function firstFunction(...values: unknown[]): ((...args: any[]) => any) | undefined {
    for (const value of values) {
        if (typeof value === "function") return value as (...args: any[]) => any;
    }
    return undefined;
}

function errorText(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    try {
        return String(error);
    } catch {
        return "unknown error";
    }
}

/**
 * Start an extension's MV3 background service worker inside a Web Worker.
 *
 * The worker script is a Blob built from the chrome.* shim
 * (`backgroundShimSource`) followed by the extension's service-worker file
 * (read through the extension store). Messages the shim posts back across
 * the `superfission-ext` bridge are forwarded to `runtime.onMessage`, whose
 * reply callback posts the response straight back into the worker.
 *
 * Returns `null` when the extension declares no `background.service_worker`,
 * or when the worker cannot be loaded (details are logged).
 *
 * The extension host also calls this with a single options object
 * (`{ extId, serviceWorkerPath, source, getFileText, onMessage, ... }`), so
 * that shape — and a positional `(extId, source, onMessage)` form — are
 * accepted alongside the primary `(ext, runtime)` signature.
 */
export async function startBackgroundWorker(
    ext: InstalledExtension,
    runtime: RuntimeLike,
    ...rest: unknown[]
): Promise<BackgroundWorkerHandle | null> {
    const extAny: any = ext as any;
    const runtimeAny: any = runtime as any;
    const restFn = firstFunction(...rest);

    let extId = "";
    let serviceWorkerPath = "";
    let inlineSource: string | undefined;
    let readFileText: ReadFileText | undefined;
    let notifyRuntime: NotifyRuntime | undefined;

    if (typeof extAny === "string") {
        // Positional form: startBackgroundWorker(extId, source, onMessage).
        extId = extAny;
        if (typeof runtimeAny === "string") inlineSource = runtimeAny;
        const runtimeFn = firstFunction(runtimeAny?.onMessage, runtimeAny?.onmessage);
        if (runtimeFn) {
            notifyRuntime = (msg, reply) => runtimeFn(extId, msg, reply);
        } else {
            const positionalFn = firstFunction(runtimeAny, restFn);
            if (positionalFn) notifyRuntime = (msg, reply) => positionalFn(msg, reply);
        }
    } else if (extAny && typeof extAny === "object") {
        extId = firstNonEmptyString(
            extAny.id,
            extAny.extId,
            extAny.extensionId,
            extAny.extension?.id,
            extAny.record?.id
        );
        serviceWorkerPath = firstNonEmptyString(
            extAny.manifest?.background?.service_worker,
            extAny.background?.service_worker,
            extAny.manifest?.background?.serviceWorker,
            extAny.serviceWorkerPath,
            extAny.serviceWorker,
            extAny.extension?.manifest?.background?.service_worker,
            extAny.record?.manifest?.background?.service_worker,
            extAny.manifest?.service_worker
        );
        if (typeof extAny.source === "string") inlineSource = extAny.source;
        else if (typeof extAny.code === "string") inlineSource = extAny.code;

        const readFn = firstFunction(
            extAny.getExtensionFileText,
            extAny.getFileText,
            extAny.readFile,
            extAny.getFile
        );
        if (readFn) readFileText = readFn as ReadFileText;

        const runtimeFn = firstFunction(runtimeAny?.onMessage, runtimeAny?.onmessage);
        const optionsFn = firstFunction(extAny.onMessage, extAny.onmessage);
        if (runtimeAny && typeof runtimeAny === "object" && runtimeFn) {
            // Primary signature: runtime.onMessage(extId, msg, reply).
            notifyRuntime = (msg, reply) => runtimeFn(extId, msg, reply);
        } else if (typeof runtimeAny === "function") {
            notifyRuntime = (msg, reply) => runtimeAny(extId, msg, reply);
        } else if (optionsFn) {
            // Extension host options: onMessage(msg, reply).
            notifyRuntime = (msg, reply) => optionsFn(msg, reply);
        } else if (restFn) {
            notifyRuntime = (msg, reply) => restFn(msg, reply);
        }
    } else {
        return null;
    }

    if (!serviceWorkerPath && inlineSource === undefined) return null;
    if (!extId) {
        console.error("[extensions] Cannot start background worker without an extension id.");
        return null;
    }

    let fileContent: string | null | undefined = inlineSource;
    if (fileContent === undefined) {
        try {
            fileContent = readFileText
                ? await readFileText(extId, serviceWorkerPath)
                : await getExtensionFileText(extId, serviceWorkerPath);
        } catch (error) {
            console.error(
                `[extensions] Failed to load background worker "${serviceWorkerPath}" for ${extId}: ${errorText(error)}`
            );
            return null;
        }
    }
    if (typeof fileContent !== "string") {
        console.error(
            `[extensions] Background worker file not found for ${extId}: ${serviceWorkerPath}`
        );
        return null;
    }

    let worker: Worker;
    let objectUrl = "";
    try {
        const shim = backgroundShimSource(extId);
        const blob = new Blob([`${shim}\n${fileContent}`], { type: "text/javascript" });
        objectUrl = URL.createObjectURL(blob);
        worker = new Worker(objectUrl);
    } catch (error) {
        console.error(
            `[extensions] Failed to start background worker for ${extId}: ${errorText(error)}`
        );
        if (objectUrl && typeof URL.revokeObjectURL === "function") {
            try {
                URL.revokeObjectURL(objectUrl);
            } catch {
                // Best effort; the load failure is already logged above.
            }
        }
        return null;
    }

    const listeners = new Set<(msg: any) => void>();
    let terminated = false;
    let lastEvent: unknown;

    const terminate = (): void => {
        if (terminated) return;
        terminated = true;
        listeners.clear();
        try {
            worker.terminate();
        } catch {
            // Best effort; termination must not block shutdown.
        }
        if (objectUrl && typeof URL.revokeObjectURL === "function") {
            try {
                URL.revokeObjectURL(objectUrl);
            } catch {
                // Best effort; the worker itself is already terminated.
            }
        }
    };

    const onWorkerMessage = (event: any): void => {
        if (terminated) return;
        // Registered via both `onmessage` and `addEventListener` below; a
        // single dispatch passes the same event object to both, so drop the
        // duplicate delivery.
        if (event !== null && (typeof event === "object" || typeof event === "function")) {
            if (event === lastEvent) return;
            lastEvent = event;
        }
        const msg: any = event && typeof event === "object" && "data" in event ? event.data : event;

        for (const listener of Array.from(listeners)) {
            try {
                listener(msg);
            } catch (error) {
                console.error(
                    `[extensions] Background worker message listener for ${extId} failed: ${errorText(error)}`
                );
            }
        }

        const isShimMessage =
            isExtMessage(msg) ||
            (msg !== null && typeof msg === "object" && msg.ns === EXT_MESSAGE_NS);
        if (!isShimMessage || !notifyRuntime) return;
        try {
            notifyRuntime(msg, (resp: any) => {
                try {
                    worker.postMessage(resp);
                } catch (error) {
                    console.error(
                        `[extensions] Failed to reply to background worker for ${extId}: ${errorText(error)}`
                    );
                }
            });
        } catch (error) {
            console.error(
                `[extensions] Background worker message handler for ${extId} failed: ${errorText(error)}`
            );
        }
    };

    try {
        worker.onmessage = onWorkerMessage as any;
    } catch {
        // Some Worker-like objects are read-only; the listener below covers them.
    }
    if (typeof worker.addEventListener === "function") {
        try {
            worker.addEventListener("message", onWorkerMessage as any);
        } catch {
            // The `onmessage` assignment above covers this worker.
        }
    }

    const onWorkerError = (event: any): void => {
        if (terminated) return;
        const detail =
            event && typeof event === "object" && typeof event.message === "string" && event.message
                ? event.message
                : errorText(event);
        console.error(`[extensions] Background worker for ${extId} error: ${detail}`);
        terminate();
    };

    try {
        worker.onerror = onWorkerError as any;
    } catch {
        // Best effort; the `error` listener below covers read-only workers.
    }
    if (typeof worker.addEventListener === "function") {
        try {
            worker.addEventListener("error", onWorkerError as any);
        } catch {
            // The `onerror` assignment above covers this worker.
        }
    }

    try {
        worker.postMessage(makeExtMessage(extId, "ready"));
    } catch (error) {
        console.error(
            `[extensions] Failed to signal readiness to background worker for ${extId}: ${errorText(error)}`
        );
    }

    const handle: BackgroundWorkerHandle = {
        extId,
        worker,
        post: (payload: unknown): void => {
            worker.postMessage(payload as any);
        },
        terminate,
        onMessage: (cb: (msg: any) => void): void => {
            listeners.add(cb);
        }
    };
    // The extension host delivers runtime messages through `postMessage()`
    // when the handle provides one; alias it to the same passthrough as post.
    (handle as any).postMessage = (payload: unknown): void => {
        worker.postMessage(payload as any);
    };

    return handle;
}
