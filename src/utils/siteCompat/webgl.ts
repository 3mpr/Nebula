/**
 * Pure content-type correction table for WebGL/WASM-heavy proxied pages.
 *
 * This mirrors the decision logic of `withCorrectedMime` in
 * `public/sw.js` (which only runs on same-origin static assets) and extends
 * it with `.wasm -> application/wasm`. The extension matters because
 * `WebAssembly.instantiateStreaming` rejects any response whose
 * content-type is not exactly `application/wasm`; CDNs that serve `.wasm`
 * as `application/octet-stream` (or `text/plain`) through the proxy break
 * streaming compilation, and loaders without an `instantiate()` fallback
 * fail outright.
 *
 * Correction policy (identical to the SW helper): only rescue a missing or
 * generic type (`text/plain` / `application/octet-stream`). A response that
 * already carries the correct essence, or any other specific type (e.g. an
 * HTML error fallback), is left untouched.
 *
 * Every export is total: invalid input yields `null`/`""`, never a throw.
 */

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".wasm": "application/wasm"
};

/** Lowercase extension (including the dot) of a pathname, `""` if none. */
export function pathnameExtension(pathname: string): string {
    if (typeof pathname !== "string" || !pathname) return "";
    const bare = pathname.split(/[?#]/, 1)[0].toLowerCase();
    const match = /\.([a-z0-9]+)$/.exec(bare);
    return match ? `.${match[1]}` : "";
}

/** Desired content-type for a pathname's extension, or `null` if unlisted. */
export function desiredContentTypeForPathname(pathname: string): string | null {
    return MIME_BY_EXTENSION[pathnameExtension(pathname)] ?? null;
}

/** True when a content-type is missing or a generic placeholder type. */
export function isGenericContentType(currentContentType: string | null | undefined): boolean {
    const current = (currentContentType ?? "").trim().toLowerCase();
    return (
        current === "" ||
        current.startsWith("text/plain") ||
        current.startsWith("application/octet-stream")
    );
}

/**
 * Returns the corrected content-type for `pathname` when the current type
 * is missing/generic and the extension has a known desired type; otherwise
 * `null` (leave the response untouched).
 */
export function correctedContentType(
    pathname: string,
    currentContentType: string | null | undefined
): string | null {
    const desired = desiredContentTypeForPathname(pathname);
    if (!desired) return null;
    const current = (currentContentType ?? "").trim().toLowerCase();
    const essence = desired.split(";")[0];
    if (current.includes(essence)) return null;
    if (desired.startsWith("text/javascript") && current.includes("javascript")) return null;
    if (!isGenericContentType(current)) return null;
    return desired;
}

/**
 * Effective target pathname of a (possibly proxied) URL. Scramjet stores the
 * real target URL-encoded as the last pathname segment, so a proxied
 * request for `.../module.wasm?v=2` has a pathname ending in the encoded
 * segment; decoding it and re-parsing yields the real pathname (query
 * stripped). Direct URLs return their own pathname. Never throws.
 */
export function targetPathnameFromUrl(urlString: string): string {
    if (typeof urlString !== "string" || !urlString) return "";
    try {
        const parsed = new URL(urlString);
        const segment = parsed.pathname.slice(parsed.pathname.lastIndexOf("/") + 1);
        if (segment) {
            try {
                const decoded = decodeURIComponent(segment);
                if (/^https?:\/\//i.test(decoded)) {
                    try {
                        return new URL(decoded).pathname;
                    } catch {
                        // Malformed decoded target: fall through to the raw pathname.
                    }
                }
            } catch {
                // Malformed percent-escapes: fall through to the raw pathname.
            }
        }
        return parsed.pathname;
    } catch {
        return urlString.split(/[?#]/, 1)[0] ?? "";
    }
}

/**
 * `correctedContentType` keyed by a full (direct or proxied) request URL
 * instead of a bare pathname.
 */
export function correctedContentTypeForUrl(
    urlString: string,
    currentContentType: string | null | undefined
): string | null {
    return correctedContentType(targetPathnameFromUrl(urlString), currentContentType);
}
