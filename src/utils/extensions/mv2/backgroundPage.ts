import { inlineLocalAssets } from "../popup";
import { getExtensionFileText, normalizeExtPath } from "../store";
import { backgroundPageShimSource } from "./backgroundPageShim";
import { extensionPageCsp, parseExtensionCsp } from "./csp";

/**
 * Marker identifying the synthetic MV2 background-page document. It is
 * embedded in an HTML comment in the iframe `srcdoc`, so the generated
 * document can be recognized as an extension background page.
 */
export const MV2_BACKGROUND_PAGE_DOCUMENT = "superfission-mv2-background";

const SANDBOX_ATTRS = "allow-scripts allow-modals allow-forms allow-popups allow-downloads";
const EXT_MESSAGE_NS = "superfission-ext";

export interface BackgroundPageHandle {
    extId: string;
    postMessage(msg: unknown): void;
    terminate(): void;
    onMessage: (cb: (msg: any) => void) => void;
}

/**
 * Extra wiring for {@link startBackgroundPage}. Every field is optional and
 * may instead be supplied on the `ext` or `runtime` objects (the host
 * historically passes `getFileText` & friends on the extension-like
 * object); the third argument takes precedence.
 *
 * `getFileText` (alias `getExtensionFileText` / `readFile` / `getFile`) is
 * called either as `read(extId, path)` or as `read(path)` — the starter
 * tries both conventions. `i18n` is passed through to the shim factory
 * (`{ messages, uiLanguage }` per the MV3 shim shape; when omitted, a
 * `_locales/<default_locale>/messages.json` catalog is loaded from the
 * extension package if the manifest declares `default_locale`).
 * `resources` is a `path -> text` map handed to the shim for
 * `runtime.getURL()` / `fetch`. `onError` receives the message string of
 * every `{ kind: '__error' }` envelope the frame reports (window `error` /
 * `unhandledrejection` inside the background page).
 */
export type BackgroundPageReadFile =
    | ((extId: string, path: string) => Promise<string | null>)
    | ((path: string) => Promise<string | null>);

export interface BackgroundPageOptions {
    getFileText?: BackgroundPageReadFile;
    getExtensionFileText?: BackgroundPageReadFile;
    readFile?: BackgroundPageReadFile;
    getFile?: BackgroundPageReadFile;
    i18n?: unknown;
    catalogs?: unknown;
    manifest?: any;
    resources?: Record<string, string>;
    onError?: (message: string) => void;
}

export interface BackgroundPageRuntime {
    onMessage?: (extId: string, msg: any, reply: (r: any) => void) => void;
    onmessage?: (extId: string, msg: any, reply: (r: any) => void) => void;
    onError?: (message: string) => void;
    [key: string]: any;
}

function escapeClosingScriptTag(text: string): string {
    return text.replace(/<\/script/gi, "<\\/script>").replace(/<!--/g, "<\\!--");
}

