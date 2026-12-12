/**
 * OneTab-style collapsed tab lists: collapse the open tabs into one saved,
 * searchable list and restore them later. Pure/deterministic when `now`/`id`
 * are injected; no DOM or Astro dependencies.
 *
 * Decisions (also pinned by oneTab.test.mjs):
 * - Page validation mirrors SavedPage in ../browserData: http/https only, no
 *   username/password, canonical `URL.href`, title truncated to 200 chars
 *   (blank title falls back to the hostname), visitedAt finite and >= 0.
 * - Collapse/import default a missing visitedAt to `now`; parse/restore
 *   default it to 0. List titles are trimmed/sliced to 200; ids are trimmed/
 *   sliced to 200 and default to `onetab-<now>` when not injected.
 * - Default list title is `Tabs <YYYY-MM-DD>` from `now`; a merged list of
 *   2+ sources defaults to `Merged tabs <YYYY-MM-DD>`, a single source keeps
 *   its title.
 * - Dedupe is by canonical URL, first occurrence wins (collapse/parse/
 *   import order; merge follows the order of `ids`, not visitedAt).
 * - parseOneTabLists accepts an array or a JSON string, drops lists with no
 *   valid pages, and caps at MAX_LISTS lists / MAX_PAGES_PER_LIST pages.
 * - Search is case-insensitive substring over list title, page title and
 *   page URL. A list-title match returns all pages as matches; otherwise
 *   matches are the matching pages (the full list is still returned). A
 *   blank query returns every list with all pages as matches.
 * - Merge/import accept either positional `title, now, id` or one options
 *   object `{ title, now, id }`.
 * - Text export joins `<title> — <url>` (em dash) lines; import also accepts
 *   `<title> - <url>` and bare-URL lines, splitting on the last separator.
 */

export interface OneTabPage {
    url: string;
    title: string;
    visitedAt: number;
}

export interface OneTabList {
    id: string;
    title: string;
    createdAt: number;
    pages: OneTabPage[];
}

export interface OneTabSearchResult {
    list: OneTabList;
    matches: OneTabPage[];
}

export interface OneTabTabInput {
    url: string;
    title?: string;
    visitedAt?: number;
}

export interface CollapseTabsOptions {
    title?: string;
    now?: number;
    id?: string;
}

export interface MergeOneTabListsOptions {
    title?: string;
    now?: number;
    id?: string;
}

export interface ImportOneTabListOptions {
    title?: string;
    now?: number;
    id?: string;
}

export const MAX_LISTS = 100;
export const MAX_PAGES_PER_LIST = 500;

const MAX_TITLE_LENGTH = 200;
const MAX_LIST_TITLE_LENGTH = 200;
const MAX_ID_LENGTH = 200;
const MAX_URL_LENGTH = 4096;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeUrl(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
    try {
        const url = new URL(trimmed);
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        if (url.username || url.password) return null;
        return url.href;
    } catch {
        return null;
    }
}

function hostnameOf(url: string): string {
    try {
        return new URL(url).hostname || url;
    } catch {
        return url;
    }
}

function sanitizePageTitle(value: unknown, url: string): string {
    if (typeof value === "string") {
        const cleaned = value.replace(CONTROL_CHARS, " ").slice(0, MAX_TITLE_LENGTH).trim();
        if (cleaned) return cleaned;
    }
    return hostnameOf(url).slice(0, MAX_TITLE_LENGTH);
}

function sanitizeFiniteTime(value: unknown, fallback: number): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : fallback;
}

function resolveNow(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : Date.now();
}

function dateStamp(now: number): string {
    try {
        return new Date(now).toISOString().slice(0, 10);
    } catch {
        return new Date(0).toISOString().slice(0, 10);
    }
}

function sanitizeListTitle(value: unknown, fallback: string): string {
    if (typeof value === "string") {
        const cleaned = value
            .replace(CONTROL_CHARS, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, MAX_LIST_TITLE_LENGTH)
            .trimEnd();
        if (cleaned) return cleaned;
    }
    return fallback.slice(0, MAX_LIST_TITLE_LENGTH);
}

function sanitizeId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const cleaned = value.trim().slice(0, MAX_ID_LENGTH).trimEnd();
    return cleaned || null;
}

function resolveListId(value: unknown, now: number): string {
    return sanitizeId(value) ?? `onetab-${now}`;
}

function resolveTitleNowId(value: unknown, now: unknown, id: unknown): { title: unknown; now: unknown; id: unknown } {
    if (typeof value === "string") return { title: value, now, id };
    if (isRecord(value)) {
        return {
            title: value.title,
            now: now !== undefined ? now : value.now,
            id: id !== undefined ? id : value.id,
        };
    }
    return { title: undefined, now, id };
}

function sanitizePages(value: unknown, fallbackVisitedAt: number): OneTabPage[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const pages: OneTabPage[] = [];
    for (const entry of value) {
        if (!isRecord(entry)) continue;
        const url = sanitizeUrl(entry.url);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        pages.push({
            url,
            title: sanitizePageTitle(entry.title, url),
            visitedAt: sanitizeFiniteTime(entry.visitedAt, fallbackVisitedAt),
        });
        if (pages.length >= MAX_PAGES_PER_LIST) break;
    }
    return pages;
}

function copyPage(page: OneTabPage): OneTabPage {
    return { url: page.url, title: page.title, visitedAt: page.visitedAt };
}

export function collapseTabsToList(
    tabs: readonly OneTabTabInput[],
    opts?: CollapseTabsOptions,
): OneTabList | null {
    const now = resolveNow(opts?.now);
    const pages = sanitizePages(tabs, now);
    if (!pages.length) return null;
    return {
        id: resolveListId(opts?.id, now),
        title: sanitizeListTitle(opts?.title, `Tabs ${dateStamp(now)}`),
        createdAt: now,
        pages,
    };
}

