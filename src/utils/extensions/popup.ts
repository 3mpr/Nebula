import { contentScriptShimSource } from "./contentShim";
import { getExtensionFile, getExtensionFileText, listExtensionFiles } from "./store";
import type { InstalledExtension } from "./types";

/**
 * Action popup (`manifest.action.default_popup`) support.
 *
 * The popup page is rendered in a sandboxed `srcdoc` iframe (see
 * {@link renderExtensionPopup}), so it has no extension-relative base URL.
 * Local assets are therefore inlined / rewritten to blob: URLs by
 * {@link inlineLocalAssets} before the page is handed to the iframe.
 *
 * Relative ES-module imports (static, side-effect, and dynamic) inside
 * inlined module scripts — and local `type="importmap"` mappings — are
 * rewritten to blob: URLs of recursively processed module files, so they
 * resolve from the srcdoc document; bare specifiers stay for the import
 * map. Import maps are moved to the start of `<head>` (before any module
 * script, as browsers require). Out of scope: rewriting
 * `chrome-extension://<id>/...` references (in HTML attributes, CSS
 * `url()`, fetch calls, ...); relative `fetch()` and
 * `chrome.runtime.getURL()` are served from the shim's resources map
 * instead (see contentShim.ts). External (`http(s):`, `data:`, `blob:`,
 * ...) references are left untouched apart from the blob rewriting of
 * media below.
 */

const POPUP_SANDBOX = "allow-scripts allow-forms allow-popups allow-modals allow-downloads";

/** CSP injected as the first `<head>` child of rendered popup documents. */
export const POPUP_CSP =
    "default-src 'none'; script-src 'unsafe-inline' blob:; style-src 'unsafe-inline'; " +
    "img-src data: blob: https: http:; font-src data: blob:; " +
    "connect-src https: http: data: blob:; media-src data: blob: https:; frame-src *; " +
    "object-src 'none'; base-uri 'none'; form-action 'none'";

/** Options shared by the popup getters and {@link renderExtensionPopup}. */
export interface ExtensionActionPopupOptions {
    /**
     * Host `chrome.action.setPopup` state. Takes precedence over the manifest
     * `default_popup` when a string: `''` (or whitespace) means "no popup".
     * `null`/`undefined` means "no override; use the manifest".
     */
    popupOverride?: string | null;
    /** Localize the popup title (e.g. `__MSG_name__`); falls back to raw. */
    localize?: (value: string) => string;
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
}

export type RenderExtensionPopupOptions = ExtensionActionPopupOptions;

/** Discriminated result of {@link extensionActionPopupDetailed}. */
export type ExtensionPopupResult =
    | { status: "ok"; html: string; title: string }
    | { status: "no-popup" }
    | { status: "missing-file"; path: string }
    | { status: "empty" };

export type ExtensionActionPopupDetailedResult = ExtensionPopupResult;

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

/**
 * Normalize a package-relative path the way stored file keys look: trims,
 * strips any query/fragment, converts backslashes, decodes percent-escapes
 * (tolerantly), and resolves `.`/`..` against a stack clamped at the root.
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
        // A decoded segment can itself contain '/' (from %2F); keep it whole.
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

async function readExtensionText(extId: string, path: string): Promise<string | null> {
    try {
        const text = await getExtensionFileText(extId, path);
        if (typeof text === "string") return text;
        if (text !== null && text !== undefined) return String(text);
    } catch {
        // fall through to the Blob-based read below
    }
    try {
        const blob = await getExtensionFile(extId, path);
        if (blob) return await blob.text();
    } catch {
        // unreadable file: treated as missing
    }
    return null;
}

async function readExtensionTextFromCandidates(
    extId: string,
    candidates: string[],
    cache: Map<string, string | null>
): Promise<string | null> {
    for (const path of candidates) {
        if (cache.has(path)) {
            const cached = cache.get(path) ?? null;
            if (cached !== null) return cached;
            continue;
        }
        const text = await readExtensionText(extId, path);
        cache.set(path, text);
        if (text !== null) return text;
    }
    return null;
}

/** Directory (package-relative, `''` at the root) of a package file path. */
function directoryOfPath(path: string): string {
    const parts = normalizePath(path)
        .split("/")
        .filter((segment) => segment !== "");
    parts.pop();
    return parts.join("/");
}

/**
 * Resolve a local reference against a page directory (`pageDir`, `''` at the
 * package root). Handles `./`, `../` (stack, clamped at the root), a leading
 * `/` (package-root absolute), backslashes, tolerant percent-decoding, and
 * strips any query/fragment for lookup. Returns null for references that
 * must be left alone: empty, protocol-relative, or carrying any URL scheme
 * (`http:`, `data:`, `blob:`, `chrome-extension:`, ...).
 */