function escapeHtmlAttr(text: string): string {
    return text
        .replace(/&/g, "&amp;")
        .replace(/"/g, "&quot;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;");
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

function isRecord(value: unknown): value is Record<string, any> {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Package-relative candidates for a manifest/reference path, as-written first. */
function pathCandidates(rawPath: string): string[] {
    const candidates: string[] = [];
    const push = (candidate: string): void => {
        const clean = candidate.trim();
        if (clean && !candidates.includes(clean)) candidates.push(clean);
    };
    push(rawPath);
    try {
        push(normalizeExtPath(rawPath));
    } catch {
        // fall through with the as-written candidate only
    }
    push(rawPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\//, ""));
    push(rawPath.replace(/\\/g, "/").replace(/^\//, ""));
    return candidates;
}

function pageDirectory(normalizedPagePath: string): string {
    const slash = normalizedPagePath.lastIndexOf("/");
    return slash === -1 ? "" : normalizedPagePath.slice(0, slash);
}

function stripTokenQuotes(token: string): string {
    return token.replace(/^['"]|['"]$/g, "");
}

function manifestAllowsEval(manifest: any): boolean {
    try {
        const pageCsp = extensionPageCsp(manifest);
        if (pageCsp !== undefined) {
            return pageCsp
                .split(/\s+/)
                .filter(Boolean)
                .some((token) => {
                    const clean = stripTokenQuotes(token);
                    return clean === "unsafe-eval" || clean === "wasm-unsafe-eval";
                });
        }
        const directives = parseExtensionCsp(manifest?.content_security_policy).directives;
        for (const name of ["script-src", "script-src-elem", "script-src-attr", "default-src"]) {
            const tokens = directives[name] ?? [];
            if (
                tokens.some((token) => {
                    const clean = stripTokenQuotes(String(token));
                    return clean === "unsafe-eval" || clean === "wasm-unsafe-eval";
                })
            ) {
                return true;
            }
        }
    } catch {
        return false;
    }
    return false;
}

function buildCspMeta(manifest: any): string {
    const evalPart = manifestAllowsEval(manifest) ? " 'unsafe-eval'" : "";
    const content =
        `script-src 'unsafe-inline'${evalPart} 'self' blob:; ` +
        "object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; " +
        "worker-src blob:; img-src * data: blob:; connect-src * data: blob:; " +
        "style-src 'unsafe-inline' *";
    return `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(content)}">`;
}

function sanitizeResources(input: unknown): Record<string, string> | undefined {
    if (!isRecord(input)) return undefined;
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(input)) {
        if (typeof value === "string") out[key] = value;
        else if (typeof value === "number" || typeof value === "boolean") out[key] = String(value);
    }
    return out;
}

function missingScriptPlaceholder(extId: string, scriptPath: string): string {
    const label = scriptPath
        .replace(/[\r\n]+/g, " ")
        .replace(/<\//g, "<\\/")
        .replace(/<!--/g, "<\\!--");
    return `<script>/* superfission-mv2-background: missing or empty background script ${JSON.stringify(
        label
    )} for extension ${JSON.stringify(extId)} */</script>`;
}

function errorMessageOf(data: any): string {
    const candidates: unknown[] = [
        data?.message,
        isRecord(data?.payload) ? data.payload.message : undefined,
        isRecord(data?.payload) ? data.payload.error : undefined,
        typeof data?.payload === "string" ? data.payload : undefined,
        typeof data?.error === "string" ? data.error : undefined,
        isRecord(data?.error) ? data.error.message : undefined
    ];
    for (const candidate of candidates) {
        if (typeof candidate === "string" && candidate) return candidate;
        if (candidate !== null && candidate !== undefined && typeof candidate !== "object") {
            return String(candidate);
        }
    }
    return "Unknown background page error";
}

async function invokeRead(
    fn: (...args: any[]) => any,
    extId: string,
    path: string
): Promise<string | null> {
    const attempts: Array<(p: string) => any> =
        fn.length === 1 ? [(p) => fn(p), (p) => fn(extId, p)] : [(p) => fn(extId, p), (p) => fn(p)];
    for (const attempt of attempts) {
        try {
            const result = await attempt(path);
            if (typeof result === "string") return result;
            if (result && typeof (result as any).text === "function") {
                return await (result as any).text();
            }
            if (result !== null && result !== undefined) return String(result);
        } catch {
            // try the other calling convention
        }
    }
    return null;
}

/**
 * Wrap a fragment (no `<html>`) in the same doctype skeleton used for the
 * scripts-mode synthetic document, or inject the shim (+ CSP meta + marker
 * comment) as the first thing in `<head>` of a full document.
 */
function buildPageDocument(inlinedHtml: string, shimSource: string, manifest: any): string {
    const shimTag = `<script>${escapeClosingScriptTag(shimSource)}</script>`;
    const cspMeta = buildCspMeta(manifest);
    const marker = `<!-- ${MV2_BACKGROUND_PAGE_DOCUMENT} -->`;

    if (/<html\b/i.test(inlinedHtml)) {
        const headInjection = `${marker}\n${cspMeta}\n${shimTag}\n`;
        const headOpen = /<head\b[^>]*>/i.exec(inlinedHtml);
        if (headOpen) {
            const at = headOpen.index + headOpen[0].length;
            return `${inlinedHtml.slice(0, at)}\n${headInjection}${inlinedHtml.slice(at)}`;
        }
        const htmlOpen = /<html\b[^>]*>/i.exec(inlinedHtml);
        if (htmlOpen) {
            const at = htmlOpen.index + htmlOpen[0].length;
            return `${inlinedHtml.slice(0, at)}\n<head>\n${headInjection}</head>${inlinedHtml.slice(at)}`;
        }
    }

    const inner = inlinedHtml.replace(/^\s*<!doctype[^>]*>\s*/i, "");
    return [
        "<!doctype html>",
        "<html>",
        "<head>",
        marker,
        cspMeta,
        shimTag,
        "</head>",
        "<body>",
        inner,
        "</body>",
        "</html>"
    ].join("\n");
}

/**
 * Start an MV2 extension's background context inside a hidden sandboxed
 * iframe.
 *
 * Two manifest shapes are supported:
 *
 * - `background.page` (string): the HTML page is loaded from the package,
 *   its local scripts/stylesheets are inlined (document order preserved,
 *   including inline scripts and `type="module"` bodies — relative imports
 *   inside module code are left as-is and will not resolve in the srcdoc),
 *   the `chrome.*` shim is injected as the first script in `<head>`, and a
 *   doctype skeleton is prepended when the inlined result is a fragment.
 * - `background.scripts` (array): each file is inlined in manifest order
 *   after the shim in a synthetic document. Files are isolated: a missing
 *   or empty script logs a warning and degrades to a placeholder comment
 *   script, and the remaining scripts still run.
 *
 * Both modes carry the manifest-derived CSP meta (see `buildCspMeta`) and
 * the sandbox flags `allow-scripts allow-modals allow-forms allow-popups
 * allow-downloads` (deliberately no `allow-same-origin`).
 *
 * Messages posted into the frame are gated until the iframe `load` event
 * fires (classic/defer/module scripts have all executed by then), then
 * flushed FIFO. Frame errors reported as `{ kind: '__error', message }`
 * are forwarded to `options.onError` when provided. Returns `null` when
 * the extension declares neither mode, a declared page cannot be read, or
 * the iframe cannot be created.
 */
export async function startBackgroundPage(
    ext: { id: string; manifest: any; [key: string]: any },
    runtime?: BackgroundPageRuntime | ((...args: any[]) => any) | null,
    options?: BackgroundPageOptions
): Promise<BackgroundPageHandle | null> {
    let cleanup: (() => void) | null = null;
    try {
        const extAny: any = ext as any;
        const runtimeAny: any = runtime as any;
        if (!extAny || typeof extAny !== "object") return null;

        const extId = firstNonEmptyString(
            extAny.id,
            extAny.extId,
            extAny.extensionId,
            extAny.extension?.id,
            extAny.record?.id
        );
        if (!extId) return null;

        const manifest: any =
            extAny.manifest ??
            options?.manifest ??
            extAny.record?.manifest ??
            extAny.extension?.manifest ??
            {};
        const background: Record<string, any> = isRecord(manifest?.background)
            ? manifest.background
            : {};

        const pageRaw: unknown =
            typeof background.page === "string" && background.page.trim()
                ? background.page
                : typeof extAny.background?.page === "string" && extAny.background.page.trim()
                  ? extAny.background.page
                  : typeof extAny.backgroundPage === "string" && extAny.backgroundPage.trim()
                    ? extAny.backgroundPage
                    : null;
        const scriptsRaw: unknown = Array.isArray(background.scripts)
            ? background.scripts
            : Array.isArray(extAny.backgroundScripts)
              ? extAny.backgroundScripts
              : Array.isArray(extAny.scripts)
                ? extAny.scripts
                : Array.isArray(extAny.background?.scripts)
                  ? extAny.background.scripts
                  : null;

        if (pageRaw === null && (!Array.isArray(scriptsRaw) || scriptsRaw.length === 0))
            return null;

        const readFn = firstFunction(
            options?.getFileText,
            options?.getExtensionFileText,
            options?.readFile,
            options?.getFile,
            extAny.getExtensionFileText,
            extAny.getFileText,
            extAny.readFile,
            extAny.getFile,
            runtimeAny?.getExtensionFileText,
            runtimeAny?.getFileText,
            runtimeAny?.readFile
        );

        const readCache = new Map<string, string | null>();
        const readWithCandidates = async (rawPath: unknown): Promise<string | null> => {
            if (typeof rawPath !== "string" || !rawPath.trim()) return null;
            for (const candidate of pathCandidates(rawPath)) {
                if (readCache.has(candidate)) {
                    const cached = readCache.get(candidate) ?? null;
                    if (cached !== null) return cached;
                    continue;
                }
                let text: string | null = null;
                try {
                    text = readFn
                        ? await invokeRead(readFn, extId, candidate)
                        : await getExtensionFileText(extId, candidate);
                } catch {
                    text = null;
                }
                readCache.set(candidate, text);
                if (text !== null) return text;
            }
            return null;
        };

        const onError = firstFunction(options?.onError, extAny.onError, runtimeAny?.onError) as
            | ((message: string) => void)
            | undefined;

        const resources = sanitizeResources(
            options?.resources ?? extAny.resources ?? runtimeAny?.resources
        );

        let i18nParam: unknown =
            options?.i18n ??
            options?.catalogs ??
            extAny.i18n ??
            extAny.catalogs ??
            runtimeAny?.i18n ??
            runtimeAny?.catalogs;
        if (
            (i18nParam === undefined || i18nParam === null) &&
            typeof manifest?.default_locale === "string" &&
            manifest.default_locale.trim()
        ) {
            const locale = manifest.default_locale.trim();
            for (const candidateLocale of [...new Set([locale, "en"])]) {
                const catalogText = await readWithCandidates(
                    `_locales/${candidateLocale}/messages.json`
                );
                if (catalogText === null) continue;
                try {
                    const parsed: unknown = JSON.parse(catalogText);
                    if (isRecord(parsed)) {
                        i18nParam = { messages: parsed, uiLanguage: candidateLocale };
                        break;
                    }
                } catch {
                    // malformed catalog: try the next locale / no catalog
                }
            }
        }

        let shimSource: string;
        try {
            const rawShim: unknown = backgroundPageShimSource(
                extId,
                manifest,
                i18nParam as any,
                resources
            );
            shimSource = typeof rawShim === "string" ? rawShim : String(rawShim ?? "");
        } catch (error) {
            console.error(
                `[extensions] Failed to load MV2 background page shim for ${extId}: ${errorText(error)}`
            );
            return null;
        }
        if (!shimSource) {
            console.error(
                `[extensions] Failed to load MV2 background page shim for ${extId}: empty shim source`
            );
            return null;
        }

        let srcdoc: string;
        if (typeof pageRaw === "string") {
            let rawHtml: string | null = null;
            try {
                rawHtml = await readWithCandidates(pageRaw);
            } catch (error) {
                console.warn(
                    `[extensions] Failed to load MV2 background page "${pageRaw}" for ${extId}: ${errorText(error)}`
                );
            }
            if (typeof rawHtml !== "string") {
                console.error(
                    `[extensions] MV2 background page not found for ${extId}: ${pageRaw}`
                );
                return null;
            }

            let pagePathNorm = pageRaw.trim();
            try {
                pagePathNorm = normalizeExtPath(pageRaw) || pagePathNorm;
            } catch {
                // keep the as-written path
            }
            const pageDir = pageDirectory(pagePathNorm);

            let inlined = rawHtml;
            try {
                inlined = await inlineLocalAssets(rawHtml, pageDir, async (resolved: string) => {
                    try {
                        return await readWithCandidates(resolved);
                    } catch {
                        return null;
                    }
                });
                if (typeof inlined !== "string") inlined = String(inlined ?? "");
            } catch (error) {
                console.warn(
                    `[extensions] Failed to inline MV2 background page assets for ${extId}: ${errorText(error)}`
                );
                inlined = rawHtml;
            }

            srcdoc = buildPageDocument(inlined, shimSource, manifest);
        } else {
            const scripts = scriptsRaw as unknown[];
            const bodies: string[] = [];
            for (const entry of scripts) {
                const label = typeof entry === "string" ? entry : String(entry);
                let text: string | null = null;
                if (typeof entry === "string") {
                    try {
                        text = await readWithCandidates(entry);
                    } catch (error) {
                        console.warn(
                            `[extensions] Failed to load MV2 background script "${label}" for ${extId}: ${errorText(error)}`
                        );
                        text = null;
                    }
                }
                if (typeof text !== "string" || !text.trim()) {
                    console.warn(
                        `[extensions] MV2 background script missing or empty for ${extId}: ${label} (continuing with remaining scripts)`
                    );
                    bodies.push(missingScriptPlaceholder(extId, label));
                    continue;
                }
                bodies.push(`<script>${escapeClosingScriptTag(text)}</script>`);
            }

            srcdoc = [
                "<!doctype html>",
                "<html>",
                "<head>",
                `<!-- ${MV2_BACKGROUND_PAGE_DOCUMENT} -->`,
                buildCspMeta(manifest),
                "</head>",
                "<body>",
                `<script>${escapeClosingScriptTag(shimSource)}</script>`,
                ...bodies,
                "</body>",
                "</html>"
            ].join("\n");
        }

        if (
            typeof document === "undefined" ||
            !document.body ||
            typeof document.createElement !== "function"
        ) {
            return null;
        }

        const iframe = document.createElement("iframe");
        iframe.setAttribute("sandbox", SANDBOX_ATTRS);
        iframe.sandbox = SANDBOX_ATTRS;
        iframe.title = "Superfission extension background";
        iframe.setAttribute("title", "Superfission extension background");
        iframe.style.display = "none";
        iframe.srcdoc = srcdoc;
        iframe.setAttribute("srcdoc", srcdoc);

        const listeners = new Set<(msg: any) => void>();
        const queuedMessages: unknown[] = [];
        let loaded = false;
        let terminated = false;

        const postToFrame = (msg: unknown): void => {
            if (terminated) return;
            if (!loaded) {
                queuedMessages.push(msg);
                return;
            }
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
            loaded = true;
            flushQueuedMessages();
        };

        const notifyRuntime: ((msg: any, reply: (r: any) => void) => void) | undefined = (() => {
            if (runtimeAny && typeof runtimeAny.onMessage === "function") {
                return (msg, reply) => runtimeAny.onMessage(extId, msg, reply);
            }
            if (runtimeAny && typeof runtimeAny.onmessage === "function") {
                return (msg, reply) => runtimeAny.onmessage(extId, msg, reply);
            }
            if (typeof runtime === "function") {
                return (msg, reply) => (runtime as any)(extId, msg, reply);
            }
            if (typeof extAny.onMessage === "function") {
                return (msg, reply) => extAny.onMessage(msg, reply);
            }
            if (typeof extAny.onmessage === "function") {
                return (msg, reply) => extAny.onmessage(msg, reply);
            }
            return undefined;
        })();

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
                            `[extensions] MV2 background page message listener for ${extId} failed: ${errorText(error)}`
                        );
                    }
                }

                if (
                    data &&
                    typeof data === "object" &&
                    (data.kind === "__error" || data.type === "__error")
                ) {
                    const message = errorMessageOf(data);
                    if (onError) {
                        try {
                            onError(message);
                        } catch (error) {
                            console.error(
                                `[extensions] MV2 background page onError handler for ${extId} failed: ${errorText(error)}`
                            );
                        }
                    } else {
                        console.error(
                            `[extensions] MV2 background page error for ${extId}: ${message}`
                        );
                    }
                    return;
                }

                if (!data || typeof data !== "object") return;
                if (data.ns !== undefined && data.ns !== null && data.ns !== EXT_MESSAGE_NS) {
                    return;
                }
                if (!notifyRuntime) return;
                try {
                    notifyRuntime(data, (reply: any) => postToFrame(reply));
                } catch (error) {
                    console.error(
                        `[extensions] MV2 background page message handler for ${extId} failed: ${errorText(error)}`
                    );
                }
            } catch {
                // A malformed message event must not break the host page.
            }
        };

        const terminate = (): void => {
            if (terminated) return;
            terminated = true;
            loaded = false;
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
            extId,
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