export function parseOneTabLists(raw: unknown): OneTabList[] {
    let value: unknown = raw;
    if (typeof value === "string") {
        const trimmed = value.trim();
        if (!trimmed) return [];
        try {
            value = JSON.parse(trimmed);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(value)) return [];
    const seenIds = new Set<string>();
    const lists: OneTabList[] = [];
    for (const entry of value) {
        if (!isRecord(entry)) continue;
        const id = sanitizeId(entry.id);
        if (!id || seenIds.has(id)) continue;
        const pages = sanitizePages(entry.pages, 0);
        if (!pages.length) continue;
        seenIds.add(id);
        const createdAt = sanitizeFiniteTime(entry.createdAt, 0);
        lists.push({
            id,
            title: sanitizeListTitle(entry.title, createdAt ? `Tabs ${dateStamp(createdAt)}` : "Untitled tabs"),
            createdAt,
            pages,
        });
        if (lists.length >= MAX_LISTS) break;
    }
    return lists;
}

export function serializeOneTabLists(lists: readonly OneTabList[]): string {
    return JSON.stringify(parseOneTabLists(lists));
}

export function restorePages(list: OneTabList): OneTabPage[] {
    if (!isRecord(list)) return [];
    return sanitizePages(list.pages, 0);
}

export function searchOneTabLists(lists: readonly OneTabList[], query: string): OneTabSearchResult[] {
    const sanitized = parseOneTabLists(lists);
    const needle = typeof query === "string" ? query.trim().toLowerCase() : "";
    if (!needle) {
        return sanitized.map((list) => ({ list, matches: list.pages.map(copyPage) }));
    }
    const results: OneTabSearchResult[] = [];
    for (const list of sanitized) {
        if (list.title.toLowerCase().includes(needle)) {
            results.push({ list, matches: list.pages.map(copyPage) });
            continue;
        }
        const matches = list.pages
            .filter((page) => page.title.toLowerCase().includes(needle) || page.url.toLowerCase().includes(needle))
            .map(copyPage);
        if (matches.length) results.push({ list, matches });
    }
    return results;
}

export function mergeOneTabLists(
    lists: readonly OneTabList[],
    ids: readonly string[],
    titleOrOpts?: string | MergeOneTabListsOptions,
    now?: number,
    id?: string,
): OneTabList | null {
    if (!Array.isArray(ids)) return null;
    const opts = resolveTitleNowId(titleOrOpts, now, id);
    const resolvedNow = resolveNow(opts.now);
    const byId = new Map(parseOneTabLists(lists).map((list) => [list.id, list]));
    const seenIds = new Set<string>();
    const seenUrls = new Set<string>();
    const pages: OneTabPage[] = [];
    const sources: OneTabList[] = [];
    for (const rawId of ids) {
        const wanted = sanitizeId(rawId);
        if (!wanted || seenIds.has(wanted)) continue;
        seenIds.add(wanted);
        const source = byId.get(wanted);
        if (!source) continue;
        sources.push(source);
        for (const page of source.pages) {
            if (seenUrls.has(page.url)) continue;
            seenUrls.add(page.url);
            pages.push(copyPage(page));
            if (pages.length >= MAX_PAGES_PER_LIST) break;
        }
        if (pages.length >= MAX_PAGES_PER_LIST) break;
    }
    if (!pages.length) return null;
    const fallbackTitle = sources.length === 1 ? sources[0].title : `Merged tabs ${dateStamp(resolvedNow)}`;
    return {
        id: resolveListId(opts.id, resolvedNow),
        title: sanitizeListTitle(opts.title, fallbackTitle),
        createdAt: resolvedNow,
        pages,
    };
}

export function exportListAsText(list: OneTabList): string {
    return restorePages(list)
        .map((page) => `${page.title} \u2014 ${page.url}`)
        .join("\n");
}

export function importListFromText(
    text: string,
    titleOrOpts?: string | ImportOneTabListOptions,
    now?: number,
    id?: string,
): OneTabList | null {
    if (typeof text !== "string") return null;
    const opts = resolveTitleNowId(titleOrOpts, now, id);
    const resolvedNow = resolveNow(opts.now);
    const seen = new Set<string>();
    const pages: OneTabPage[] = [];
    for (const rawLine of text.split(/\r\n|\n|\r/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const emIndex = line.lastIndexOf(" \u2014 ");
        const hyphenIndex = line.lastIndexOf(" - ");
        const separatorIndex = Math.max(emIndex, hyphenIndex);
        let candidateUrl: string;
        let candidateTitle: unknown;
        if (separatorIndex >= 0) {
            candidateUrl = line.slice(separatorIndex + 3).trim();
            candidateTitle = line.slice(0, separatorIndex);
            if (!candidateUrl || /\s/.test(candidateUrl)) continue;
        } else {
            if (/\s/.test(line)) continue;
            candidateUrl = line;
            candidateTitle = undefined;
        }
        const url = sanitizeUrl(candidateUrl);
        if (!url || seen.has(url)) continue;
        seen.add(url);
        pages.push({
            url,
            title: sanitizePageTitle(candidateTitle, url),
            visitedAt: resolvedNow,
        });
        if (pages.length >= MAX_PAGES_PER_LIST) break;
    }
    if (!pages.length) return null;
    return {
        id: resolveListId(opts.id, resolvedNow),
        title: sanitizeListTitle(opts.title, `Tabs ${dateStamp(resolvedNow)}`),
        createdAt: resolvedNow,
        pages,
    };
}
