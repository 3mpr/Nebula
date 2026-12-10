import { contentScriptShimSource } from "./contentShim";
import {
    POPUP_CSP,
    escapeClosingTag,
    extensionShimResources,
    inlineLocalAssets,
    insertAtDocumentHead,
    revokeExtensionPopupBlobUrls
} from "./popup";
import { getExtensionFile, getExtensionFileText } from "./store";
import type { InstalledExtension } from "./types";

/** Options for {@link extensionOptionsHtml} / {@link renderExtensionOptions}. */
export interface ExtensionOptionsOptions {
    /** Blob source for media/CSS asset rewriting; defaults to the store. */
    getFileBlob?: (path: string) => Promise<Blob | null>;
    /** Called with every blob: URL created while inlining (for revocation). */
    onBlobUrl?: (url: string, path: string) => void;
    /** Passed through to the privileged content shim, when supported. */
    resources?: unknown;
    /** Passed through to the privileged content shim, when supported. */
    i18n?: unknown;
    /** Manifest override passed through to the content shim. */
    manifest?: unknown;
    /** Localize the iframe title; falls back to the raw name. */
    localize?: (value: string) => string;
}

export type RenderExtensionOptionsOptions = ExtensionOptionsOptions;

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/**
 * Normalize a package-relative path: trims, strips any query/fragment,
 * converts backslashes, decodes percent-escapes (tolerantly), and resolves
 * `.`/`..` against a stack clamped at the root.
 */
