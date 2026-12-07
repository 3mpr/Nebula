export interface SavedPage {
    url: string;
    title: string;
    visitedAt: number;
}

export interface BrowserData {
    version: 1;
    saveVisits: boolean;
    bookmarks: SavedPage[];
    history: SavedPage[];
    session: SavedPage[];
}

export const MAX_TABS = 12;
export const MAX_BOOKMARKS = 200;
export const MAX_HISTORY = 500;

export function webUrl(value: unknown): string | null {
    if (typeof value !== "string" || value.length > 4096) return null;
    try {
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
        return url.href;
    } catch {
        return null;
    }
}

export function resolveAddress(input: string, template: string): string {
    const value = input.trim();
    if (!value) throw new Error("Enter a web address or search query.");
    if (value.length > 4096) throw new Error("This address or search query is too long.");
    const direct = webUrl(value);
    if (direct) return direct;
    // Host:port is not a URL scheme. All other explicit non-web schemes are refused.
    const searchOperator = /^(?:site|filetype|ext|intitle|allintitle|inurl|allinurl|intext|allintext|before|after):/i.test(value);
    if (/^[a-z][a-z\d+.-]*:/i.test(value) && !/^[\w.-]+:\d+(?:[/?#]|$)/.test(value) && !searchOperator) {
        throw new Error("Only HTTP and HTTPS web addresses are supported.");
    }
    if (!searchOperator && !/\s/.test(value)) {
        const candidate = webUrl(`https://${value}`);
        if (candidate) {
            const host = new URL(candidate).hostname;
            if (host.includes(".") || host === "localhost" || host.startsWith("[")) return candidate;
        }
    }
    const result = webUrl(template.replace("%s", encodeURIComponent(value)));
    if (!result) throw new Error("The selected search engine is not configured correctly.");
    return result;
}

export function savedPages(value: unknown, limit: number): SavedPage[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const pages: SavedPage[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== "object") continue;
        const url = webUrl(entry.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        pages.push({
            url,
            title: typeof entry.title === "string" ? entry.title.slice(0, 200) : new URL(url).hostname,
            visitedAt: typeof entry.visitedAt === "number" && Number.isFinite(entry.visitedAt)
                ? Math.max(0, entry.visitedAt) : 0,
        });
        if (pages.length >= limit) break;
    }
    return pages;
}

export function readBrowserData(raw: string | null): BrowserData {
    const empty: BrowserData = { version: 1, saveVisits: false, bookmarks: [], history: [], session: [] };
    try {
        const value = JSON.parse(raw ?? "null");
        if (!value || value.version !== 1) return empty;
        return {
            version: 1,
            saveVisits: value.saveVisits === true,
            bookmarks: savedPages(value.bookmarks, MAX_BOOKMARKS),
            history: value.saveVisits === true ? savedPages(value.history, MAX_HISTORY) : [],
            session: value.saveVisits === true ? savedPages(value.session, MAX_TABS) : [],
        };
    } catch {
        return empty;
    }
}