export function resolveLocalRef(pageDir: string, ref: string): string | null {
    if (typeof ref !== "string") return null;
    const clean = (ref.trim().split(/[?#]/)[0] ?? "").replace(/\\/g, "/");
    if (!clean) return null;
    if (clean.startsWith("//")) return null;
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(clean)) return null;

    const decoded = safeDecode(clean);
    const segments: string[] = decoded.startsWith("/")
        ? []
        : normalizePath(pageDir ?? "")
              .split("/")
              .filter((segment) => segment !== "");
    for (const raw of decoded.split("/")) {
        const segment = safeDecode(raw);
        if (segment === "" || segment === ".") continue;
        if (segment === "..") {
            segments.pop();
            continue;
        }
        segments.push(segment);
    }
    return segments.length > 0 ? segments.join("/") : null;
}

function getAttr(attrs: string, name: string): string | null {
    const pattern = new RegExp(
        `\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'` + "`" + `>]+))`,
        "i"
    );
    const match = pattern.exec(attrs);
    if (!match) return null;
    return match[1] ?? match[2] ?? match[3] ?? "";
}

function removeAttr(attrs: string, name: string): string {
    const pattern = new RegExp(
        `\\s+${name}\\s*=\\s*(?:"[^"]*"|'[^']*'|[^\\s"'` + "`" + `>]+)`,
        "i"
    );
    return attrs.replace(pattern, "");
}

function hasAttr(attrs: string, name: string): boolean {
    return new RegExp(`\\b${name}(\\s*=|\\s|/|$)`, "i").test(attrs);
}

/** Keep inlined file contents from terminating the wrapping element. */
export function escapeClosingTag(text: string, tag: "script" | "style"): string {
    return text.replace(new RegExp(`</${tag}`, "gi"), `<\\/${tag}`);
}

/**
 * Insert `content` as the first `<head>` content of a document string:
 * straight after an existing `<head>` open tag when there is one, else
 * wrapped in a new `<head>` right after `<html>` / the doctype, else
 * prepended. (A bare CSP `<meta>`/`<script>` left outside `<html>` relies
 * on parser fix-up; an explicit head is valid in every position.)
 */
export function insertAtDocumentHead(html: string, content: string): string {
    if (!content) return html;
    const headMatch = /<head\b[^>]*>/i.exec(html);
    if (headMatch) {
        const at = headMatch.index + headMatch[0].length;
        return `${html.slice(0, at)}${content}${html.slice(at)}`;
    }
    const htmlMatch = /<html\b[^>]*>/i.exec(html);
    if (htmlMatch) {
        const at = htmlMatch.index + htmlMatch[0].length;
        return `${html.slice(0, at)}<head>${content}</head>${html.slice(at)}`;
    }
    const doctypeMatch = /<!doctype[^>]*>/i.exec(html);
    if (doctypeMatch) {
        const at = doctypeMatch.index + doctypeMatch[0].length;
        return `${html.slice(0, at)}<head>${content}</head>${html.slice(at)}`;
    }
    return `<head>${content}</head>${html}`;
}

type LoadModuleBlobUrl = (resolvedPath: string) => Promise<string | null>;

/**
 * Resolve an ES-module specifier / import-map value to a package path.
 * Only URL-like relative specifiers (`./`, `../`, leading `/`) are local;
 * bare specifiers (`helper`, `@scope/pkg`) belong to the import map and
 * scheme URLs (`https:`, `blob:`, `data:`, `chrome-extension:`) are left
 * alone — unlike HTML asset references, a bare module specifier is never
 * a package-relative file path.
 */
function resolveModuleSpecifier(dir: string, spec: string): string | null {
    if (typeof spec !== "string" || !spec.trim()) return null;
    const clean = spec.trim();
    if (clean.startsWith("//")) return null;
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(clean)) return null;
    if (
        !(
            clean.startsWith("./") ||
            clean.startsWith("../") ||
            clean.startsWith("/") ||
            clean.startsWith("\\") ||
            clean === "." ||
            clean === ".."
        )
    ) {
        return null;
    }
    return resolveLocalRef(dir, clean);
}

/** Rewrite local mappings in an import-map JSON body to blob: URLs. */
async function rewriteImportMapText(
    text: string,
    dir: string,
    loadModuleBlobUrl: LoadModuleBlobUrl
): Promise<string> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return text;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return text;
    let changed = false;
    const processMap = async (map: unknown): Promise<void> => {
        if (!map || typeof map !== "object" || Array.isArray(map)) return;
        const record = map as Record<string, unknown>;
        for (const key of Object.keys(record)) {
            const value = record[key];
            if (typeof value === "string") {
                const resolved = resolveModuleSpecifier(dir, value);
                if (resolved) {
                    const url = await loadModuleBlobUrl(resolved);
                    if (url) {
                        record[key] = url;
                        changed = true;
                    }
                }
            } else if (value && typeof value === "object") {
                await processMap(value);
            }
        }
    };
    const root = parsed as Record<string, unknown>;
    await processMap(root.imports);
    await processMap(root.scopes);
    return changed ? JSON.stringify(root) : text;
}

function isInlineableLink(attrs: string, href: string): boolean {
    const rel = getAttr(attrs, "rel");
    if (rel) {
        return rel.toLowerCase().split(/\s+/).filter(Boolean).includes("stylesheet");
    }
    const cleanHref = href.split(/[?#]/)[0] ?? "";
    return /\.css$/i.test(cleanHref);
}

function isModuleType(type: string): boolean {
    return type.trim().toLowerCase() === "module";
}

function isClassicScriptType(type: string): boolean {
    const normalized = type.trim().toLowerCase();
    if (!normalized) return true;
    return normalized.includes("javascript") || normalized.includes("ecmascript");
}

/**
 * Wrap a classic deferred script body so it runs on DOMContentLoaded, in
 * document (listener-registration) order.
 */
function wrapDeferredBody(escapedBody: string): string {
    return `document.addEventListener('DOMContentLoaded',()=>{\n${escapedBody}\n},{once:true});`;
}

/**
 * Package-relative directory that CSS `url()`/`@import` references in the
 * page's own `<style>` elements resolve against: `baseForCss` (a directory,
 * or a `.css` file path whose directory is used) or the page directory.
 */
function resolveCssBaseDir(baseForCss: string | undefined, pageDir: string): string {
    if (typeof baseForCss !== "string" || !baseForCss.trim()) return pageDir;
    const trimmed = baseForCss.trim();
    if (trimmed.startsWith("//") || /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(trimmed)) return pageDir;
    const normalized = normalizePath(trimmed);
    if (!normalized) return pageDir;
    if (/\.css$/i.test(normalized)) return directoryOfPath(normalized);
    return normalized;
}

/** Rewrite CSS `url()` / `@import` local references via `loadBlobUrl`. */
async function rewriteCssUrls(
    css: string,
    cssDir: string,
    loadBlobUrl: (path: string) => Promise<string | null>
): Promise<string> {
    if (!css || !loadBlobUrl) return css;

    let result = css;
    {
        const importRe =
            /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]+))\s*\)|"([^"]*)"|'([^']*)')/gi;
        let out = "";
        let last = 0;
        let match: RegExpExecArray | null;
        while ((match = importRe.exec(result)) !== null) {
            const ref = match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? "";
            let replacement = match[0];
            const resolved = resolveLocalRef(cssDir, ref);
            if (resolved) {
                const url = await loadBlobUrl(resolved);
                if (url) replacement = `@import url("${url.replace(/"/g, "%22")}")`;
            }
            out += result.slice(last, match.index) + replacement;
            last = match.index + match[0].length;
        }
        out += result.slice(last);
        result = out;
    }

    {
        const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)]*?))\s*\)/gi;
        let out = "";
        let last = 0;
        let match: RegExpExecArray | null;
        while ((match = urlRe.exec(result)) !== null) {
            const ref = (match[1] ?? match[2] ?? match[3] ?? "").trim();
            let replacement = match[0];
            const resolved = resolveLocalRef(cssDir, ref);
            if (resolved) {
                const url = await loadBlobUrl(resolved);
                if (url) replacement = `url("${url.replace(/"/g, "%22")}")`;
            }
            out += result.slice(last, match.index) + replacement;
            last = match.index + match[0].length;
        }
        out += result.slice(last);
        result = out;
    }

    return result;
}

/** Tag -> attributes rewritten to blob: URLs when a blob loader is given. */
const MEDIA_ATTRS: Array<[string, string[]]> = [
    ["img", ["src"]],
    ["video", ["src", "poster"]],
    ["audio", ["src"]],
    ["source", ["src"]],
    ["track", ["src"]],
    ["embed", ["src"]],
    ["object", ["data"]],
    ["iframe", ["src"]]
];

