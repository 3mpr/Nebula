/**
 * Manifest V2 sandbox page helpers.
 *
 * Reads `manifest.sandbox.pages`, the list of extension pages declared
 * to run in a sandboxed context. Invalid shapes never throw: missing or
 * malformed manifests yield an empty list / no match.
 *
 * Every entry (and every queried path) is normalized the same way:
 * trimmed, backslashes converted to `/`, any query/fragment stripped, a
 * `chrome-extension://<any-id>/` prefix stripped, tolerant per-segment
 * percent-decoding, and `./` / `../` resolution via a clamped stack.
 * `sandboxPagesFor` returns the normalized entries, deduped after
 * normalization (first-seen order preserved), with empties dropped.
 */

function safeDecode(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

function normalizeSandboxPath(path: unknown): string {
    if (typeof path !== "string") return "";
    let normalized = path.trim();
    if (normalized === "") return "";
    normalized = normalized.replace(/\\/g, "/");
    const queryIndex = normalized.indexOf("?");
    const fragmentIndex = normalized.indexOf("#");
    let cut = normalized.length;
    if (queryIndex !== -1) cut = Math.min(cut, queryIndex);
    if (fragmentIndex !== -1) cut = Math.min(cut, fragmentIndex);
    normalized = normalized.slice(0, cut);
    normalized = normalized.replace(/^chrome-extension:\/\/[^/]+(?:\/|$)/i, "");
    if (normalized.trim() === "") return "";
    const stack: string[] = [];
    for (const rawSegment of normalized.split("/")) {
        // Re-split after decoding so encoded separators (%2F) and encoded
        // dot segments (%2e%2e) normalize like their literal forms.
        for (const segment of safeDecode(rawSegment).split("/")) {
            if (segment === "" || segment === ".") continue;
            if (segment === "..") {
                stack.pop();
                continue;
            }
            stack.push(segment);
        }
    }
    return stack.join("/");
}

/**
 * Returns the declared sandbox pages (`manifest.sandbox.pages`) normalized
 * (see above) and deduped after normalization, preserving first-seen
 * order. Returns [] when the manifest, `sandbox`, or `pages` is missing
 * or of the wrong shape; non-string and blank entries are skipped.
 */
export function sandboxPagesFor(manifest: any): string[] {
    try {
        if (!manifest || typeof manifest !== "object") return [];
        const sandbox = manifest.sandbox;
        if (!sandbox || typeof sandbox !== "object") return [];
        const pages = sandbox.pages;
        if (!Array.isArray(pages)) return [];

        const seen = new Set<string>();
        const result: string[] = [];
        for (const page of pages) {
            if (typeof page !== "string") continue;
            const normalized = normalizeSandboxPath(page);
            if (normalized === "" || seen.has(normalized)) continue;
            seen.add(normalized);
            result.push(normalized);
        }
        return result;
    } catch {
        return [];
    }
}

/**
 * Tests whether `pageOrUrl` is one of the manifest's declared sandbox
 * pages. The input is normalized exactly like declared entries (so e.g.
 * "./sandbox.html", "/sandbox.html", "chrome-extension://<id>/sandbox.html",
 * and "sandbox.html?x=1" are all equivalent).
 */
export function isSandboxPage(manifest: any, path: string): boolean {
    try {
        if (typeof path !== "string") return false;
        const normalizedPath = normalizeSandboxPath(path);
        if (normalizedPath === "") return false;
        return sandboxPagesFor(manifest).includes(normalizedPath);
    } catch {
        return false;
    }
}
