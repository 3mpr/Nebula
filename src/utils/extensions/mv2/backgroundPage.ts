import { getExtensionFileText } from "../store";
import { backgroundPageShimSource } from "./backgroundPageShim";

/**
 * Marker identifying the synthetic MV2 background-page document. It is
 * embedded in an HTML comment in the iframe `srcdoc`, so the generated
 * document can be recognized as an extension background page.
 */
export const MV2_BACKGROUND_PAGE_DOCUMENT = "superfission-mv2-background";

export interface BackgroundPageHandle {
    extId: string;
    postMessage(msg: unknown): void;
    terminate(): void;
    onMessage: (cb: (msg: any) => void) => void;
}

function escapeClosingScriptTag(text: string): string {
    return text
        .replace(/<\/script/gi, "<\\/script>")
        .replace(/<!--/g, "<\\!--");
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
 * Start an MV2 extension's background page (`background.scripts`) inside a
 * hidden sandboxed iframe.
 *
 * The iframe document is built as `srcdoc`: a marker comment, the
 * `chrome.*` background-page shim (`backgroundPageShimSource`) first, then
 * each declared background script inlined in manifest order. Messages from
 * the frame addressed to the `superfission-ext` bridge are forwarded to
 * `runtime.onMessage`, whose reply callback posts back into the frame;
 * `onMessage` subscribers on the returned handle receive every message the
 * frame sends. Returns `null` when the extension declares no background
 * scripts, a script cannot be read, or the iframe cannot be created.
 */
export async function startBackgroundPage(
    ext: { id: string; manifest: any },
    runtime: { onMessage: (extId: string, msg: any, reply: (r: any) => void) => void }
): Promise<BackgroundPageHandle | null> {
    let cleanup: (() => void) | null = null;
    try {
        if (!ext || typeof ext.id !== "string" || !ext.id) return null;

        const scripts: unknown = ext.manifest?.background?.scripts;
        if (!Array.isArray(scripts) || scripts.length === 0) return null;

        const scriptTexts: string[] = [];
        for (const scriptPath of scripts) {
            let text: string | null;
            try {
                text = await getExtensionFileText(ext.id, scriptPath as string);
            } catch (error) {
                console.error(
                    `[extensions] Failed to load MV2 background script "${String(scriptPath)}" for ${ext.id}: ${errorText(error)}`
                );
                return null;
            }
            if (typeof text !== "string") {
                console.error(
                    `[extensions] MV2 background script not found for ${ext.id}: ${String(scriptPath)}`
                );
                return null;
            }
            scriptTexts.push(text);
        }

        let shimSource: string;
        try {
            const rawShim: unknown = backgroundPageShimSource(ext.id);
            shimSource = typeof rawShim === "string" ? rawShim : String(rawShim ?? "");
        } catch (error) {
            console.error(
                `[extensions] Failed to load MV2 background page shim for ${ext.id}: ${errorText(error)}`
            );
            return null;
        }

        if (
            typeof document === "undefined" ||
            !document.body ||
            typeof document.createElement !== "function"
        ) {
            return null;
        }

        const srcdoc = [
            "<!doctype html>",
            "<html>",
            "<head>",
            `<!-- ${MV2_BACKGROUND_PAGE_DOCUMENT} -->`,
            `<meta http-equiv="Content-Security-Policy" content="script-src 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'">`,
            "</head>",
            "<body>",
            `<script>${escapeClosingScriptTag(shimSource)}</script>`,
            ...scriptTexts.map((text) => `<script>${escapeClosingScriptTag(text)}</script>`),
            "</body>",
            "</html>"
        ].join("\n");

        const iframe = document.createElement("iframe");
        iframe.setAttribute("sandbox", "allow-scripts");
        iframe.sandbox = "allow-scripts";
        iframe.title = "Superfission extension background";
        iframe.setAttribute("title", "Superfission extension background");
        iframe.style.display = "none";
        iframe.srcdoc = srcdoc;
        iframe.setAttribute("srcdoc", srcdoc);

        const listeners = new Set<(msg: any) => void>();
        const queuedMessages: unknown[] = [];
        let terminated = false;

        const postToFrame = (msg: unknown): void => {
            if (terminated) return;
            let target: Window | null = null;
            try {
                target = iframe.contentWindow;
            } catch {
                queuedMessages.push(msg);
                return;
            }
            if (!target) {
                queuedMessages.push(msg);
                return;
            }
            try {
                target.postMessage(msg as any, "*");
            } catch {
                queuedMessages.push(msg);
            }
        };

        const flushQueuedMessages = (): void => {
            while (!terminated && queuedMessages.length > 0) {
                let target: Window | null = null;
                try {
                    target = iframe.contentWindow;
                } catch {
                    return;
                }
                if (!target) return;
                try {
                    target.postMessage(queuedMessages[0] as any, "*");
                } catch {
                    return;
                }
                queuedMessages.shift();
            }
        };

        const onIframeLoad = (): void => {
            flushQueuedMessages();
        };

        const onWindowMessage = (event: MessageEvent): void => {
            if (terminated) return;
            try {
                let target: Window | null = null;
                try {
                    target = iframe.contentWindow;
                } catch {
                    return;
                }
                if (!target || !event || event.source !== target) return;
                if (event.isTrusted === false) return;

                const data: any = event.data;

                for (const listener of Array.from(listeners)) {
                    try {
                        listener(data);
                    } catch (error) {
                        console.error(
                            `[extensions] MV2 background page message listener for ${ext.id} failed: ${errorText(error)}`
                        );
                    }
                }

                if (!data || typeof data !== "object" || data.ns !== "superfission-ext") return;
                if (typeof runtime?.onMessage !== "function") return;
                try {
                    runtime.onMessage(ext.id, data, (reply: any) => postToFrame(reply));
                } catch (error) {
                    console.error(
                        `[extensions] MV2 background page message handler for ${ext.id} failed: ${errorText(error)}`
                    );
                }
            } catch {
                // A malformed message event must not break the host page.
            }
        };

        const terminate = (): void => {
            if (terminated) return;
            terminated = true;
            listeners.clear();
            queuedMessages.length = 0;
            try {
                window.removeEventListener("message", onWindowMessage);
            } catch {
                // Best effort; the iframe removal below still runs.
            }
            try {
                if (typeof iframe.removeEventListener === "function") {
                    iframe.removeEventListener("load", onIframeLoad);
                }
            } catch {
                // Best effort; the iframe removal below still runs.
            }
            try {
                iframe.onload = null;
            } catch {
                // Best effort; the iframe removal below still runs.
            }
            try {
                iframe.remove();
                return;
            } catch {
                // Fall through to the removeChild fallback below.
            }
            try {
                document.body?.removeChild(iframe);
            } catch {
                // Best effort; termination must not block shutdown.
            }
        };
        cleanup = terminate;

        const handle: BackgroundPageHandle = {
            extId: ext.id,
            postMessage: (msg: unknown): void => {
                postToFrame(msg);
            },
            terminate,
            onMessage: (cb: (msg: any) => void): void => {
                if (!terminated && typeof cb === "function") listeners.add(cb);
            }
        };

        window.addEventListener("message", onWindowMessage);
        try {
            iframe.addEventListener("load", onIframeLoad);
        } catch {
            try {
                iframe.onload = onIframeLoad;
            } catch {
                // The window message listener above still covers the frame.
            }
        }

        document.body.appendChild(iframe);

        return handle;
    } catch (error) {
        try {
            cleanup?.();
        } catch {
            // Best effort cleanup; the failure is logged below.
        }
        console.error(
            `[extensions] Failed to start MV2 background page for ${ext?.id ?? "unknown"}: ${errorText(error)}`
        );
        return null;
    }
}