interface ModuleRewriteContext {
    loadModuleBlobUrl: LoadModuleBlobUrl;
    rewriteModuleText: (text: string, dir: string, allowStatic: boolean) => Promise<string>;
}

async function inlineAssetsWithDomParser(
    html: string,
    pageDir: string,
    loadText: (path: string) => Promise<string | null>,
    loadBlobUrl: ((path: string) => Promise<string | null>) | undefined,
    baseForCss: string | undefined,
    moduleCtx?: ModuleRewriteContext
): Promise<string> {
    const doc = new DOMParser().parseFromString(html, "text/html");
    if (!doc.documentElement) return html;

    // <base href>: a local base re-roots relative references; either way the
    // element is dropped (assets are inlined/blobbed, and the srcdoc document
    // must not inherit an author base).
    let effectiveDir = pageDir;
    try {
        const base = doc.querySelector("base[href]");
        if (base) {
            const href = base.getAttribute("href") ?? "";
            const resolvedBase = resolveLocalRef(effectiveDir, href);
            if (resolvedBase) {
                const cleanHref = (href.trim().split(/[?#]/)[0] ?? "").replace(/\\/g, "/");
                effectiveDir = cleanHref.endsWith("/")
                    ? resolvedBase
                    : directoryOfPath(resolvedBase);
            }
        }
        doc.querySelectorAll("base").forEach((el) => el.remove());
    } catch {
        // base handling is best-effort; resolution still uses pageDir
    }

    // Author CSP metas are replaced by the renderer's own CSP (see
    // renderExtensionPopup); drop them so the two do not conflict.
    try {
        Array.from(doc.querySelectorAll("meta")).forEach((meta) => {
            const equiv = (meta.getAttribute("http-equiv") ?? "").trim().toLowerCase();
            if (equiv === "content-security-policy") meta.remove();
        });
    } catch {
        // non-fatal
    }

    const styleBaseDir = resolveCssBaseDir(baseForCss, effectiveDir);

    // Import maps: rewrite local mappings to blob: module URLs and move
    // every importmap to the very start of <head> — browsers ignore an
    // importmap that appears after the first module script.
    if (moduleCtx) {
        try {
            const importMaps = Array.from(doc.querySelectorAll("script")).filter(
                (el) => (el.getAttribute("type") ?? "").trim().toLowerCase() === "importmap"
            );
            for (const el of importMaps) {
                const body = el.textContent ?? "";
                if (!body.trim()) continue;
                const rewritten = await rewriteImportMapText(
                    body,
                    effectiveDir,
                    moduleCtx.loadModuleBlobUrl
                );
                if (rewritten !== body) el.textContent = escapeClosingTag(rewritten, "script");
            }
            if (importMaps.length > 0) {
                let head = doc.head;
                if (!head) {
                    head = doc.createElement("head");
                    if (doc.documentElement.firstChild) {
                        doc.documentElement.insertBefore(head, doc.documentElement.firstChild);
                    } else {
                        doc.documentElement.appendChild(head);
                    }
                }
                let anchor: ChildNode | null = head.firstChild;
                for (const el of importMaps) {
                    head.insertBefore(el, anchor);
                    anchor = el.nextSibling;
                }
            }
        } catch {
            // importmap handling is best-effort; author map stays as-is
        }
    }

    // The page's own <style> elements: rewrite url()/@import against the CSS
    // base. Done before linked stylesheets are converted, so newly created
    // <style> elements are not re-processed against the wrong directory.
    if (loadBlobUrl) {
        for (const styleEl of Array.from(doc.querySelectorAll("style"))) {
            const css = styleEl.textContent ?? "";
            if (!css || !/url\(|@import/i.test(css)) continue;
            const rewritten = await rewriteCssUrls(css, styleBaseDir, loadBlobUrl);
            if (rewritten !== css) styleEl.textContent = escapeClosingTag(rewritten, "style");
        }
    }

    // Scripts: inline local src bodies, preserving attributes except src
    // (and defer/async per below). Classic defer scripts are wrapped in a
    // DOMContentLoaded listener so they still run after parsing, in order.
    // Module scripts stay inline verbatim (imports unresolved) and are
    // deferred by the browser themselves. Async is stripped with a warning:
    // an inlined script cannot fetch asynchronously.
    const inlinedScripts = new Set<Element>();
    for (const script of Array.from(doc.querySelectorAll("script[src]"))) {
        const src = script.getAttribute("src");
        if (!src) continue;
        const resolved = resolveLocalRef(effectiveDir, src);
        if (!resolved) continue;
        const type = script.getAttribute("type") ?? "";
        const module = isModuleType(type);
        if (!module && !isClassicScriptType(type)) continue;
        const text = await loadText(resolved);
        if (text === null) continue;

        if (script.hasAttribute("async")) {
            console.warn(
                `[extensions] Inlined async script "${resolved}" runs inline; async attribute ignored.`
            );
            script.removeAttribute("async");
        }
        script.removeAttribute("src");
        let processed = text;
        if (moduleCtx) {
            processed = await moduleCtx.rewriteModuleText(
                text,
                directoryOfPath(resolved),
                module
            );
        }
        let body = escapeClosingTag(processed, "script");
        if (!module && script.hasAttribute("defer")) {
            script.removeAttribute("defer");
            body = wrapDeferredBody(body);
        }
        script.textContent = body;
        inlinedScripts.add(script);
    }

    // Inline module scripts (and classic scripts using dynamic import()):
    // rewrite local import specifiers against the page directory.
    if (moduleCtx) {
        for (const script of Array.from(doc.querySelectorAll("script"))) {
            if (inlinedScripts.has(script) || script.hasAttribute("src")) continue;
            const type = script.getAttribute("type") ?? "";
            if (type.trim().toLowerCase() === "importmap") continue;
            const module = isModuleType(type);
            if (!module && !isClassicScriptType(type)) continue;
            const bodyText = script.textContent ?? "";
            if (!bodyText.trim() || !/\bimport\b|\bexport\b[^'";]*\bfrom\b/.test(bodyText)) continue;
            const rewritten = await moduleCtx.rewriteModuleText(bodyText, effectiveDir, module);
            if (rewritten !== bodyText) {
                script.textContent = escapeClosingTag(rewritten, "script");
            }
        }
    }

    // Stylesheets -> <style> (url()/@import rewritten against the stylesheet
    // directory); icon links -> blob: href when a blob loader is given.
    for (const link of Array.from(doc.querySelectorAll("link"))) {
        const href = link.getAttribute("href");
        if (!href) continue;
        const relTokens = (link.getAttribute("rel") ?? "")
            .toLowerCase()
            .split(/\s+/)
            .filter(Boolean);
        const isStylesheet =
            relTokens.includes("stylesheet") ||
            (!link.getAttribute("rel") && /\.css$/i.test(href.split(/[?#]/)[0] ?? ""));
        if (isStylesheet) {
            const resolved = resolveLocalRef(effectiveDir, href);
            if (resolved) {
                const text = await loadText(resolved);
                if (text !== null) {
                    const cssDir = directoryOfPath(resolved);
                    const rewritten = loadBlobUrl
                        ? await rewriteCssUrls(text, cssDir, loadBlobUrl)
                        : text;
                    const styleEl = doc.createElement("style");
                    for (let i = 0; i < link.attributes.length; i += 1) {
                        const attr = link.attributes[i];
                        if (!attr || attr.name === "href" || attr.name === "rel") continue;
                        styleEl.setAttribute(attr.name, attr.value);
                    }
                    styleEl.textContent = escapeClosingTag(rewritten, "style");
                    if (typeof link.replaceWith === "function") {
                        link.replaceWith(styleEl);
                    } else if (link.parentNode) {
                        link.parentNode.replaceChild(styleEl, link);
                    }
                    continue;
                }
            }
            continue;
        }

        const isIcon = relTokens.some(
            (token) => token === "icon" || token.endsWith("-icon") || token.includes("icon")
        );
        if (isIcon && loadBlobUrl) {
            const resolved = resolveLocalRef(effectiveDir, href);
            if (resolved) {
                const url = await loadBlobUrl(resolved);
                if (url) link.setAttribute("href", url);
            }
        }
    }

    // Media / embedded content references -> blob: URLs when possible.
    if (loadBlobUrl) {
        for (const [tag, attrs] of MEDIA_ATTRS) {
            for (const el of Array.from(doc.querySelectorAll(tag))) {
                for (const attr of attrs) {
                    const value = el.getAttribute(attr);
                    if (!value) continue;
                    const resolved = resolveLocalRef(effectiveDir, value);
                    if (!resolved) continue;
                    const url = await loadBlobUrl(resolved);
                    if (url) el.setAttribute(attr, url);
                }
            }
        }
        for (const input of Array.from(doc.querySelectorAll("input"))) {
            if ((input.getAttribute("type") ?? "").trim().toLowerCase() !== "image") continue;
            const value = input.getAttribute("src");
            if (!value) continue;
            const resolved = resolveLocalRef(effectiveDir, value);
            if (!resolved) continue;
            const url = await loadBlobUrl(resolved);
            if (url) input.setAttribute("src", url);
        }
    }

    return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
}

function replaceAttrValue(tagText: string, name: string, value: string): string {
    const pattern = new RegExp(
        `(\\b${name}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s"'` + "`" + `>]+)`,
        "i"
    );
    return tagText.replace(pattern, `$1"${value.replace(/"/g, "%22")}"`);
}

async function inlineAssetsWithRegex(
    html: string,
    pageDir: string,
    loadText: (path: string) => Promise<string | null>,
    loadBlobUrl: ((path: string) => Promise<string | null>) | undefined,
    baseForCss: string | undefined,
    moduleCtx?: ModuleRewriteContext
): Promise<string> {
    let out = html
        .replace(/<base\b[^>]*>/gi, "")
        .replace(
            /<meta\b[^>]*\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi,
            ""
        );

    // Import maps: extract, rewrite local mappings, and re-insert at the
    // start of <head> below (browsers ignore late importmaps).
    const importMapTags: string[] = [];
    if (moduleCtx) {
        const collected: Array<{ attrs: string; body: string }> = [];
        const importMapScanRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
        let importMapMatch: RegExpExecArray | null;
        while ((importMapMatch = importMapScanRe.exec(out)) !== null) {
            const attrs = importMapMatch[1] ?? "";
            if ((getAttr(attrs, "type") ?? "").trim().toLowerCase() !== "importmap") continue;
            collected.push({ attrs, body: importMapMatch[2] ?? "" });
        }
        for (const item of collected) {
            const rewritten = item.body.trim()
                ? await rewriteImportMapText(item.body, pageDir, moduleCtx.loadModuleBlobUrl)
                : item.body;
            importMapTags.push(
                `<script${item.attrs}>${escapeClosingTag(rewritten, "script")}</script>`
            );
        }
        if (collected.length > 0) {
            out = out.replace(
                /<script\b[^>]*\btype\s*=\s*(?:"importmap"|'importmap'|importmap)[^>]*>[\s\S]*?<\/script\s*>/gi,
                ""
            );
        }
    }

    // Existing <style> contents.
    if (loadBlobUrl) {
        const styleBaseDir = resolveCssBaseDir(baseForCss, pageDir);
        const rewrittenByCss = new Map<string, string>();
        const styleScanRe = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
        let styleMatch: RegExpExecArray | null;
        const seen = new Set<string>();
        while ((styleMatch = styleScanRe.exec(out)) !== null) {
            const css = styleMatch[1] ?? "";
            if (!css || seen.has(css) || !/url\(|@import/i.test(css)) continue;
            seen.add(css);
            rewrittenByCss.set(css, await rewriteCssUrls(css, styleBaseDir, loadBlobUrl));
        }
        if (rewrittenByCss.size > 0) {
            out = out.replace(
                /(<style\b[^>]*>)([\s\S]*?)<\/style\s*>/gi,
                (full: string, open: string, css: string) => {
                    const rewritten = rewrittenByCss.get(css);
                    return rewritten === undefined
                        ? full
                        : `${open}${escapeClosingTag(rewritten, "style")}</style>`;
                }
            );
        }
    }

    const scriptTexts = new Map<string, string>();
    const scriptScanRe = /<script\b([^>]*)>(?:[\s\S]*?<\/script\s*>)?/gi;
    let scriptMatch: RegExpExecArray | null;
    while ((scriptMatch = scriptScanRe.exec(out)) !== null) {
        const src = getAttr(scriptMatch[1] ?? "", "src");
        if (!src || scriptTexts.has(src)) continue;
        const resolved = resolveLocalRef(pageDir, src);
        if (!resolved) continue;
        const type = getAttr(scriptMatch[1] ?? "", "type") ?? "";
        if (!isModuleType(type) && !isClassicScriptType(type)) continue;
        const text = await loadText(resolved);
        if (text !== null) {
            const processed =
                moduleCtx && text.trim()
                    ? await moduleCtx.rewriteModuleText(
                          text,
                          directoryOfPath(resolved),
                          isModuleType(type)
                      )
                    : text;
            scriptTexts.set(src, processed);
        }
    }

    const linkTexts = new Map<string, string>();
    const linkScanRe = /<link\b([^>]*?)\/?>/gi;
    let linkMatch: RegExpExecArray | null;
    while ((linkMatch = linkScanRe.exec(out)) !== null) {
        const attrs = linkMatch[1] ?? "";
        const href = getAttr(attrs, "href");
        if (!href || linkTexts.has(href) || !isInlineableLink(attrs, href)) continue;
        const resolved = resolveLocalRef(pageDir, href);
        if (!resolved) continue;
        const text = await loadText(resolved);
        if (text === null) continue;
        const cssDir = directoryOfPath(resolved);
        linkTexts.set(href, loadBlobUrl ? await rewriteCssUrls(text, cssDir, loadBlobUrl) : text);
    }

    const blobUrlsByRef = new Map<string, string>();
    if (loadBlobUrl) {
        const mediaScanRe = /<(img|video|audio|source|track|embed|object|iframe|input)\b([^>]*)>/gi;
        let mediaMatch: RegExpExecArray | null;
        while ((mediaMatch = mediaScanRe.exec(out)) !== null) {
            const tag = (mediaMatch[1] ?? "").toLowerCase();
            const attrs = mediaMatch[2] ?? "";
            if (tag === "input" && (getAttr(attrs, "type") ?? "").toLowerCase() !== "image")
                continue;
            const spec = MEDIA_ATTRS.find(([name]) => name === tag);
            const attrNames = tag === "input" ? ["src"] : (spec?.[1] ?? ["src"]);
            for (const attr of attrNames) {
                const value = getAttr(attrs, attr);
                if (!value || blobUrlsByRef.has(value)) continue;
                const resolved = resolveLocalRef(pageDir, value);
                if (!resolved) continue;
                const url = await loadBlobUrl(resolved);
                if (url) blobUrlsByRef.set(value, url);
            }
        }
    }

    out = out.replace(
        /<script\b([^>]*)>(?:[\s\S]*?<\/script\s*>)?/gi,
        (full: string, attrs: string) => {
            const src = getAttr(attrs, "src");
            if (!src) return full;
            const text = scriptTexts.get(src);
            if (text === undefined) return full;
            const type = getAttr(attrs, "type") ?? "";
            let cleanAttrs = removeAttr(attrs, "src");
            if (hasAttr(cleanAttrs, "async")) {
                const resolved = resolveLocalRef(pageDir, src);
                console.warn(
                    `[extensions] Inlined async script "${resolved ?? src}" runs inline; async attribute ignored.`
                );
                cleanAttrs = removeAttr(cleanAttrs, "async");
            }
            let body = escapeClosingTag(text, "script");
            if (!isModuleType(type) && hasAttr(cleanAttrs, "defer")) {
                cleanAttrs = removeAttr(cleanAttrs, "defer");
                body = wrapDeferredBody(body);
            }
            cleanAttrs = cleanAttrs.replace(/\s*\/\s*$/, "");
            return `<script${cleanAttrs}>${body}</script>`;
        }
    );

    // Inline module/classic scripts: rewrite local import specifiers.
    if (moduleCtx) {
        const inlineRewrites = new Map<string, string>();
        const inlineScanRe = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
        let inlineMatch: RegExpExecArray | null;
        while ((inlineMatch = inlineScanRe.exec(out)) !== null) {
            const attrs = inlineMatch[1] ?? "";
            const body = inlineMatch[2] ?? "";
            if (getAttr(attrs, "src")) continue;
            const type = getAttr(attrs, "type") ?? "";
            if (type.trim().toLowerCase() === "importmap") continue;
            const module = isModuleType(type);
            if (!module && !isClassicScriptType(type)) continue;
            if (!body.trim() || !/\bimport\b|\bexport\b[^'";]*\bfrom\b/.test(body)) continue;
            if (inlineRewrites.has(body)) continue;
            const rewritten = await moduleCtx.rewriteModuleText(body, pageDir, module);
            if (rewritten !== body) inlineRewrites.set(body, rewritten);
        }
        if (inlineRewrites.size > 0) {
            out = out.replace(
                /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi,
                (full: string, attrs: string, body: string) => {
                    const rewritten = inlineRewrites.get(body);
                    return rewritten === undefined
                        ? full
                        : `<script${attrs}>${escapeClosingTag(rewritten, "script")}</script>`;
                }
            );
        }
    }

    out = out.replace(/<link\b([^>]*?)\/?>/gi, (full: string, attrs: string) => {
        const href = getAttr(attrs, "href");
        if (!href) return full;
        const text = linkTexts.get(href);
        if (text === undefined) return full;
        const cleanAttrs = removeAttr(removeAttr(attrs, "href"), "rel").replace(/\s*\/\s*$/, "");
        return `<style${cleanAttrs}>${escapeClosingTag(text, "style")}</style>`;
    });

    if (blobUrlsByRef.size > 0) {
        out = out.replace(
            /<(img|video|audio|source|track|embed|object|iframe|input)\b[^>]*>/gi,
            (full: string) => {
                const tagMatch = /^<([a-zA-Z]+)/.exec(full);
                const tag = (tagMatch?.[1] ?? "").toLowerCase();
                if (tag === "input" && !/\btype\s*=\s*(?:"image"|'image'|image)/i.test(full))
                    return full;
                const spec = MEDIA_ATTRS.find(([name]) => name === tag);
                const attrNames = tag === "input" ? ["src"] : (spec?.[1] ?? ["src"]);
                let tagText = full;
                for (const attr of attrNames) {
                    const value = getAttr(full, attr);
                    const url = value ? blobUrlsByRef.get(value) : undefined;
                    if (url) tagText = replaceAttrValue(tagText, attr, url);
                }
                return tagText;
            }
        );
    }

    if (importMapTags.length > 0) {
        out = insertAtDocumentHead(out, importMapTags.join(""));
    }
    return /^\s*<!doctype/i.test(out) ? out : `<!DOCTYPE html>\n${out}`;
}

/**
 * Inline a page's local assets so it can run from a `srcdoc` document with
 * no package-relative base URL. DOMParser-based; falls back to a regex
 * pipeline when `DOMParser` is unavailable.
 *
 * - `<script src>` (local): body inlined via `loadText(resolveLocalRef(...))`,
 *   attributes preserved except `src`. Classic `defer` scripts are wrapped
 *   in a one-shot DOMContentLoaded listener (registration order preserves
 *   execution order); `async` is stripped with a console warning. Local
 *   ES-module import specifiers (static/side-effect/dynamic) in module
 *   scripts — and dynamic `import()` in classic scripts — are rewritten
 *   to blob: URLs of recursively processed dependency files.
 *   Self-closing `<script .../>` tags are expanded textually first, so a
 *   missing file never swallows the rest of the document.
 * - `<link rel="stylesheet">`: replaced by a `<style>` whose CSS `url()` /
 *   `@import` references are rewritten via `loadBlobUrl` against the
 *   stylesheet's directory. Existing `<style>` contents are rewritten the
 *   same way against `baseForCss` (default: `pageDir`).
 * - Media/embed references (`img`/`video`/`audio`/`source`/`track`/`embed`
 *   `src`, `video[poster]`, `object[data]`, `iframe[src]`,
 *   `input[type=image][src]`, `link[rel~=icon][href]`): rewritten via
 *   `loadBlobUrl(resolved)` when a blob loader is given, else left alone.
 * - `<base href>` is dropped (a local base first re-roots resolution) and
 *   author CSP metas are removed. Always returns a `<!DOCTYPE html>`
 *   document.
 */
export async function inlineLocalAssets(
    html: string,
    pageDir: string,
    loadText: (path: string) => Promise<string | null>,
    loadBlobUrl?: (path: string) => Promise<string | null>,
    baseForCss?: string
): Promise<string> {
    const source = typeof html === "string" ? html : String(html ?? "");
    const prepared = source.replace(/<script\b([^>]*?)\/>/gi, "<script$1></script>");
    const dir = normalizePath(typeof pageDir === "string" ? pageDir : "");

    const textCache = new Map<string, string | null>();
    const loadTextOnce = async (resolved: string): Promise<string | null> => {
        if (textCache.has(resolved)) return textCache.get(resolved) ?? null;
        let text: string | null = null;
        try {
            const raw = await loadText(resolved);
            text = typeof raw === "string" ? raw : raw == null ? null : String(raw);
        } catch {
            text = null;
        }
        textCache.set(resolved, text);
        return text;
    };

    let blobOnce: ((path: string) => Promise<string | null>) | undefined;
    if (loadBlobUrl) {
        const blobCache = new Map<string, string | null>();
        blobOnce = async (resolved: string): Promise<string | null> => {
            if (blobCache.has(resolved)) return blobCache.get(resolved) ?? null;
            let url: string | null = null;
            try {
                const raw = await loadBlobUrl(resolved);
                url = typeof raw === "string" && raw ? raw : null;
            } catch {
                url = null;
            }
            blobCache.set(resolved, url);
            return url;
        };
    }

    // Local module specifiers -> blob: URLs of recursively rewritten
    // dependency sources (their own relative imports resolved first).
    const moduleBlobCache = new Map<string, string | null>();
    const moduleInProgress = new Set<string>();
    const loadModuleBlobUrl: LoadModuleBlobUrl = async (
        resolved: string
    ): Promise<string | null> => {
        if (moduleBlobCache.has(resolved)) return moduleBlobCache.get(resolved) ?? null;
        if (moduleInProgress.has(resolved)) {
            // Import cycle: fall back to the dependency's own blob URL.
            return blobOnce ? await blobOnce(resolved) : null;
        }
        if (!/\.(?:m?js|ts|tsx|jsx)$/i.test(resolved)) {
            const url = blobOnce ? await blobOnce(resolved) : null;
            moduleBlobCache.set(resolved, url);
            return url;
        }
        const text = await loadTextOnce(resolved);
        if (text === null) {
            const url = blobOnce ? await blobOnce(resolved) : null;
            moduleBlobCache.set(resolved, url);
            return url;
        }
        moduleInProgress.add(resolved);
        try {
            const processed = await rewriteModuleText(text, directoryOfPath(resolved), true);
            let url: string | null = null;
            try {
                if (
                    typeof Blob !== "undefined" &&
                    typeof URL !== "undefined" &&
                    typeof URL.createObjectURL === "function"
                ) {
                    url = URL.createObjectURL(new Blob([processed], { type: "text/javascript" }));
                }
            } catch {
                url = null;
            }
            if (!url && blobOnce) url = await blobOnce(resolved);
            moduleBlobCache.set(resolved, url);
            return url;
        } finally {
            moduleInProgress.delete(resolved);
        }
    };
    const rewriteModuleText = async (
        text: string,
        dir: string,
        allowStatic: boolean
    ): Promise<string> => {
        if (!text || !/\bimport\b|\bexport\b[^'";]*\bfrom\b/.test(text)) return text;
        let result = text;
        const replaceSpecifiers = async (
            input: string,
            re: RegExp,
            build: (match: RegExpExecArray, url: string) => string
        ): Promise<string> => {
            let out = "";
            let last = 0;
            let match: RegExpExecArray | null;
            re.lastIndex = 0;
            while ((match = re.exec(input)) !== null) {
                const spec =
                    match[4] ?? match[2] ?? "";
                let replacement = match[0];
                const resolved = resolveModuleSpecifier(dir, spec);
                if (resolved) {
                    const url = await loadModuleBlobUrl(resolved);
                    if (url) replacement = build(match, url);
                }
                out += input.slice(last, match.index) + replacement;
                last = match.index + match[0].length;
                if (match[0].length === 0) re.lastIndex += 1;
            }
            out += input.slice(last);
            return out;
        };
        if (allowStatic) {
            result = await replaceSpecifiers(
                result,
                /\b(import|export)\b([^'";]*?)\bfrom\s*(['"])([^'"]+)\3/g,
                (match, url) => `${match[1]}${match[2]}from ${match[3]}${url}${match[3]}`
            );
            result = await replaceSpecifiers(
                result,
                /\bimport\s*(['"])([^'"]+)\1/g,
                (match, url) => `import ${match[1]}${url}${match[1]}`
            );
        }
        result = await replaceSpecifiers(
            result,
            /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
            (match, url) => `import(${match[1]}${url}${match[1]})`
        );
        return result;
    };
    const moduleCtx: ModuleRewriteContext = { loadModuleBlobUrl, rewriteModuleText };

    if (typeof DOMParser !== "undefined") {
        try {
            return await inlineAssetsWithDomParser(
                prepared,
                dir,
                loadTextOnce,
                blobOnce,
                baseForCss,
                moduleCtx
            );
        } catch {
            // fall through to the regex pipeline on the unmodified source
        }
    }
    return inlineAssetsWithRegex(prepared, dir, loadTextOnce, blobOnce, baseForCss, moduleCtx);
}

function popupActionLike(ext: InstalledExtension): {
    default_popup?: unknown;
    default_title?: unknown;
} | null {
    const manifest = ext?.manifest as
        | {
              action?: { default_popup?: unknown; default_title?: unknown } | null;
              browser_action?: { default_popup?: unknown; default_title?: unknown } | null;
              page_action?: { default_popup?: unknown; default_title?: unknown } | null;
          }
        | null
        | undefined;
    if (!manifest || typeof manifest !== "object") return null;
    for (const action of [manifest.action, manifest.browser_action, manifest.page_action]) {
        if (
            action &&
            typeof action === "object" &&
            typeof action.default_popup === "string" &&
            action.default_popup.trim()
        ) {
            return action;
        }
    }
    return manifest.action && typeof manifest.action === "object" ? manifest.action : null;
}

/**
 * Read the extension's action popup page, inlining its local assets, and
 * report the outcome discriminated: `ok` (inlined html + title),
 * `no-popup` (none declared / override cleared), `missing-file` (declared
 * but unreadable; `path` is the normalized popup path), or `empty`
 * (present but whitespace-only). Missing inlined assets are warned with
 * `console.warn(extId, path)`.
 */
export async function extensionActionPopupDetailed(
    ext: InstalledExtension,
    opts?: ExtensionActionPopupOptions
): Promise<ExtensionPopupResult> {
    try {
        if (!ext || typeof ext.id !== "string" || !ext.id) return { status: "no-popup" };

        let popupPath: string | null = null;
        if (opts && typeof opts.popupOverride === "string") {
            if (!opts.popupOverride.trim()) return { status: "no-popup" };
            popupPath = opts.popupOverride.trim();
        } else {
            const action = popupActionLike(ext);
            const declared = action?.default_popup;
            if (typeof declared !== "string" || !declared.trim()) return { status: "no-popup" };
            popupPath = declared.trim();
        }

        const cache = new Map<string, string | null>();
        const rawHtml = await readExtensionTextFromCandidates(
            ext.id,
            pathCandidates(popupPath),
            cache
        );
        if (rawHtml === null)
            return { status: "missing-file", path: normalizePath(popupPath) || popupPath };
        if (!rawHtml.trim()) return { status: "empty" };

        const warned = new Set<string>();
        const warnMissing = (path: string): void => {
            if (warned.has(path)) return;
            warned.add(path);
            console.warn(ext.id, path);
        };

        const loadText = async (resolved: string): Promise<string | null> => {
            const text = await readExtensionTextFromCandidates(
                ext.id,
                pathCandidates(resolved),
                cache
            );
            if (text === null) warnMissing(resolved);
            return text;
        };

        const loadBlobUrl = async (resolved: string): Promise<string | null> => {
            let blobOrUrl: unknown = null;
            try {
                blobOrUrl = opts?.getFileBlob
                    ? await opts.getFileBlob(resolved)
                    : await getExtensionFile(ext.id, resolved);
            } catch {
                blobOrUrl = null;
            }
            if (typeof blobOrUrl === "string") {
                if (blobOrUrl) return blobOrUrl;
                warnMissing(resolved);
                return null;
            }
            const blob = blobOrUrl as Blob | null;
            if (!blob) {
                warnMissing(resolved);
                return null;
            }
            if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
                warnMissing(resolved);
                return null;
            }
            try {
                const url = URL.createObjectURL(blob);
                try {
                    opts?.onBlobUrl?.(url, resolved);
                } catch {
                    // tracking is best-effort
                }
                return url;
            } catch {
                warnMissing(resolved);
                return null;
            }
        };

        const pageDir = directoryOfPath(popupPath);
        const html = await inlineLocalAssets(rawHtml, pageDir, loadText, loadBlobUrl, pageDir);
        if (!html.trim()) return { status: "empty" };

        const action = popupActionLike(ext);
        const rawTitle = action?.default_title || ext.name || ext.manifest?.name || "";
        let title = typeof rawTitle === "string" ? rawTitle : String(rawTitle ?? "");
        if (opts?.localize) {
            try {
                const localized = opts.localize(title);
                if (typeof localized === "string") title = localized;
            } catch {
                // fall back to the raw title
            }
        }
        return { status: "ok", html, title };
    } catch {
        return { status: "no-popup" };
    }
}

/**
 * Read the extension's action popup page, inlining its local scripts and
 * stylesheets. Returns null when the extension declares no
 * `action.default_popup` or the popup file cannot be read. (Backward
 * compatible wrapper over {@link extensionActionPopupDetailed}.)
 */
export async function extensionActionPopup(
    ext: InstalledExtension,
    opts?: ExtensionActionPopupOptions
): Promise<{ html: string; title: string } | null> {
    const result = await extensionActionPopupDetailed(ext, opts);
    return result.status === "ok" ? { html: result.html, title: result.title } : null;
}

/** Total blob size cap for auto-populated shim resources (mirrors host.ts). */
const MAX_SHIM_RESOURCE_BYTES = 20 * 1024 * 1024;

/**
 * Resources map for the privileged shim: the caller's map when supplied
 * (any non-null object, even empty), otherwise — since workspace callers
 * pass none — every extension file as a blob: URL minted from the store,
 * capped like the host's content-script resources. Values are URLs, which
 * the shim serves directly from `getURL()` / its `fetch` wrapper.
 */
export async function extensionShimResources(
    extId: string,
    supplied: unknown,
    onBlobUrl?: (url: string, path: string) => void
): Promise<Record<string, string>> {
    if (supplied !== null && supplied !== undefined && typeof supplied === "object") {
        return supplied as Record<string, string>;
    }
    if (typeof supplied === "string") return {};
    const resources: Record<string, string> = {};
    try {
        if (typeof listExtensionFiles !== "function") return resources;
        if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return resources;
        const files = await listExtensionFiles(extId);
        if (!Array.isArray(files)) return resources;
        let total = 0;
        for (const file of files) {
            try {
                const path = String(file ?? "").trim();
                if (!path) continue;
                const blob = await getExtensionFile(extId, path);
                if (!blob) continue;
                const size = typeof blob.size === "number" ? blob.size : 0;
                if (total + size > MAX_SHIM_RESOURCE_BYTES) continue;
                const url = URL.createObjectURL(blob);
                if (typeof url !== "string" || !url) continue;
                resources[path] = url;
                total += size;
                try {
                    onBlobUrl?.(url, path);
                } catch {
                    // tracking is best-effort
                }
            } catch {
                // skip unreadable files
            }
        }
    } catch {
        // resource auto-population is best-effort
    }
    return resources;
}

async function shimSourceFor(
    ext: InstalledExtension,
    opts?: ExtensionActionPopupOptions,
    pageDir = "",
    onBlobUrl?: (url: string, path: string) => void
): Promise<string> {
    const resources = await extensionShimResources(ext.id, opts?.resources, onBlobUrl);
    const shimOpts = {
        manifest: opts?.manifest ?? ext.manifest,
        i18n: opts?.i18n,
        resources,
        pageDir,
        privileged: true
    };
    try {
        // The content-shim factory may accept a privileged-options second
        // argument; older factories simply ignore it.
        const factory = contentScriptShimSource as unknown as (
            id: string,
            options?: unknown
        ) => unknown;
        const raw = factory(ext.id, shimOpts);
        return typeof raw === "string" ? raw : raw == null ? "" : String(raw);
    } catch {
        try {
            return contentScriptShimSource(ext.id) ?? "";
        } catch {
            return "";
        }
    }
}

function popupPageDir(ext: InstalledExtension, opts?: ExtensionActionPopupOptions): string {
    let popupPath = "";
    if (opts && typeof opts.popupOverride === "string" && opts.popupOverride.trim()) {
        popupPath = opts.popupOverride.trim();
    } else {
        const declared = popupActionLike(ext)?.default_popup;
        if (typeof declared === "string") popupPath = declared;
    }
    return popupPath ? directoryOfPath(popupPath) : "";
}

/**
 * Inject the popup CSP meta (first `<head>` child) and the content-script
 * `chrome.*` shim (first `<script>` in `<head>`), returning a complete
 * document. DOM-based via DOMParser when available, textual otherwise.
 */
async function injectPopupCspAndShim(
    html: string,
    ext: InstalledExtension,
    opts?: ExtensionActionPopupOptions,
    onBlobUrl?: (url: string, path: string) => void
): Promise<string> {
    const shim = await shimSourceFor(ext, opts, popupPageDir(ext, opts), onBlobUrl);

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

            if (shim) {
                const script = doc.createElement("script");
                script.textContent = escapeClosingTag(shim, "script");
                head.insertBefore(script, meta.nextSibling);
            }
            return `<!DOCTYPE html>\n${doc.documentElement.outerHTML}`;
        } catch {
            // fall through to the textual insertion below
        }
    }

    const shimTag = shim ? `<script>${escapeClosingTag(shim, "script")}</script>` : "";
    const combined = `<meta http-equiv="Content-Security-Policy" content="${POPUP_CSP}">` + shimTag;
    return insertAtDocumentHead(html, combined);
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
 * Revoke blob: URLs created while inlining a popup/options page. Accepts
 * the iframe (URLs read from its `__sfBlobUrls` property, which is then
 * cleared) or a bare array of URL strings.
 */
export function revokeExtensionPopupBlobUrls(target: unknown): void {
    let urls: string[] = [];
    let holder: Record<string, unknown> | null = null;
    if (Array.isArray(target)) {
        urls = target.filter((value): value is string => typeof value === "string");
    } else if (target && typeof target === "object") {
        holder = target as Record<string, unknown>;
        const attached = holder.__sfBlobUrls;
        if (Array.isArray(attached)) {
            urls = attached.filter((value): value is string => typeof value === "string");
        }
    }
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
        for (const url of urls) {
            try {
                URL.revokeObjectURL(url);
            } catch {
                // best effort
            }
        }
    }
    if (holder) {
        try {
            holder.__sfBlobUrls = [];
        } catch {
            // read-only holder: URLs were still revoked above
        }
    }
}

export const revokePopupBlobUrls = revokeExtensionPopupBlobUrls;
export const revokeSfBlobUrls = revokeExtensionPopupBlobUrls;

/**
 * Render the extension's action popup into `container` as a sandboxed
 * `srcdoc` iframe running the page with the popup CSP and the `chrome.*`
 * content shim injected ahead of its own scripts. Returns false (leaving
 * `container` untouched) when the extension has no readable popup. Blob
 * URLs created for inlined assets are attached to the iframe as
 * `__sfBlobUrls` (revoke with {@link revokeExtensionPopupBlobUrls}).
 */
export async function renderExtensionPopup(
    container: HTMLElement,
    ext: InstalledExtension,
    opts?: ExtensionActionPopupOptions
): Promise<boolean> {
    const blobUrls: string[] = [];
    try {
        if (!container || !ext || typeof ext.id !== "string" || !ext.id) return false;

        const trackBlobUrl = (url: string, path: string): void => {
            blobUrls.push(url);
            try {
                opts?.onBlobUrl?.(url, path);
            } catch {
                // caller tracking is best-effort
            }
        };
        const detailed = await extensionActionPopupDetailed(ext, {
            ...opts,
            onBlobUrl: trackBlobUrl
        });
        if (detailed.status === "missing-file") {
            console.warn(ext.id, detailed.path);
            revokeExtensionPopupBlobUrls(blobUrls);
            return false;
        }
        if (detailed.status !== "ok") return false;
        if (!detailed.html || !detailed.html.trim()) return false;

        const doc = container.ownerDocument ?? (typeof document !== "undefined" ? document : null);
        if (!doc || typeof doc.createElement !== "function") {
            revokeExtensionPopupBlobUrls(blobUrls);
            return false;
        }

        const iframe = doc.createElement("iframe") as HTMLIFrameElement;
        const html = await injectPopupCspAndShim(detailed.html, ext, opts, trackBlobUrl);

        try {
            (iframe as unknown as Record<string, unknown>).__sfBlobUrls = blobUrls;
        } catch {
            // attachment is best-effort; URLs simply leak on iframe removal
        }

        try {
            iframe.setAttribute("sandbox", POPUP_SANDBOX);
        } catch {
            // property assignment below still applies it in DOM implementations
        }
        try {
            iframe.sandbox = POPUP_SANDBOX;
        } catch {
            // attribute above already applies it
        }

        if (detailed.title) {
            try {
                iframe.title = detailed.title;
            } catch {
                // title attribute below still applies it
            }
            try {
                iframe.setAttribute("title", detailed.title);
            } catch {
                // non-fatal
            }
        }

        try {
            iframe.srcdoc = html;
        } catch {
            // attribute assignment below still applies it
        }
        try {
            iframe.setAttribute("srcdoc", html);
        } catch {
            // property above already applies it
        }

        try {
            iframe.style.border = "none";
            iframe.style.width = "100%";
            iframe.style.height = "100%";
        } catch {
            // sizing is cosmetic; ignore exotic iframe objects
        }

        let appended = false;
        try {
            if (typeof container.appendChild === "function") {
                clearContainer(container);
                container.appendChild(iframe);
                appended = true;
            }
        } catch {
            appended = false;
        }
        if (!appended) {
            try {
                container.replaceChildren(iframe);
                appended = true;
            } catch {
                appended = false;
            }
        }
        if (!appended) revokeExtensionPopupBlobUrls(blobUrls);

        return appended;
    } catch {
        revokeExtensionPopupBlobUrls(blobUrls);
        return false;
    }
}
