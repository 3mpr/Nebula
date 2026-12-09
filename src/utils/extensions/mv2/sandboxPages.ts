/**
 * Manifest V2 sandbox page helpers.
 *
 * Reads `manifest.sandbox.pages`, the list of extension pages declared
 * to run in a sandboxed context. Invalid shapes never throw: missing or
 * malformed manifests yield an empty list / no match.
 */

function normalizeSandboxPath(path: string): string {
    let normalized = path;
    while (normalized.startsWith("./") || normalized.startsWith("/")) {
        normalized = normalized.startsWith("./") ? normalized.slice(2) : normalized.slice(1);
    }
    return normalized;
}

/**
 * Returns the declared sandbox pages (`manifest.sandbox.pages`) as a
 * deduped string array, preserving first-seen order and the original
 * entry spelling. Returns [] when the manifest, `sandbox`, or `pages`
 * is missing or of the wrong shape; non-string and blank entries are
 * skipped.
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
            if (typeof page !== "string" || page.trim() === "" || seen.has(page)) continue;
            seen.add(page);
            result.push(page);
        }
        return result;
    } catch {
        return [];
    }
}

/**
 * Tests whether `path` is one of the manifest's declared sandbox pages.
 * Leading "./" and "/" prefixes are normalized away on both the given
 * path and each declared page before comparing, so e.g. "./sandbox.html",
 * "/sandbox.html", and "sandbox.html" are all equivalent.
 */
export function isSandboxPage(manifest: any, path: string): boolean {
    try {
        if (typeof path !== "string") return false;
        const normalizedPath = normalizeSandboxPath(path);
        if (normalizedPath === "") return false;
        return sandboxPagesFor(manifest).some(
            (page) => normalizeSandboxPath(page) === normalizedPath
        );
    } catch {
        return false;
    }
}
