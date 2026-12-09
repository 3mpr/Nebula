import { contentScriptShimSource } from "./contentShim";
import { getExtensionFileText } from "./store";
import type { InstalledExtension } from "./types";

function normalizePath(path: string): string {
    return path
        .replace(/\\/g, "/")
        .split("/")
        .filter((segment) => segment !== "" && segment !== ".")
        .join("/");
}

function resolveOptionsPage(ext: InstalledExtension): { page: string; openInTab: boolean } | null {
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
        return { page: optionsUi.page, openInTab: Boolean(optionsUi.open_in_tab) };
    }
    if (typeof manifest.options_page === "string" && manifest.options_page.trim()) {
        return { page: manifest.options_page, openInTab: false };
    }
    return null;
}

function resolveShimSource(extId: string): string {
    const raw: unknown = contentScriptShimSource;
    try {
        if (typeof raw === "function") {
            try {
                return String((raw as (id: string) => unknown)(extId) ?? "");
            } catch {
                return String((raw as () => unknown)() ?? "");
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
    if (!shimSource) return html;
    const shimTag = `<script>${shimSource}</script>`;
    const scriptIndex = html.search(/<script(?=[\s/>])/i);
    const headIndex = html.search(/<\/head\s*>/i);
    let insertAt = -1;
    if (scriptIndex !== -1 && headIndex !== -1) {
        insertAt = Math.min(scriptIndex, headIndex);
    } else if (scriptIndex !== -1) {
        insertAt = scriptIndex;
    } else if (headIndex !== -1) {
        insertAt = headIndex;
    }
    if (insertAt === -1) return shimTag + html;
    return html.slice(0, insertAt) + shimTag + html.slice(insertAt);
}

/**
 * Loads an extension's options page HTML with the `chrome.*` content-script
 * shim injected ahead of its own scripts. Resolves `manifest.options_ui.page`
 * (carrying its `open_in_tab` flag) or the legacy `manifest.options_page`.
 * Returns null when the extension declares no options page or the file is
 * missing from the store.
 */
export async function extensionOptionsHtml(
    ext: InstalledExtension
): Promise<{ html: string; openInTab: boolean } | null> {
    try {
        const resolved = resolveOptionsPage(ext);
        if (!resolved) return null;

        const page = resolved.page.trim();
        const candidates = [page];
        const normalized = normalizePath(page);
        if (normalized && normalized !== page) candidates.push(normalized);

        let text: string | null = null;
        for (const candidate of candidates) {
            text = await getExtensionFileText(ext.id, candidate);
            if (text !== null && text !== undefined) break;
        }
        if (text === null || text === undefined) return null;

        return {
            html: injectShim(String(text), resolveShimSource(ext.id ?? "")),
            openInTab: resolved.openInTab
        };
    } catch {
        return null;
    }
}

/**
 * Renders an extension's options page into `container` as a sandboxed iframe
 * (`allow-scripts allow-forms allow-popups allow-modals allow-downloads`) whose `srcdoc` is the shim-injected
 * options HTML. Returns false when the extension has no (readable) options
 * page or no iframe can be created/appended.
 */
export async function renderExtensionOptions(
    container: HTMLElement,
    ext: InstalledExtension
): Promise<boolean> {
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

        const resolved = await extensionOptionsHtml(ext);
        if (!resolved) return false;

        const iframe = createElement("iframe") as HTMLIFrameElement;
        try {
            iframe.setAttribute("sandbox", "allow-scripts allow-forms allow-popups allow-modals allow-downloads");
        } catch {
            // Fall through to the property assignment below.
        }
        try {
            (iframe as unknown as { sandbox?: string }).sandbox = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";
        } catch {
            // The sandbox attribute above is authoritative where the
            // property is read-only.
        }
        try {
            iframe.setAttribute("srcdoc", resolved.html);
        } catch {
            // Fall through to the property assignment below.
        }
        try {
            iframe.srcdoc = resolved.html;
        } catch {
            // The srcdoc attribute above is authoritative where the
            // property is read-only.
        }

        container.appendChild(iframe);
        return true;
    } catch {
        return false;
    }
}
