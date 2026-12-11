export interface SavedPage {
    url: string;
    title: string;
    visitedAt: number;
    folder?: string;
    // Session-restore metadata (only preserved for session entries).
    pinned?: boolean;
    groupColor?: string;
    groupName?: string;
    zoom?: number;
    discarded?: boolean;
    active?: boolean;
    collapsed?: boolean;
}

// Reading List entries: saved-for-later pages, distinct from bookmarks
// (no folder). `visitedAt` is when the page was added to the list.
export interface ReadingPage {
    url: string;
    title: string;
    visitedAt: number;
    read: boolean;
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
export const MAX_READING_LIST = 500;
export const BOOKMARKS_BAR_FOLDER = "Bookmarks bar";
export const OTHER_BOOKMARKS_FOLDER = "Other bookmarks";
export const MAX_BOOKMARK_FOLDER_LENGTH = 64;

export function sanitizeBookmarkFolder(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_BOOKMARK_FOLDER_LENGTH)
        .trimEnd();
    if (!cleaned) return undefined;
    const lower = cleaned.toLocaleLowerCase();
    if (lower === BOOKMARKS_BAR_FOLDER.toLocaleLowerCase()) return BOOKMARKS_BAR_FOLDER;
    if (lower === OTHER_BOOKMARKS_FOLDER.toLocaleLowerCase()) return OTHER_BOOKMARKS_FOLDER;
    return cleaned;
}

// Canonical rule: no folder field means the Bookmarks bar (legacy data).
export function bookmarkFolder(page: SavedPage): string {
    return sanitizeBookmarkFolder(page.folder) ?? BOOKMARKS_BAR_FOLDER;
}

export function bookmarkFolderNames(pages: SavedPage[]): string[] {
    const names = [BOOKMARKS_BAR_FOLDER, OTHER_BOOKMARKS_FOLDER];
    const seen = new Set(names.map((name) => name.toLocaleLowerCase()));
    for (const page of pages) {
        const folder = sanitizeBookmarkFolder(page.folder);
        if (!folder) continue;
        const key = folder.toLocaleLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        names.push(folder);
    }
    return names;
}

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

const SESSION_GROUP_COLORS = new Set(["blue", "cyan", "purple", "green", "yellow", "red"]);

export function savedPages(value: unknown, limit: number, includeFolder = false, includeSessionMeta = false): SavedPage[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const pages: SavedPage[] = [];
    for (const entry of value) {
        if (!entry || typeof entry !== "object") continue;
        const url = webUrl(entry.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        const folder = includeFolder ? sanitizeBookmarkFolder(entry.folder) : undefined;
        const page: SavedPage = {
            url,
            title: typeof entry.title === "string" ? entry.title.slice(0, 200) : new URL(url).hostname,
            visitedAt: typeof entry.visitedAt === "number" && Number.isFinite(entry.visitedAt)
                ? Math.max(0, entry.visitedAt) : 0,
            ...(folder && folder !== BOOKMARKS_BAR_FOLDER ? { folder } : {}),
        };
        if (includeSessionMeta) {
            const record = entry as Record<string, unknown>;
            if (record.pinned === true) page.pinned = true;
            if (typeof record.groupColor === "string" && SESSION_GROUP_COLORS.has(record.groupColor)) {
                page.groupColor = record.groupColor;
            }
            if (typeof record.groupName === "string") {
                const groupName = record.groupName
                    .replace(/[\u0000-\u001f\u007f-\u009f"\\]/g, " ")
                    .replace(/\s+/g, " ")
                    .trim()
                    .slice(0, 32)
                    .trimEnd();
                if (groupName) page.groupName = groupName;
            }
            if (typeof record.zoom === "number" && Number.isFinite(record.zoom)) {
                page.zoom = Math.max(50, Math.min(200, Math.round(record.zoom)));
            }
            if (record.discarded === true) page.discarded = true;
            if (record.active === true) page.active = true;
            if (record.collapsed === true) page.collapsed = true;
        }
        pages.push(page);
        if (pages.length >= limit) break;
    }
    return pages;
}

// Sanitize a stored Reading List with the same whitelist rules as saved
// pages, preserving each entry's literal-true `read` flag (first entry per
// canonical URL wins) and stripping bookmark folders.
export function readingPages(value: unknown, limit = MAX_READING_LIST): ReadingPage[] {
    if (!Array.isArray(value)) return [];
    const readByUrl = new Map<string, boolean>();
    for (const entry of value) {
        if (!entry || typeof entry !== "object") continue;
        const url = webUrl((entry as { url?: unknown }).url);
        if (url && !readByUrl.has(url)) {
            readByUrl.set(url, (entry as { read?: unknown }).read === true);
        }
    }
    return savedPages(value, limit).map((page) => ({
        url: page.url,
        title: page.title,
        visitedAt: page.visitedAt,
        read: readByUrl.get(page.url) ?? false,
    }));
}

export function readBrowserData(raw: string | null): BrowserData {
    const empty: BrowserData = { version: 1, saveVisits: false, bookmarks: [], history: [], session: [] };
    try {
        const value = JSON.parse(raw ?? "null");
        if (!value || value.version !== 1) return empty;
        return {
            version: 1,
            saveVisits: value.saveVisits === true,
            bookmarks: savedPages(value.bookmarks, MAX_BOOKMARKS, true),
            history: value.saveVisits === true ? savedPages(value.history, MAX_HISTORY) : [],
            session: value.saveVisits === true ? savedPages(value.session, MAX_TABS, false, true) : [],
        };
    } catch {
        return empty;
    }
}