function normalizePath(path: string): string {
    const clean =
        String(path ?? "")
            .trim()
            .replace(/\\/g, "/")
            .split(/[?#]/)[0] ?? "";
    const segments: string[] = [];
    for (const raw of clean.split("/")) {
        if (raw === "" || raw === ".") continue;
        const segment = safeDecode(raw);
        if (segment === "" || segment === ".") continue;
        if (segment === "..") {
            segments.pop();
            continue;
        }
        segments.push(segment);
    }
    return segments.join("/");
}

function pathCandidates(...paths: Array<string | null | undefined>): string[] {
    const candidates: string[] = [];
    for (const path of paths) {
        if (typeof path !== "string") continue;
        const trimmed = path.trim();
        if (!trimmed) continue;
        if (!candidates.includes(trimmed)) candidates.push(trimmed);
        const normalized = normalizePath(trimmed);
        if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
    }
    return candidates;
}

function directoryOfPath(path: string): string {
    const parts = normalizePath(path)
        .split("/")
        .filter((segment) => segment !== "");
    parts.pop();
    return parts.join("/");
}

/**
 * The extension's options page per its manifest: `options_ui` wins (with
 * its `open_in_tab` flag); the legacy `options_page` opens in a tab
 * (Chrome semantics). Returns null when neither is declared.
 */
export function resolveOptionsPage(
    ext: InstalledExtension
): { page: string; openInTab: boolean } | null {
    if (!ext || typeof ext !== "object") return null;
    const manifest = ext.manifest;
    if (!manifest || typeof manifest !== "object") return null;

    const optionsUi = manifest.options_ui;
    if (
        optionsUi &&
        typeof optionsUi === "object" &&
        typeof optionsUi.page === "string" &&
        optionsUi.page.trim()
    ) {
        return { page: optionsUi.page.trim(), openInTab: Boolean(optionsUi.open_in_tab) };
    }
    if (typeof manifest.options_page === "string" && manifest.options_page.trim()) {
        return { page: manifest.options_page.trim(), openInTab: true };
    }
    return null;
}

async function resolveShimSource(
    extId: string,
    manifest?: unknown,
    opts?: ExtensionOptionsOptions,
    pageDir = ""
): Promise<string> {
    const raw: unknown = contentScriptShimSource;
    const resources = await extensionShimResources(extId, opts?.resources, opts?.onBlobUrl);
    const shimOpts = {
        manifest: manifest ?? opts?.manifest,
        i18n: opts?.i18n,
        resources,
        pageDir,
        privileged: true
    };
    try {
        if (typeof raw === "function") {
            try {
                // The factory may accept a privileged-options second
                // argument; older factories simply ignore it.
                const value = (raw as (id: string, options?: unknown) => unknown)(extId, shimOpts);
                return value == null ? "" : String(value);
            } catch {
                return String((raw as (id: string) => unknown)(extId) ?? "");
            }
        }
        if (typeof raw === "string") return raw;
        if (raw && typeof raw === "object") {
            const source = (raw as { source?: unknown }).source;
            if (typeof source === "string") return source;
            const code = (raw as { code?: unknown }).code;
            if (typeof code === "string") return code;
        }
    } catch {
        return "";
    }
    return "";
}

function injectShim(html: string, shimSource: string): string {
    // inlineLocalAssets strips author CSP metas; replace them with the
    // popup CSP (first <head> child) ahead of the privileged shim, exactly
    // like renderExtensionPopup — otherwise options pages ship CSP-less.
    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${POPUP_CSP}">`;
    if (!shimSource) {
        if (typeof DOMParser !== "undefined") {
            try {
                const doc = new DOMParser().parseFromString(html, "text/html");
                let head = doc.head;
                if (!head) {
                    head = doc.createElement("head");
                    if (doc.documentElement.firstChild) {
                        doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
                    } else {
                        doc.documentElement.appendChild(head);
                    }
                }
                const meta = doc.createElement("meta");
                meta.setAttribute("http-equiv", "Content-Security-Policy");
                meta.setAttribute("content", POPUP_CSP);
                head.insertBefore(meta, head.firstChild);
                return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
            } catch {
                // fall through to the textual insertion below
            }
        }
        return insertAtDocumentHead(html, cspMeta);
    }
    const escaped = escapeClosingTag(shimSource, "script");

    if (typeof DOMParser !== "undefined") {
        try {
            const doc = new DOMParser().parseFromString(html, "text/html");
            let head = doc.head;
            if (!head) {
                head = doc.createElement("head");
                if (doc.documentElement.firstChild) {
                    doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
                } else {
                    doc.documentElement.appendChild(head);
                }
            }
            const meta = doc.createElement("meta");
            meta.setAttribute("http-equiv", "Content-Security-Policy");
            meta.setAttribute("content", POPUP_CSP);
            head.insertBefore(meta, head.firstChild);
            const script = doc.createElement("script");
            script.textContent = escaped;
            head.insertBefore(script, meta.nextSibling);
            return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
        } catch {
            // fall through to the textual insertion below
        }
    }

    const combined = cspMeta + `<script>${escaped}</script>`;
    return insertAtDocumentHead(html, combined);
}

/**
 * Loads an extension's options page HTML with its local scripts, styles,
 * and media inlined (see `inlineLocalAssets` in popup.ts) and the
 * `chrome.*` content-script shim injected as the first `<head>` script.
 * Resolves `manifest.options_ui.page` (carrying its `open_in_tab` flag)
 * or the legacy `manifest.options_page` (`openInTab: true`). Returns null
 * when the extension declares no options page or the file is missing from
 * the store (logged with `console.error`).
 */
export async function extensionOptionsHtml(
    ext: InstalledExtension,
    opts?: ExtensionOptionsOptions
): Promise<{ html: string; openInTab: boolean } | null> {
    let pageForLog = "";
    try {
        const resolved = resolveOptionsPage(ext);
        if (!resolved) return null;
        if (!ext || typeof ext.id !== "string" || !ext.id) return null;

        const page = resolved.page;
        pageForLog = page;
        const candidates = pathCandidates(page);

        let text: string | null = null;
        for (const candidate of candidates) {
            try {
                const read = await getExtensionFileText(ext.id, candidate);
                if (typeof read === "string") {
                    text = read;
                    break;
                }
                if (read !== null && read !== undefined) {
                    text = String(read);
                    break;
                }
            } catch {
                // try the next candidate / blob read below
            }
        }
        if (text === null) {
            for (const candidate of candidates) {
                try {
                    const blob = await getExtensionFile(ext.id, candidate);
                    if (blob) {
                        text = await blob.text();
                        break;
                    }
                } catch {
                    // treated as missing
                }
            }
        }
        if (text === null || text === undefined) {
            console.error(`[extensions] Extension options page not found for ${ext.id}: ${page}`);
            return null;
        }
        if (!String(text).trim()) {
            console.error(`[extensions] Extension options page is empty for ${ext.id}: ${page}`);
            return null;
        }

        const pageDir = directoryOfPath(page);
        const loadText = async (resolvedPath: string): Promise<string | null> => {
            for (const candidate of pathCandidates(resolvedPath)) {
                try {
                    const read = await getExtensionFileText(ext.id, candidate);
                    if (typeof read === "string") return read;
                    if (read !== null && read !== undefined) return String(read);
                } catch {
                    // fall through to the blob read
                }
                try {
                    const blob = await getExtensionFile(ext.id, candidate);
                    if (blob) return await blob.text();
                } catch {
                    // treated as missing
                }
            }
            console.warn(ext.id, resolvedPath);
            return null;
        };
        const loadBlobUrl = async (resolvedPath: string): Promise<string | null> => {
            let blobOrUrl: unknown = null;
            try {
                blobOrUrl = opts?.getFileBlob
                    ? await opts.getFileBlob(resolvedPath)
                    : await getExtensionFile(ext.id, resolvedPath);
            } catch {
                blobOrUrl = null;
            }
            if (typeof blobOrUrl === "string") {
                if (blobOrUrl) return blobOrUrl;
                console.warn(ext.id, resolvedPath);
                return null;
            }
            const blob = blobOrUrl as Blob | null;
            if (!blob) {
                console.warn(ext.id, resolvedPath);
                return null;
            }
            if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
                console.warn(ext.id, resolvedPath);
                return null;
            }
            try {
                const url = URL.createObjectURL(blob);
                try {
                    opts?.onBlobUrl?.(url, resolvedPath);
                } catch {
                    // tracking is best-effort
                }
                return url;
            } catch {
                console.warn(ext.id, resolvedPath);
                return null;
            }
        };

        const inlined = await inlineLocalAssets(
            String(text),
            pageDir,
            loadText,
            loadBlobUrl,
            pageDir
        );
        return {
            html: injectShim(
                inlined,
                await resolveShimSource(ext.id, ext.manifest, opts, pageDir)
            ),
            openInTab: resolved.openInTab
        };
    } catch (error) {
        try {
            console.error(
                `[extensions] Failed to load extension options page for ${ext?.id ?? "unknown"}${pageForLog ? `: ${pageForLog}` : ""}: ${String(error)}`
            );
        } catch {
            // logging must not break the caller
        }
        return null;
    }
}

function clearContainer(container: HTMLElement): void {
    try {
        container.innerHTML = "";
    } catch {
        // a non-DOM container may reject innerHTML; child removal below still runs
    }
    const candidate = container as unknown as {
        firstChild?: unknown;
        removeChild?: (child: unknown) => unknown;
    };
    let guard = 0;
    while (candidate.firstChild && guard < 100) {
        guard += 1;
        try {
            if (typeof candidate.removeChild !== "function") break;
            candidate.removeChild(candidate.firstChild);
        } catch {
            break;
        }
    }
}

/**
 * Renders an extension's options page into `container` as a sandboxed iframe
 * (`allow-scripts allow-forms allow-popups allow-modals allow-downloads`) whose `srcdoc` is the shim-injected,
 * asset-inlined options HTML. The container is cleared before the iframe is
 * appended. Returns false when the extension has no (readable) options
 * page or no iframe can be created/appended. When the manifest asks to
 * open in a tab (`openInTab`), the page is still rendered embedded here;
 * tab routing is the caller's job via {@link resolveOptionsPage}. Blob
 * URLs created while inlining are attached to the iframe as `__sfBlobUrls`.
 */
export async function renderExtensionOptions(
    container: HTMLElement,
    ext: InstalledExtension,
    opts?: ExtensionOptionsOptions
): Promise<boolean> {
    const blobUrls: string[] = [];
    try {
        if (!container || typeof container.appendChild !== "function") return false;

        const ownerDoc = (container as { ownerDocument?: Document }).ownerDocument;
        const fallbackDoc = (globalThis as { document?: Document }).document;
        const doc = ownerDoc ?? fallbackDoc;
        const createElement = doc?.createElement
            ? (tag: string) => doc.createElement(tag)
            : typeof (container as { createElement?: unknown }).createElement === "function"
              ? (tag: string) => (container as unknown as Document).createElement(tag)
              : null;
        if (!createElement) return false;

        const resolved = await extensionOptionsHtml(ext, {
            ...opts,
            onBlobUrl: (url, path) => {
                blobUrls.push(url);
                try {
                    opts?.onBlobUrl?.(url, path);
                } catch {
                    // caller tracking is best-effort
                }
            }
        });
        if (!resolved) {
            revokeExtensionPopupBlobUrls(blobUrls);
            return false;
        }

        const iframe = createElement("iframe") as HTMLIFrameElement;
        try {
            (iframe as unknown as Record<string, unknown>).__sfBlobUrls = blobUrls;
        } catch {
            // attachment is best-effort; URLs simply leak on iframe removal
        }
        try {
            iframe.setAttribute(
                "sandbox",
                "allow-scripts allow-forms allow-popups allow-modals allow-downloads"
            );
        } catch {
            // Fall through to the property assignment below.
        }
        try {
            (iframe as unknown as { sandbox?: string }).sandbox =
                "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
        } catch {
            // The sandbox attribute above is authoritative where the
            // property is read-only.
        }

        let title: string =
            (typeof ext?.name === "string" && ext.name) ||
            (typeof ext?.manifest?.name === "string" && ext.manifest.name) ||
            "Extension options";
        if (opts?.localize) {
            try {
                const localized = opts.localize(title);
                if (typeof localized === "string") title = localized;
            } catch {
                // fall back to the raw title
            }
        }
        if (title) {
            try {
                iframe.title = title;
            } catch {
                // title attribute below still applies it
            }
            try {
                iframe.setAttribute("title", title);
            } catch {
                // non-fatal
            }
        }

        try {
            iframe.style.width = "100%";
        } catch {
            // cosmetic sizing only
        }
        try {
            iframe.style.height = "100%";
        } catch {
            // cosmetic sizing only
        }

        try {
            iframe.srcdoc = resolved.html;
        } catch {
            try {
                iframe.setAttribute("srcdoc", resolved.html);
            } catch {
                // srcdoc cannot be applied to this iframe object
            }
        }

        clearContainer(container);
        container.appendChild(iframe);
        return true;
    } catch {
        revokeExtensionPopupBlobUrls(blobUrls);
        return false;
    }
}
