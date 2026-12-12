import localforage from "localforage";
import { partitionKeyForTopLevel } from "./partitionedCookies";

/**
 * Host-side backing store for the `chrome.cookies`, `chrome.downloads`,
 * `chrome.history`, and `chrome.bookmarks` APIs.
 *
 * Everything here is extension-scoped (keyed by extension id) and persisted
 * through a single localforage instance named
 * `superfission-ext-browserdata`, with one key per extension/kind
 * (`${extId}:cookies`, `${extId}:downloads`, `${extId}:history`,
 * `${extId}:bookmarks`).
 *
 * Limitations (v1):
 * - Cookies: this jar only holds cookies extensions set/get through this
 *   API. It cannot read the real browser cookies of proxied (Scramjet)
 *   sites, and `Set-Cookie` response headers cannot be intercepted here
 *   because Scramjet owns the network stack. A workspace callback
 *   (`getCookiesForUrl`, see the host) may later sync real cookies in.
 *   Session cookies live only in memory; persistent cookies are stored.
 * - Downloads: `download()` triggers a real browser download from the
 *   host page (fetch -> blob -> object URL for data/blob/same-origin
 *   URLs, otherwise a direct anchor click), but pause/resume/cancel
 *   only flip bookkeeping state. `show()`/`open()` cannot open the OS
 *   downloads folder or file from a web page and are bookkeeping no-ops.
 * - History: this is the host's own visit list, appended via
 *   `history.addUrl`. The workspace's real browsing history is not
 *   consulted unless a workspace callback is wired in later.
 * - Events: mutations queue event payloads retrievable via
 *   `drainEvents()`. Delivery to shim `onChanged`/`onCreated`/...
 *   listeners is not wired in v1; the queue is capped so it cannot
 *   grow without bound in the meantime.
 */

export const BROWSER_DATA_STORAGE_NAME = "superfission-ext-browserdata";
export const DEFAULT_COOKIE_STORE_ID = "0";

export interface BrowserDataStorage {
    getItem<T = any>(key: string): Promise<T | null>;
    setItem<T = any>(key: string, value: T): Promise<T>;
    removeItem?(key: string): Promise<void>;
    keys?(): Promise<string[]>;
}

export type TriggerDownloadFn = (
    url: string,
    filename: string,
    options?: Record<string, any>
) => Promise<number | void> | number | void;

export interface BrowserDataOptions {
    storage?: BrowserDataStorage | (() => BrowserDataStorage | Promise<BrowserDataStorage>);
    triggerDownload?: TriggerDownloadFn;
    now?: () => number;
    onEvent?: (event: BrowserDataEvent) => void;
}

export interface BrowserDataEvent {
    extId: string;
    kind: "cookies" | "downloads" | "history" | "bookmarks";
    event: string;
    payload: any;
    at: number;
}

export interface ExtensionCookie {
    name: string;
    value: string;
    domain: string;
    hostOnly: boolean;
    path: string;
    secure: boolean;
    httpOnly: boolean;
    session: boolean;
    expirationDate?: number;
    storeId: string;
    sameSite?: string;
    partitioned?: boolean;
    partitionKey?: { topLevelSite: string };
}

export interface CookieGetDetails {
    url?: string;
    name?: string;
    domain?: string;
    path?: string;
    storeId?: string;
    partitionKey?: { topLevelSite?: string };
}

export interface CookieSetDetails {
    url?: string;
    domain?: string;
    name?: string;
    value?: string;
    path?: string;
    secure?: boolean;
    httpOnly?: boolean;
    hostOnly?: boolean;
    session?: boolean;
    expirationDate?: number;
    storeId?: string;
    sameSite?: string;
    partitioned?: boolean;
    partitionKey?: { topLevelSite?: string };
}

export interface CookieRemoveDetails extends CookieGetDetails {}

export interface CookieRemovedInfo {
    name: string;
    url: string;
    hostOnly: boolean;
    path: string;
    storeId: string;
}

export interface CookieStore {
    id: string;
    tabIds: number[];
}

export interface DownloadItem {
    id: number;
    url: string;
    filename: string;
    mime?: string;
    startTime: number;
    endTime?: number;
    bytesReceived: number;
    totalBytes: number;
    fileSize: number;
    state: "in_progress" | "interrupted" | "complete";
    paused: boolean;
    canResume: boolean;
    error?: string;
    danger?: string;
    exists: boolean;
    byExtensionId?: string;
    byExtensionName?: string;
    conflictAction?: string;
    incognito: boolean;
}

export interface DownloadOptions {
    url?: string;
    filename?: string;
    conflictAction?: string;
    saveAs?: boolean;
    headers?: Array<{ name: string; value: string }>;
    body?: string;
    method?: string;
    [key: string]: any;
}

export interface DownloadQuery {
    id?: number;
    ids?: number[];
    url?: string;
    filename?: string;
    state?: string | string[];
    paused?: boolean;
    error?: string;
    danger?: string;
    startedBefore?: number;
    startedAfter?: number;
    endedBefore?: number;
    endedAfter?: number;
    totalBytesGreaterThan?: number;
    totalBytesLessThan?: number;
    fileSizeGreaterThan?: number;
    fileSizeLessThan?: number;
    limit?: number;
    orderBy?: string | string[];
    [key: string]: any;
}

export interface HistoryVisit {
    visitId: number;
    visitTime: number;
    referringVisitId: number;
    transition: string;
}

export interface HistoryItem {
    id: string;
    url: string;
    title: string;
    lastVisitTime: number;
    visitCount: number;
    typedCount: number;
}

export interface HistorySearchQuery {
    text?: string;
    query?: string;
    startTime?: number;
    endTime?: number;
    maxResults?: number;
    [key: string]: any;
}

export interface BookmarkNode {
    id: string;
    parentId?: string;
    index?: number;
    title: string;
    url?: string;
    dateAdded?: number;
    dateGroupModified?: number;
    type?: "bookmark" | "folder";
    children?: BookmarkNode[];
}

export type BookmarkTreeNode = BookmarkNode;

export interface BookmarkCreateDetails {
    parentId?: string;
    index?: number;
    title?: string;
    url?: string;
    type?: string;
    [key: string]: any;
}

export interface BookmarkMoveDestination {
    parentId?: string;
    index?: number;
    [key: string]: any;
}

type AnyRecord = Record<string, any>;
type DataKind = "cookies" | "downloads" | "history" | "bookmarks";

interface StoredCookie {
    name: string;
    value: string;
    domain: string;
    hostOnly: boolean;
    path: string;
    secure: boolean;
    httpOnly: boolean;
    session: boolean;
    expirationDate?: number;
    storeId: string;
    sameSite?: string;
    partitioned?: boolean;
    /** Canonical registrable top-level site when partitioned. */
    partitionKey?: string;
}

interface CookiesState {
    cookies: StoredCookie[];
}

interface DownloadsState {
    nextId: number;
    items: DownloadItem[];
}

interface StoredHistoryEntry extends HistoryItem {
    visits: HistoryVisit[];
}

interface HistoryState {
    nextVisitId: number;
    entries: StoredHistoryEntry[];
}

interface BookmarksState {
    nextId: number;
    tree: BookmarkNode;
}

const MAX_QUEUED_EVENTS = 500;
const SPECIAL_BOOKMARK_IDS = new Set(["0", "1", "2"]);

/* ------------------------------------------------------------------ */
/* Small helpers                                                       */
/* ------------------------------------------------------------------ */

function isRecord(value: unknown): value is AnyRecord {
    return !!value && typeof value === "object" && !Array.isArray(value);
}

function asRecord(value: unknown): AnyRecord {
    return isRecord(value) ? (value as AnyRecord) : {};
}

function clone<T>(value: T): T {
    if (value === null || typeof value !== "object") return value;
    try {
        return JSON.parse(JSON.stringify(value)) as T;
    } catch {
        return value;
    }
}

function strValue(value: unknown): string {
    if (typeof value === "string") return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    return "";
}

function numValue(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseUrl(value: unknown): URL | null {
    const text = strValue(value);
    if (!text) return null;
    try {
        return new URL(text);
    } catch {
        return null;
    }
}

export function normalizeCookieDomain(value: unknown): string {
    let domain = strValue(value).trim().toLowerCase();
    while (domain.startsWith(".")) domain = domain.slice(1);
    while (domain.endsWith(".")) domain = domain.slice(0, -1);
    return domain;
}

function isIpLike(host: string): boolean {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
}

/** True when `host` equals `domain` or is a subdomain of it. */
function hostMatchesCookieDomain(host: string, cookie: StoredCookie): boolean {
    const hostname = normalizeCookieDomain(host);
    const domain = normalizeCookieDomain(cookie.domain);
    if (!hostname || !domain) return false;
    if (cookie.hostOnly) return hostname === domain;
    if (isIpLike(domain)) return hostname === domain;
    return hostname === domain || hostname.endsWith(`.${domain}`);
}

function cookiePathMatches(cookiePath: string, requestPath: string): boolean {
    const path = cookiePath && cookiePath.startsWith("/") ? cookiePath : "/";
    const target = requestPath && requestPath.startsWith("/") ? requestPath : "/";
    if (target === path) return true;
    if (!target.startsWith(path)) return false;
    if (path.endsWith("/")) return true;
    return target.charAt(path.length) === "/";
}

function isExpired(cookie: StoredCookie, nowMs: number): boolean {
    return (
        typeof cookie.expirationDate === "number" &&
        Number.isFinite(cookie.expirationDate) &&
        cookie.expirationDate * 1000 <= nowMs
    );
}

function defaultCookiePath(pathname: string): string {
    if (!pathname || !pathname.startsWith("/")) return "/";
    const lastSlash = pathname.lastIndexOf("/");
    if (lastSlash <= 0) return "/";
    return pathname.slice(0, lastSlash + 1);
}

function canonicalPartitionSite(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
        return partitionKeyForTopLevel(trimmed.includes("://") ? trimmed : `https://${trimmed}`);
    } catch {
        return null;
    }
}

function cookiePartitionSiteOf(details: any): string | null {
    const record = asRecord(details);
    const direct = canonicalPartitionSite(record.topLevelSite);
    if (direct) return direct;
    return canonicalPartitionSite(record.partitionKey);
}

function sameCookieIdentity(a: StoredCookie, b: StoredCookie): boolean {
    return (
        a.name === b.name &&
        normalizeCookieDomain(a.domain) === normalizeCookieDomain(b.domain) &&
        a.path === b.path &&
        a.storeId === b.storeId &&
        Boolean(a.partitioned) === Boolean(b.partitioned) &&
        (a.partitionKey ?? null) === (b.partitionKey ?? null)
    );
}

function toChromeCookie(cookie: StoredCookie): ExtensionCookie {
    const domain = normalizeCookieDomain(cookie.domain);
    const result: ExtensionCookie = {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.hostOnly || isIpLike(domain) ? domain : `.${domain}`,
        hostOnly: cookie.hostOnly,
        path: cookie.path,
        secure: cookie.secure,
        httpOnly: cookie.httpOnly,
        session: cookie.session,
        storeId: cookie.storeId || DEFAULT_COOKIE_STORE_ID,
        sameSite: cookie.sameSite || "unspecified"
    };
    if (typeof cookie.expirationDate === "number" && Number.isFinite(cookie.expirationDate)) {
        result.expirationDate = cookie.expirationDate;
    }
    if (cookie.partitioned) {
        result.partitioned = true;
        if (cookie.partitionKey) result.partitionKey = { topLevelSite: cookie.partitionKey };
    }
    return result;
}

export function cookieMatchesUrl(
    cookie: ExtensionCookie,
    url: string,
    nowMs: number = Date.now()
): boolean {
    const parsed = parseUrl(url);
    if (!parsed) return false;
    const stored: StoredCookie = {
        name: cookie.name,
        value: cookie.value,
        domain: normalizeCookieDomain(cookie.domain),
        hostOnly: Boolean(cookie.hostOnly),
        path: cookie.path || "/",
        secure: Boolean(cookie.secure),
        httpOnly: Boolean(cookie.httpOnly),
        session: Boolean(cookie.session),
        expirationDate: cookie.expirationDate,
        storeId: cookie.storeId || DEFAULT_COOKIE_STORE_ID
    };
    if (isExpired(stored, nowMs)) return false;
    if (!hostMatchesCookieDomain(parsed.hostname, stored)) return false;
    if (!cookiePathMatches(stored.path, parsed.pathname)) return false;
    if (stored.secure && parsed.protocol !== "https:" && parsed.protocol !== "wss:") return false;
    return true;
}

function filenameFromUrl(url: string): string {
    const parsed = parseUrl(url);
    const pathname = parsed ? parsed.pathname : String(url || "").split(/[?#]/)[0];
    const parts = pathname.split("/").filter(Boolean);
    const last = parts.length ? parts[parts.length - 1] : "";
    let decoded = last;
    try {
        decoded = decodeURIComponent(last);
    } catch {
        // keep raw name
    }
    return decoded || "download";
}

const MIME_BY_EXTENSION: Record<string, string> = {
    txt: "text/plain",
    html: "text/html",
    htm: "text/html",
    css: "text/css",
    js: "text/javascript",
    json: "application/json",
    pdf: "application/pdf",
    zip: "application/zip",
    gz: "application/gzip",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    svg: "image/svg+xml",
    mp3: "audio/mpeg",
    mp4: "video/mp4",
    webm: "video/webm",
    wav: "audio/wav",
    csv: "text/csv",
    md: "text/markdown",
    xml: "application/xml"
};

function mimeForFilename(filename: string): string {
    const match = /\.([a-z0-9]+)$/i.exec(filename || "");
    if (!match) return "";
    return MIME_BY_EXTENSION[match[1].toLowerCase()] || "";
}

const DOWNLOAD_ICON_SVG =
    "<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16' viewBox='0 0 16 16'>" +
    "<path fill='%23666' d='M8 1a1 1 0 0 1 1 1v5.17l2.29-2.3a1 1 0 1 1 1.42 1.42l-4 4a1 1 0 0 1-1.42 0l-4-4A1 1 0 1 1 4.71 4.87L7 7.17V2a1 1 0 0 1 1-1z'/>" +
    "<path fill='%23666' d='M2 12a1 1 0 0 1 1-1h10a1 1 0 1 1 0 2H3a1 1 0 0 1-1-1z'/></svg>";

function downloadIconDataUri(): string {
    return `data:image/svg+xml;charset=utf-8,${DOWNLOAD_ICON_SVG}`;
}

/* ------------------------------------------------------------------ */
/* Default real-download trigger (host page context)                   */
/* ------------------------------------------------------------------ */

/**
 * Triggers a real browser download from the host page. Data/blob and
 * same-origin URLs are fetched to a blob first (so `download=` is
 * honoured and the filename sticks); anything else uses a direct
 * anchor click in a new tab (`_blank` so a hostile cross-origin URL
 * that ignores `download=` cannot navigate the host page away).
 * Returns the byte size when a blob was fetched, otherwise void.
 * With no DOM (Node/worker) this quietly resolves.
 */
export async function defaultTriggerDownload(
    url: string,
    filename: string,
    options?: Record<string, any>
): Promise<number | void> {
    const doc: any = (globalThis as any).document;
    if (!doc || typeof doc.createElement !== "function") return undefined;

    let href = url;
    let objectUrl: string | null = null;
    let byteSize: number | undefined;

    const isDataOrBlob = url.startsWith("data:") || url.startsWith("blob:");
    let sameOrigin = false;
    try {
        const loc: any = (globalThis as any).location;
        if (loc && loc.origin && loc.href) {
            sameOrigin = new URL(url, loc.href).origin === loc.origin;
        }
    } catch {
        sameOrigin = false;
    }

    if ((isDataOrBlob || sameOrigin) && typeof fetch === "function") {
        try {
            const init: AnyRecord = {};
            const opts = asRecord(options);
            if (typeof opts.method === "string") init.method = opts.method;
            if (opts.headers !== undefined) init.headers = opts.headers;
            if (opts.body !== undefined) init.body = opts.body;
            const response = await fetch(url, Object.keys(init).length ? init : undefined);
            if (response && (response.ok || isDataOrBlob) && typeof response.blob === "function") {
                const blob = await response.blob();
                byteSize = typeof blob.size === "number" ? blob.size : undefined;
                href = URL.createObjectURL(blob);
                objectUrl = href;
            }
        } catch {
            // fall back to the direct anchor below
            href = url;
            objectUrl = null;
        }
    }

    try {
        const anchor: any = doc.createElement("a");
        anchor.href = href;
        anchor.download = filename;
        anchor.rel = "noopener noreferrer";
        anchor.target = "_blank";
        if (doc.body && typeof doc.body.appendChild === "function") {
            doc.body.appendChild(anchor);
        }
        if (typeof anchor.click === "function") anchor.click();
        if (typeof anchor.remove === "function") anchor.remove();
    } finally {
        if (objectUrl && typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
            const revoke = objectUrl;
            try {
                setTimeout(() => {
                    try {
                        URL.revokeObjectURL(revoke);
                    } catch {
                        // ignore
                    }
                }, 1000);
            } catch {
                // ignore
            }
        }
    }
    return byteSize;
}

/* ------------------------------------------------------------------ */
/* In-memory fallback storage                                          */
/* ------------------------------------------------------------------ */

export function createMemoryBrowserDataStorage(): BrowserDataStorage {
    const data = new Map<string, any>();
    return {
        getItem: async (key: string) => (data.has(key) ? clone(data.get(key)) : null),
        setItem: async (key: string, value: any) => {
            data.set(key, clone(value));
            return value;
        },
        removeItem: async (key: string) => void data.delete(key),
        keys: async () => [...data.keys()]
    };
}

type AnyStorage = {
    getItem(key: string): Promise<any>;
    setItem(key: string, value: any): Promise<any>;
    removeItem?(key: string): Promise<any>;
    keys?(): Promise<string[]>;
};

class LazyDefaultStorage implements BrowserDataStorage {
    private inner: AnyStorage | null = null;
    private useMemory = false;
    private memory = new Map<string, any>();

    private async backend(): Promise<AnyStorage | null> {
        if (this.useMemory) return null;
        if (this.inner) return this.inner;
        try {
            const lf: any = localforage as any;
            const driver = lf && lf.INDEXEDDB !== undefined ? lf.INDEXEDDB : undefined;
            const instance =
                lf && typeof lf.createInstance === "function"
                    ? lf.createInstance({ name: BROWSER_DATA_STORAGE_NAME, driver })
                    : lf;
            if (!instance || typeof instance.getItem !== "function") throw new Error("no backend");
            if (typeof instance.ready === "function") await instance.ready();
            this.inner = instance as AnyStorage;
            return this.inner;
        } catch {
            this.useMemory = true;
            return null;
        }
    }

    async getItem<T = any>(key: string): Promise<T | null> {
        const backend = await this.backend();
        if (!backend) return this.memory.has(key) ? (clone(this.memory.get(key)) as T) : null;
        try {
            return (await backend.getItem(key)) as T | null;
        } catch {
            this.useMemory = true;
            return this.memory.has(key) ? (clone(this.memory.get(key)) as T) : null;
        }
    }

    async setItem<T = any>(key: string, value: T): Promise<T> {
        const backend = await this.backend();
        if (!backend) {
            this.memory.set(key, clone(value));
            return value;
        }
        try {
            await backend.setItem(key, value);
            return value;
        } catch {
            this.useMemory = true;
            this.memory.set(key, clone(value));
            return value;
        }
    }

    async removeItem(key: string): Promise<void> {
        this.memory.delete(key);
        const backend = await this.backend();
        if (backend && typeof backend.removeItem === "function") {
            try {
                await backend.removeItem(key);
            } catch {
                // the memory mirror above is already authoritative
            }
        }
    }

    async keys(): Promise<string[]> {
        const backend = await this.backend();
        if (!backend || typeof backend.keys !== "function") return [...this.memory.keys()];
        try {
            return await backend.keys();
        } catch {
            return [...this.memory.keys()];
        }
    }
}

const lazyDefaultStorage = new LazyDefaultStorage();

/* ------------------------------------------------------------------ */
/* State sanitizers (tolerate corrupt/legacy stored shapes)            */
/* ------------------------------------------------------------------ */

function sanitizeCookie(entry: unknown): StoredCookie | null {
    if (!isRecord(entry)) return null;
    const name = typeof entry.name === "string" ? entry.name : null;
    const domain = normalizeCookieDomain(entry.domain);
    if (name === null || !domain) return null;
    const expirationDate = numValue(entry.expirationDate);
    const cookie: StoredCookie = {
        name,
        value: typeof entry.value === "string" ? entry.value : strValue(entry.value),
        domain,
        hostOnly: Boolean(entry.hostOnly),
        path: typeof entry.path === "string" && entry.path.startsWith("/") ? entry.path : "/",
        secure: Boolean(entry.secure),
        httpOnly: Boolean(entry.httpOnly),
        session:
            entry.session === undefined ? expirationDate === undefined : Boolean(entry.session),
        storeId:
            typeof entry.storeId === "string" && entry.storeId
                ? entry.storeId
                : DEFAULT_COOKIE_STORE_ID,
        sameSite: typeof entry.sameSite === "string" ? entry.sameSite : "unspecified"
    };
    if (expirationDate !== undefined) cookie.expirationDate = expirationDate;
    if (entry.partitioned === true) {
        const site = cookiePartitionSiteOf(entry.partitionKey ?? entry);
        if (site) {
            cookie.partitioned = true;
            cookie.partitionKey = site;
        }
    }
    return cookie;
}

function sanitizeCookiesState(raw: unknown): CookiesState {
    const list = isRecord(raw) && Array.isArray(raw.cookies) ? raw.cookies : [];
    const cookies: StoredCookie[] = [];
    for (const entry of list) {
        const cookie = sanitizeCookie(entry);
        if (cookie) cookies.push(cookie);
    }
    return { cookies };
}

function sanitizeDownloadsState(raw: unknown): DownloadsState {
    const items: DownloadItem[] = [];
    let maxId = 0;
    const list = isRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
    for (const entry of list) {
        if (!isRecord(entry)) continue;
        const id = numValue(entry.id);
        if (id === undefined || !Number.isFinite(id)) continue;
        maxId = Math.max(maxId, Math.floor(id));
        const item: DownloadItem = {
            id: Math.floor(id),
            url: strValue(entry.url),
            filename: strValue(entry.filename) || "download",
            mime: typeof entry.mime === "string" ? entry.mime : "",
            startTime: numValue(entry.startTime) ?? 0,
            bytesReceived: numValue(entry.bytesReceived) ?? 0,
            totalBytes: numValue(entry.totalBytes) ?? -1,
            fileSize: numValue(entry.fileSize) ?? -1,
            state:
                entry.state === "complete" || entry.state === "interrupted"
                    ? entry.state
                    : "in_progress",
            paused: Boolean(entry.paused),
            canResume: Boolean(entry.canResume),
            exists: entry.exists === undefined ? true : Boolean(entry.exists),
            incognito: Boolean(entry.incognito)
        };
        const endTime = numValue(entry.endTime);
        if (endTime !== undefined) item.endTime = endTime;
        if (typeof entry.error === "string" && entry.error) item.error = entry.error;
        if (typeof entry.danger === "string" && entry.danger) item.danger = entry.danger;
        if (typeof entry.byExtensionId === "string") item.byExtensionId = entry.byExtensionId;
        if (typeof entry.byExtensionName === "string") item.byExtensionName = entry.byExtensionName;
        if (typeof entry.conflictAction === "string") item.conflictAction = entry.conflictAction;
        items.push(item);
    }
    const storedNext = isRecord(raw) ? numValue(raw.nextId) : undefined;
    return {
        nextId: Math.max(storedNext !== undefined ? Math.floor(storedNext) : 0, maxId + 1, 1),
        items
    };
}

function sanitizeVisit(entry: unknown): HistoryVisit | null {
    if (!isRecord(entry)) return null;
    const visitId = numValue(entry.visitId);
    if (visitId === undefined) return null;
    return {
        visitId: Math.floor(visitId),
        visitTime: numValue(entry.visitTime) ?? 0,
        referringVisitId: Math.floor(numValue(entry.referringVisitId) ?? 0),
        transition: typeof entry.transition === "string" ? entry.transition : "link"
    };
}

function sanitizeHistoryState(raw: unknown): HistoryState {
    const entries: StoredHistoryEntry[] = [];
    let maxVisitId = 0;
    const list = isRecord(raw) && Array.isArray(raw.entries) ? raw.entries : [];
    for (const entry of list) {
        if (!isRecord(entry)) continue;
        const url = typeof entry.url === "string" ? entry.url : "";
        if (!url) continue;
        const visits: HistoryVisit[] = [];
        if (Array.isArray(entry.visits)) {
            for (const visit of entry.visits) {
                const sanitized = sanitizeVisit(visit);
                if (sanitized) {
                    visits.push(sanitized);
                    maxVisitId = Math.max(maxVisitId, sanitized.visitId);
                }
            }
        }
        entries.push({
            id: url,
            url,
            title: typeof entry.title === "string" ? entry.title : "",
            lastVisitTime: numValue(entry.lastVisitTime) ?? 0,
            visitCount: Math.floor(numValue(entry.visitCount) ?? visits.length),
            typedCount: Math.floor(numValue(entry.typedCount) ?? 0),
            visits
        });
    }
    const storedNext = isRecord(raw) ? numValue(raw.nextVisitId) : undefined;
    return {
        nextVisitId: Math.max(
            storedNext !== undefined ? Math.floor(storedNext) : 0,
            maxVisitId + 1,
            1
        ),
        entries
    };
}

function makeDefaultBookmarksTree(nowMs: number): BookmarkNode[] {
    return [
        {
            id: "0",
            title: "",
            type: "folder",
            children: [
                {
                    id: "1",
                    parentId: "0",
                    index: 0,
                    title: "Bookmarks bar",
                    type: "folder",
                    dateGroupModified: nowMs,
                    children: []
                },
                {
                    id: "2",
                    parentId: "0",
                    index: 1,
                    title: "Other bookmarks",
                    type: "folder",
                    dateGroupModified: nowMs,
                    children: []
                }
            ]
        }
    ];
}

function sanitizeBookmarkNode(entry: unknown): BookmarkNode | null {
    if (!isRecord(entry)) return null;
    const id = typeof entry.id === "string" ? entry.id : null;
    if (!id) return null;
    const isFolder = entry.type === "folder" || typeof entry.url !== "string";
    const node: BookmarkNode = {
        id,
        title: typeof entry.title === "string" ? entry.title : "",
        type: isFolder ? "folder" : "bookmark"
    };
    if (typeof entry.parentId === "string") node.parentId = entry.parentId;
    const index = numValue(entry.index);
    if (index !== undefined) node.index = Math.floor(index);
    if (!isFolder && typeof entry.url === "string") node.url = entry.url;
    const dateAdded = numValue(entry.dateAdded);
    if (dateAdded !== undefined) node.dateAdded = dateAdded;
    const dateGroupModified = numValue(entry.dateGroupModified);
    if (dateGroupModified !== undefined) node.dateGroupModified = dateGroupModified;
    if (isFolder) {
        const children: BookmarkNode[] = [];
        if (Array.isArray(entry.children)) {
            for (const child of entry.children) {
                const sanitized = sanitizeBookmarkNode(child);
                if (sanitized) children.push(sanitized);
            }
        }
        node.children = children;
    }
    return node;
}

function reindexChildren(node: BookmarkNode): void {
    if (!Array.isArray(node.children)) return;
    node.children.forEach((child, position) => {
        child.parentId = node.id;
        child.index = position;
        reindexChildren(child);
    });
}

function sanitizeBookmarksState(raw: unknown, nowMs: number): BookmarksState {
    let maxId = 2;
    let tree: BookmarkNode | undefined;
    const rawTree = isRecord(raw) ? raw.tree : undefined;
    const candidate = Array.isArray(rawTree) ? rawTree[0] : rawTree;
    const root = sanitizeBookmarkNode(candidate);
    if (root && root.id === "0") {
        tree = root;
        if (!Array.isArray(tree.children)) tree.children = [];
        const walk = (node: BookmarkNode): void => {
            maxId = Math.max(maxId, Number.parseInt(node.id, 10) || 0);
            (node.children || []).forEach(walk);
        };
        walk(root);
        reindexChildren(root);
    }
    if (!tree) {
        tree = makeDefaultBookmarksTree(nowMs)[0];
    }
    // Guarantee the two well-known folders exist so defaults never break.
    const children = tree.children || (tree.children = []);
    if (!children.some((child) => child.id === "1")) {
        children.unshift({
            id: "1",
            parentId: "0",
            index: 0,
            title: "Bookmarks bar",
            type: "folder",
            dateGroupModified: nowMs,
            children: []
        });
    }
    if (!children.some((child) => child.id === "2")) {
        children.push({
            id: "2",
            parentId: "0",
            index: children.length,
            title: "Other bookmarks",
            type: "folder",
            dateGroupModified: nowMs,
            children: []
        });
    }
    reindexChildren(tree);
    const storedNext = isRecord(raw) ? numValue(raw.nextId) : undefined;
    return {
        nextId: Math.max(storedNext !== undefined ? Math.floor(storedNext) : 0, maxId + 1, 3),
        tree
    };
}

/* ------------------------------------------------------------------ */
/* Bookmark tree helpers                                               */
/* ------------------------------------------------------------------ */

function flattenBookmarks(root: BookmarkNode): BookmarkNode[] {
    const out: BookmarkNode[] = [];
    const walk = (node: BookmarkNode): void => {
        out.push(node);
        (node.children || []).forEach(walk);
    };
    walk(root);
    return out;
}

function findBookmarkNode(root: BookmarkNode, id: string): BookmarkNode | undefined {
    return flattenBookmarks(root).find((node) => node.id === id);
}

function findBookmarkParent(root: BookmarkNode, id: string): BookmarkNode | undefined {
    let found: BookmarkNode | undefined;
    const walk = (node: BookmarkNode): void => {
        if (found) return;
        for (const child of node.children || []) {
            if (child.id === id) {
                found = node;
                return;
            }
            walk(child);
            if (found) return;
        }
    };
    walk(root);
    return found;
}

function stripBookmarkChildren(node: BookmarkNode): BookmarkNode {
    const copy = clone(node);
    delete copy.children;
    return copy;
}

function toHistoryItem(entry: StoredHistoryEntry): HistoryItem {
    return {
        id: entry.url,
        url: entry.url,
        title: entry.title,
        lastVisitTime: entry.lastVisitTime,
        visitCount: entry.visitCount,
        typedCount: entry.typedCount
    };
}

function matchesDownloadQuery(item: DownloadItem, query: DownloadQuery): boolean {
    const record = asRecord(query);
    if (record.id !== undefined && item.id !== numValue(record.id)) return false;
    if (Array.isArray(record.ids) && record.ids.length > 0) {
        const ids = record.ids.map((value: any) => numValue(value));
        if (!ids.includes(item.id)) return false;
    }
    if (typeof record.url === "string" && record.url) {
        if (!item.url.includes(record.url)) return false;
    }
    if (typeof record.filename === "string" && record.filename) {
        if (!item.filename.includes(record.filename)) return false;
    }
    if (record.state !== undefined) {
        const states = Array.isArray(record.state) ? record.state : [record.state];
        if (!states.includes(item.state)) return false;
    }
    if (typeof record.paused === "boolean" && item.paused !== record.paused) return false;
    if (typeof record.error === "string" && record.error && item.error !== record.error)
        return false;
    if (typeof record.danger === "string" && record.danger && item.danger !== record.danger)
        return false;
    const startedBefore = numValue(record.startedBefore);
    if (startedBefore !== undefined && !(item.startTime < startedBefore)) return false;
    const startedAfter = numValue(record.startedAfter);
    if (startedAfter !== undefined && !(item.startTime > startedAfter)) return false;
    const endedBefore = numValue(record.endedBefore);
    if (endedBefore !== undefined && !(item.endTime !== undefined && item.endTime < endedBefore))
        return false;
    const endedAfter = numValue(record.endedAfter);
    if (endedAfter !== undefined && !(item.endTime !== undefined && item.endTime > endedAfter))
        return false;
    const totalGreater = numValue(record.totalBytesGreaterThan);
    if (totalGreater !== undefined && !(item.totalBytes > totalGreater)) return false;
    const totalLess = numValue(record.totalBytesLessThan);
    if (totalLess !== undefined && !(item.totalBytes < totalLess)) return false;
    const sizeGreater = numValue(record.fileSizeGreaterThan);
    if (sizeGreater !== undefined && !(item.fileSize > sizeGreater)) return false;
    const sizeLess = numValue(record.fileSizeLessThan);
    if (sizeLess !== undefined && !(item.fileSize < sizeLess)) return false;
    return true;
}

function sortDownloads(items: DownloadItem[], orderBy: unknown): DownloadItem[] {
    const terms: string[] = [];
    if (typeof orderBy === "string" && orderBy) terms.push(orderBy);
    else if (Array.isArray(orderBy)) {
        for (const term of orderBy) if (typeof term === "string" && term) terms.push(term);
    }
    const sorted = [...items];
    if (terms.length === 0) {
        sorted.sort((a, b) => a.id - b.id);
        return sorted;
    }
    const keyOf = (item: DownloadItem, key: string): number | string => {
        if (key === "starttime") return item.startTime;
        if (key === "endtime") return item.endTime ?? 0;
        if (key === "totalsize" || key === "totalbytes") return item.totalBytes;
        if (key === "filesize") return item.fileSize;
        if (key === "filename") return item.filename;
        return item.id;
    };
    sorted.sort((a, b) => {
        for (const rawTerm of terms) {
            const descending = rawTerm.startsWith("-");
            const key = rawTerm.replace(/^[-+]/, "").toLowerCase();
            const av = keyOf(a, key);
            const bv = keyOf(b, key);
            const cmp =
                typeof av === "string"
                    ? String(av).localeCompare(String(bv))
                    : Number(av) - Number(bv);
            if (cmp !== 0) return descending ? -cmp : cmp;
        }
        return a.id - b.id;
    });
    return sorted;
}

function normalizeDownloadIdInput(value: unknown): number | number[] {
    if (typeof value === "number" && Number.isFinite(value)) return [Math.floor(value)];
    if (typeof value === "string" && value.trim() !== "" && Number.isFinite(Number(value))) {
        return [Math.floor(Number(value))];
    }
    if (Array.isArray(value)) {
        const ids: number[] = [];
        for (const entry of value) {
            const one = normalizeDownloadIdInput(entry);
            if (Array.isArray(one)) ids.push(...one);
            else ids.push(one);
        }
        return ids;
    }
    const record = asRecord(value);
    const direct = numValue(record.id ?? record.downloadId);
    if (direct !== undefined) return [Math.floor(direct)];
    if (Array.isArray(record.ids)) return normalizeDownloadIdInput(record.ids);
    if (Array.isArray(record.id)) return normalizeDownloadIdInput(record.id);
    return [];
}

function downloadIdsFromInput(value: unknown): number[] {
    const normalized = normalizeDownloadIdInput(value);
    return Array.isArray(normalized) ? normalized : [normalized];
}

/* ------------------------------------------------------------------ */
/* The browser-data store                                              */
/* ------------------------------------------------------------------ */

export class ExtensionBrowserData {
    private readonly storageGetter: () => Promise<AnyStorage>;
    private readonly triggerDownload: TriggerDownloadFn;
    private readonly nowFn: () => number;
    private readonly onEvent?: (event: BrowserDataEvent) => void;
    private storagePromise: Promise<AnyStorage> | null = null;
    private readonly locks = new Map<string, Promise<void>>();
    private events: BrowserDataEvent[] = [];
    private readonly sessionCookies = new Map<string, StoredCookie[]>();

    readonly cookies: {
        get: (extId: string, details: any) => Promise<ExtensionCookie | null>;
        getAll: (extId: string, details?: any) => Promise<ExtensionCookie[]>;
        set: (extId: string, details: any) => Promise<ExtensionCookie | null>;
        remove: (extId: string, details: any) => Promise<CookieRemovedInfo | null>;
        getAllCookieStores: (extId: string) => Promise<CookieStore[]>;
    };
    readonly downloads: {
        download: (extId: string, options: any) => Promise<number>;
        search: (extId: string, query?: any) => Promise<DownloadItem[]>;
        cancel: (extId: string, id: any) => Promise<void>;
        pause: (extId: string, id: any) => Promise<void>;
        resume: (extId: string, id: any) => Promise<void>;
        show: (extId: string, id: any) => Promise<void>;
        showDefaultFolder: (extId: string) => Promise<void>;
        open: (extId: string, id: any) => Promise<void>;
        setShelfEnabled: (extId: string, enabled: any) => Promise<void>;
        setUiOptions: (extId: string, options: any) => Promise<void>;
        erase: (extId: string, query: any) => Promise<number[]>;
        removeFile: (extId: string, id: any) => Promise<void>;
        getFileIcon: (extId: string, id: any, options?: any) => Promise<string>;
    };
    readonly history: {
        search: (extId: string, query: any) => Promise<HistoryItem[]>;
        getVisits: (extId: string, details: any) => Promise<HistoryVisit[]>;
        addUrl: (extId: string, details: any, title?: string) => Promise<void>;
        deleteUrl: (extId: string, details: any) => Promise<void>;
        deleteRange: (extId: string, details: any) => Promise<void>;
    };
    readonly bookmarks: {
        getTree: (extId: string) => Promise<BookmarkNode[]>;
        get: (extId: string, idOrIds: any) => Promise<BookmarkNode[]>;
        getRecent: (extId: string, count?: any) => Promise<BookmarkNode[]>;
        getSubTree: (extId: string, idOrIds: any) => Promise<BookmarkNode[]>;
        getChildren: (extId: string, id: any) => Promise<BookmarkNode[]>;
        search: (extId: string, query: any) => Promise<BookmarkNode[]>;
        create: (extId: string, details: any) => Promise<BookmarkNode>;
        update: (extId: string, id: any, changes: any) => Promise<BookmarkNode>;
        move: (extId: string, id: any, destination: any) => Promise<BookmarkNode>;
        remove: (extId: string, id: any) => Promise<void>;
        removeTree: (extId: string, id: any) => Promise<void>;
    };

    constructor(
        storageOrGetterOrOptions?: BrowserDataStorage | ((() => any) | BrowserDataOptions | any),
        options?: BrowserDataOptions
    ) {
        let opts: BrowserDataOptions = { ...(options ?? {}) };
        let storageInput: any = storageOrGetterOrOptions;
        if (
            storageInput &&
            typeof storageInput === "object" &&
            typeof storageInput.getItem !== "function" &&
            typeof storageInput.createInstance !== "function" &&
            ("storage" in storageInput ||
                "triggerDownload" in storageInput ||
                "now" in storageInput ||
                "onEvent" in storageInput)
        ) {
            opts = { ...storageInput, ...opts };
            storageInput = storageInput.storage;
        }
        if (storageInput === undefined || storageInput === null) {
            storageInput = opts.storage;
        }

        this.nowFn = typeof opts.now === "function" ? opts.now : () => Date.now();
        this.triggerDownload =
            typeof opts.triggerDownload === "function"
                ? opts.triggerDownload
                : defaultTriggerDownload;
        this.onEvent = typeof opts.onEvent === "function" ? opts.onEvent : undefined;

        const normalize = (candidate: any): AnyStorage | null => {
            if (!candidate || typeof candidate !== "object") return null;
            if (
                typeof candidate.getItem === "function" &&
                typeof candidate.setItem === "function"
            ) {
                return candidate as AnyStorage;
            }
            if (typeof candidate.createInstance === "function") {
                try {
                    const instance = candidate.createInstance({ name: BROWSER_DATA_STORAGE_NAME });
                    if (instance && typeof instance.getItem === "function")
                        return instance as AnyStorage;
                } catch {
                    return null;
                }
            }
            return null;
        };

        if (typeof storageInput === "function") {
            let cached: Promise<AnyStorage> | null = null;
            this.storageGetter = () => {
                if (!cached) {
                    cached = (async () => {
                        const resolved = await (storageInput as any)();
                        return normalize(resolved) ?? (lazyDefaultStorage as unknown as AnyStorage);
                    })();
                }
                return cached;
            };
        } else {
            const direct = normalize(storageInput);
            this.storageGetter = async () =>
                direct ?? (lazyDefaultStorage as unknown as AnyStorage);
        }

        this.cookies = {
            get: (extId, details) => this.cookiesGet(extId, details),
            getAll: (extId, details) => this.cookiesGetAll(extId, details),
            set: (extId, details) => this.cookiesSet(extId, details),
            remove: (extId, details) => this.cookiesRemove(extId, details),
            getAllCookieStores: (extId) => this.cookiesGetAllCookieStores(extId)
        };
        this.downloads = {
            download: (extId, optionsArg) => this.downloadsDownload(extId, optionsArg),
            search: (extId, query) => this.downloadsSearch(extId, query),
            cancel: (extId, id) => this.downloadsCancel(extId, id),
            pause: (extId, id) => this.downloadsPause(extId, id),
            resume: (extId, id) => this.downloadsResume(extId, id),
            show: (extId, id) => this.downloadsShow(extId, id),
            showDefaultFolder: () => this.downloadsShowDefaultFolder(),
            open: (extId, id) => this.downloadsOpen(extId, id),
            setShelfEnabled: () => this.downloadsSetShelfEnabled(),
            setUiOptions: () => this.downloadsSetUiOptions(),
            erase: (extId, query) => this.downloadsErase(extId, query),
            removeFile: (extId, id) => this.downloadsRemoveFile(extId, id),
            getFileIcon: (extId, id, iconOptions) =>
                this.downloadsGetFileIcon(extId, id, iconOptions)
        };
        this.history = {
            search: (extId, query) => this.historySearch(extId, query),
            getVisits: (extId, details) => this.historyGetVisits(extId, details),
            addUrl: (extId, details, title) => this.historyAddUrl(extId, details, title),
            deleteUrl: (extId, details) => this.historyDeleteUrl(extId, details),
            deleteRange: (extId, details) => this.historyDeleteRange(extId, details)
        };
        this.bookmarks = {
            getTree: (extId) => this.bookmarksGetTree(extId),
            get: (extId, idOrIds) => this.bookmarksGet(extId, idOrIds),
            getRecent: (extId, count) => this.bookmarksGetRecent(extId, count),
            getSubTree: (extId, idOrIds) => this.bookmarksGetSubTree(extId, idOrIds),
            getChildren: (extId, id) => this.bookmarksGetChildren(extId, id),
            search: (extId, query) => this.bookmarksSearch(extId, query),
            create: (extId, details) => this.bookmarksCreate(extId, details),
            update: (extId, id, changes) => this.bookmarksUpdate(extId, id, changes),
            move: (extId, id, destination) => this.bookmarksMove(extId, id, destination),
            remove: (extId, id) => this.bookmarksRemove(extId, id),
            removeTree: (extId, id) => this.bookmarksRemoveTree(extId, id)
        };
    }

    /* ---------------- storage plumbing ---------------- */

    private now(): number {
        try {
            const value = this.nowFn();
            return typeof value === "number" && Number.isFinite(value) ? value : Date.now();
        } catch {
            return Date.now();
        }
    }

    private async storage(): Promise<AnyStorage> {
        if (!this.storagePromise) {
            this.storagePromise = this.storageGetter();
        }
        return this.storagePromise;
    }

    private storageKey(extId: string, kind: DataKind): string {
        return `${extId}:${kind}`;
    }

    private withLock<T>(extId: string, kind: DataKind, fn: () => Promise<T>): Promise<T> {
        const lockKey = `${kind}\u0000${extId}`;
        const previous = this.locks.get(lockKey) ?? Promise.resolve();
        const result = previous.then(fn, fn);
        const chain: Promise<void> = result.then(
            () => undefined,
            () => undefined
        );
        this.locks.set(lockKey, chain);
        void chain.then(() => {
            if (this.locks.get(lockKey) === chain) this.locks.delete(lockKey);
        });
        return result;
    }

    private async loadRaw(extId: string, kind: DataKind): Promise<any> {
        const storage = await this.storage();
        return storage.getItem(this.storageKey(extId, kind));
    }

    private async saveRaw(extId: string, kind: DataKind, value: any): Promise<void> {
        const storage = await this.storage();
        await storage.setItem(this.storageKey(extId, kind), clone(value));
    }

    private queueEvent(extId: string, kind: DataKind, event: string, payload: any): void {
        const record: BrowserDataEvent = {
            extId,
            kind,
            event,
            payload: clone(payload),
            at: this.now()
        };
        this.events.push(record);
        if (this.events.length > MAX_QUEUED_EVENTS) {
            this.events.splice(0, this.events.length - MAX_QUEUED_EVENTS);
        }
        if (this.onEvent) {
            try {
                this.onEvent(clone(record));
            } catch {
                // listener failures must not break the mutation
            }
        }
    }

    /** Returns and clears queued event payloads (optionally for one extension). */
    drainEvents(extId?: string): BrowserDataEvent[] {
        const drained: BrowserDataEvent[] = [];
        const remaining: BrowserDataEvent[] = [];
        for (const event of this.events) {
            if (!extId || event.extId === extId) drained.push(clone(event));
            else remaining.push(event);
        }
        this.events = remaining;
        return drained;
    }

    /** Removes every persisted kind (and queued events) for an extension. */
    async clearExtensionData(extId: string): Promise<void> {
        if (!extId) return;
        const kinds: DataKind[] = ["cookies", "downloads", "history", "bookmarks"];
        await Promise.all(
            kinds.map((kind) =>
                this.withLock(extId, kind, async () => {
                    const storage = await this.storage();
                    if (typeof storage.removeItem === "function") {
                        await storage.removeItem(this.storageKey(extId, kind));
                    } else {
                        await storage.setItem(this.storageKey(extId, kind), null);
                    }
                    if (kind === "cookies") this.sessionCookies.delete(extId);
                })
            )
        );
        this.events = this.events.filter((event) => event.extId !== extId);
    }

    clearForExtension(extId: string): Promise<void> {
        return this.clearExtensionData(extId);
    }

    /* ---------------- cookies ---------------- */

    private async loadCookiesLocked(extId: string): Promise<CookiesState> {
        const raw = await this.loadRaw(extId, "cookies");
        const stored = sanitizeCookiesState(raw);
        const sessionMemory = this.sessionCookies.get(extId) ?? [];
        const byIdentity = new Map<string, StoredCookie>();
        const keyOf = (cookie: StoredCookie): string =>
            `${cookie.name}\u0000${cookie.domain}\u0000${cookie.path}\u0000${cookie.storeId}`;
        for (const cookie of stored.cookies) {
            if (!cookie.session) byIdentity.set(keyOf(cookie), cookie);
        }
        for (const cookie of stored.cookies) {
            if (cookie.session) byIdentity.set(keyOf(cookie), cookie);
        }
        for (const cookie of sessionMemory) byIdentity.set(keyOf(cookie), cookie);
        const nowMs = this.now();
        const merged = [...byIdentity.values()].filter((cookie) => !isExpired(cookie, nowMs));
        this.sessionCookies.set(
            extId,
            merged.filter((cookie) => cookie.session)
        );
        return { cookies: merged };
    }

    private async saveCookiesLocked(extId: string, state: CookiesState): Promise<void> {
        const nowMs = this.now();
        const alive = state.cookies.filter((cookie) => !isExpired(cookie, nowMs));
        this.sessionCookies.set(
            extId,
            alive.filter((cookie) => cookie.session)
        );
        await this.saveRaw(extId, "cookies", {
            cookies: alive.filter((cookie) => !cookie.session)
        });
    }

    private cookieMatchesStored(
        cookie: StoredCookie,
        parsedUrl: URL,
        nowMs: number,
        name?: string
    ): boolean {
        if (isExpired(cookie, nowMs)) return false;
        if (name !== undefined && cookie.name !== name) return false;
        if (!hostMatchesCookieDomain(parsedUrl.hostname, cookie)) return false;
        if (!cookiePathMatches(cookie.path, parsedUrl.pathname)) return false;
        if (cookie.secure && parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "wss:") {
            return false;
        }
        return true;
    }

    private matchingCookies(state: CookiesState, parsedUrl: URL, name?: string): StoredCookie[] {
        const nowMs = this.now();
        const matches = state.cookies.filter((cookie) =>
            this.cookieMatchesStored(cookie, parsedUrl, nowMs, name)
        );
        // Longest path first (most specific), then insertion order.
        return matches
            .map((cookie, index) => ({ cookie, index }))
            .sort((a, b) => b.cookie.path.length - a.cookie.path.length || a.index - b.index)
            .map((entry) => entry.cookie);
    }

    async cookiesGet(extId: string, detailsInput: any): Promise<ExtensionCookie | null> {
        const details = asRecord(detailsInput);
        const parsed = parseUrl(details.url);
        if (!parsed) throw new Error("cookies.get requires a valid url");
        const name = typeof details.name === "string" && details.name ? details.name : undefined;
        const storeId = typeof details.storeId === "string" ? details.storeId : undefined;
        return this.withLock(extId, "cookies", async () => {
            const state = await this.loadCookiesLocked(extId);
            let matches = this.matchingCookies(state, parsed, name);
            if (storeId !== undefined) {
                matches = matches.filter((cookie) => cookie.storeId === storeId);
            }
            const partitionSite = cookiePartitionSiteOf(details.partitionKey);
            matches = partitionSite
                ? matches.filter((cookie) => cookie.partitioned && cookie.partitionKey === partitionSite)
                : matches.filter((cookie) => !cookie.partitioned);
            await this.saveCookiesLocked(extId, state);
            return matches.length ? toChromeCookie(matches[0]) : null;
        });
    }

    async cookiesGetAll(extId: string, detailsInput?: any): Promise<ExtensionCookie[]> {
        const details = asRecord(detailsInput ?? {});
        return this.withLock(extId, "cookies", async () => {
            const state = await this.loadCookiesLocked(extId);
            const nowMs = this.now();
            let cookies = state.cookies.filter((cookie) => !isExpired(cookie, nowMs));

            if (details.url !== undefined) {
                const parsed = parseUrl(details.url);
                if (!parsed) throw new Error("cookies.getAll requires a valid url");
                cookies = this.matchingCookies({ cookies }, parsed, undefined);
            }
            if (typeof details.domain === "string" && details.domain) {
                const domain = normalizeCookieDomain(details.domain);
                cookies = cookies.filter((cookie) => {
                    const cookieDomain = normalizeCookieDomain(cookie.domain);
                    return (
                        cookieDomain === domain ||
                        cookieDomain.endsWith(`.${domain}`) ||
                        domain.endsWith(`.${cookieDomain}`)
                    );
                });
            }
            if (typeof details.name === "string") {
                cookies = cookies.filter((cookie) => cookie.name === details.name);
            }
            if (typeof details.path === "string") {
                cookies = cookies.filter((cookie) => cookie.path === details.path);
            }
            if (typeof details.secure === "boolean") {
                cookies = cookies.filter((cookie) => cookie.secure === details.secure);
            }
            if (typeof details.session === "boolean") {
                cookies = cookies.filter((cookie) => cookie.session === details.session);
            }
            if (typeof details.storeId === "string") {
                cookies = cookies.filter((cookie) => cookie.storeId === details.storeId);
            }
            const partitionSite = cookiePartitionSiteOf(details.partitionKey);
            cookies = partitionSite
                ? cookies.filter((cookie) => cookie.partitioned && cookie.partitionKey === partitionSite)
                : cookies.filter((cookie) => !cookie.partitioned);
            await this.saveCookiesLocked(extId, state);
            return cookies.map(toChromeCookie);
        });
    }

    async cookiesSet(extId: string, detailsInput: any): Promise<ExtensionCookie | null> {
        const details = asRecord(detailsInput);
        if (typeof details.name !== "string") {
            throw new Error("cookies.set requires a name");
        }
        const parsed = details.url !== undefined ? parseUrl(details.url) : null;
        if (details.url !== undefined && !parsed) {
            throw new Error(`cookies.set requires a valid url: ${String(details.url)}`);
        }
        const domainFromDetails =
            typeof details.domain === "string" ? normalizeCookieDomain(details.domain) : "";
        if (parsed && domainFromDetails) {
            const host = normalizeCookieDomain(parsed.hostname);
            if (!(host === domainFromDetails || host.endsWith(`.${domainFromDetails}`))) {
                throw new Error(
                    `Invalid domain: ${domainFromDetails} does not match url host ${host}`
                );
            }
        }
        const domain = domainFromDetails || (parsed ? normalizeCookieDomain(parsed.hostname) : "");
        if (!domain) throw new Error("cookies.set requires a url or domain");

        const hostOnly =
            typeof details.hostOnly === "boolean" ? details.hostOnly : !domainFromDetails;
        const path =
            typeof details.path === "string" && details.path.startsWith("/")
                ? details.path
                : parsed
                  ? defaultCookiePath(parsed.pathname)
                  : "/";
        const expirationDate = numValue(details.expirationDate) ?? numValue(details.expiry);
        const session =
            typeof details.session === "boolean"
                ? details.session && expirationDate === undefined
                : expirationDate === undefined;
        const partitioned = details.partitioned === true;
        let partitionKeySite: string | null = null;
        if (partitioned) {
            partitionKeySite = cookiePartitionSiteOf(details.partitionKey);
            const sameSiteValue = typeof details.sameSite === "string" ? details.sameSite.toLowerCase() : "";
            if (!Boolean(details.secure) || !(sameSiteValue === "no_restriction" || sameSiteValue === "none")) {
                throw new Error("Partitioned cookies require Secure and SameSite=None");
            }
            if (!partitionKeySite) {
                throw new Error("Partitioned cookies require a partitionKey with topLevelSite");
            }
        }
        const cookie: StoredCookie = {
            name: details.name,
            value: typeof details.value === "string" ? details.value : strValue(details.value),
            domain,
            hostOnly,
            path,
            secure: Boolean(details.secure),
            httpOnly: Boolean(details.httpOnly),
            session,
            storeId:
                typeof details.storeId === "string" && details.storeId
                    ? details.storeId
                    : DEFAULT_COOKIE_STORE_ID,
            sameSite: typeof details.sameSite === "string" ? details.sameSite : "unspecified",
            ...(partitioned && partitionKeySite ? { partitioned: true, partitionKey: partitionKeySite } : {})
        };
        if (expirationDate !== undefined && !session) cookie.expirationDate = expirationDate;
        else if (expirationDate !== undefined) cookie.expirationDate = expirationDate;

        return this.withLock(extId, "cookies", async () => {
            const state = await this.loadCookiesLocked(extId);
            const existingIndex = state.cookies.findIndex((entry) =>
                sameCookieIdentity(entry, cookie)
            );
            const nowMs = this.now();
            if (cookie.expirationDate !== undefined && cookie.expirationDate * 1000 <= nowMs) {
                // Setting an already-expired cookie deletes the existing one.
                if (existingIndex !== -1) {
                    const [removed] = state.cookies.splice(existingIndex, 1);
                    this.queueEvent(extId, "cookies", "onChanged", {
                        name: removed.name,
                        cookie: toChromeCookie(removed),
                        cause: "explicit",
                        removed: true
                    });
                }
                await this.saveCookiesLocked(extId, state);
                return null;
            }
            if (existingIndex !== -1) state.cookies[existingIndex] = cookie;
            else state.cookies.push(cookie);
            await this.saveCookiesLocked(extId, state);
            const chromeCookie = toChromeCookie(cookie);
            this.queueEvent(extId, "cookies", "onChanged", {
                name: cookie.name,
                cookie: chromeCookie,
                cause: "explicit",
                removed: false
            });
            return chromeCookie;
        });
    }

    async cookiesRemove(extId: string, detailsInput: any): Promise<CookieRemovedInfo | null> {
        const details = asRecord(detailsInput);
        const name = typeof details.name === "string" ? details.name : undefined;
        return this.withLock(extId, "cookies", async () => {
            const state = await this.loadCookiesLocked(extId);
            let candidates: StoredCookie[] = [];
            if (details.url !== undefined) {
                const parsed = parseUrl(details.url);
                if (!parsed) throw new Error("cookies.remove requires a valid url");
                candidates = this.matchingCookies(state, parsed, name);
            } else {
                const domain = normalizeCookieDomain(details.domain);
                const path = typeof details.path === "string" ? details.path : undefined;
                candidates = state.cookies.filter((cookie) => {
                    if (name !== undefined && cookie.name !== name) return false;
                    if (domain && normalizeCookieDomain(cookie.domain) !== domain) return false;
                    if (path !== undefined && cookie.path !== path) return false;
                    return true;
                });
                candidates.sort((a, b) => b.path.length - a.path.length);
            }
            if (typeof details.storeId === "string") {
                candidates = candidates.filter((cookie) => cookie.storeId === details.storeId);
            }
            const target = candidates[0];
            if (!target) {
                await this.saveCookiesLocked(extId, state);
                return null;
            }
            state.cookies = state.cookies.filter((cookie) => cookie !== target);
            await this.saveCookiesLocked(extId, state);
            const chromeCookie = toChromeCookie(target);
            this.queueEvent(extId, "cookies", "onChanged", {
                name: target.name,
                cookie: chromeCookie,
                cause: "explicit",
                removed: true
            });
            const scheme = target.secure ? "https" : "http";
            return {
                name: target.name,
                url: `${scheme}://${normalizeCookieDomain(target.domain)}${target.path}`,
                hostOnly: target.hostOnly,
                path: target.path,
                storeId: target.storeId
            };
        });
    }

    async cookiesGetAllCookieStores(extId: string): Promise<CookieStore[]> {
        return this.withLock(extId, "cookies", async () => {
            const state = await this.loadCookiesLocked(extId);
            await this.saveCookiesLocked(extId, state);
            const ids = new Set<string>([DEFAULT_COOKIE_STORE_ID]);
            for (const cookie of state.cookies) ids.add(cookie.storeId || DEFAULT_COOKIE_STORE_ID);
            return [...ids].sort().map((id) => ({ id, tabIds: [] as number[] }));
        });
    }

    getAllCookieStores(extId: string): Promise<CookieStore[]> {
        return this.cookiesGetAllCookieStores(extId);
    }

    /* ---------------- downloads ---------------- */

    private async loadDownloadsLocked(extId: string): Promise<DownloadsState> {
        return sanitizeDownloadsState(await this.loadRaw(extId, "downloads"));
    }

    private async saveDownloadsLocked(extId: string, state: DownloadsState): Promise<void> {
        await this.saveRaw(extId, "downloads", state);
    }

    private downloadDelta(
        current: DownloadItem,
        previous: Partial<DownloadItem>
    ): Record<string, { current: any; previous: any }> {
        const delta: Record<string, { current: any; previous: any }> = {};
        const fields: Array<keyof DownloadItem> = [
            "state",
            "paused",
            "canResume",
            "error",
            "exists",
            "bytesReceived",
            "totalBytes",
            "fileSize",
            "filename",
            "mime",
            "endTime",
            "danger"
        ];
        for (const field of fields) {
            const before = (previous as any)[field];
            const after = (current as any)[field];
            if (before !== after) delta[field] = { current: after, previous: before };
        }
        return delta;
    }

    private async mutateDownload(
        extId: string,
        idInput: any,
        mutate: (item: DownloadItem) => Partial<DownloadItem> | null
    ): Promise<void> {
        const ids = downloadIdsFromInput(idInput);
        if (ids.length === 0) throw new Error(`Invalid download id: ${String(idInput)}`);
        await this.withLock(extId, "downloads", async () => {
            const state = await this.loadDownloadsLocked(extId);
            for (const id of ids) {
                const item = state.items.find((entry) => entry.id === id);
                if (!item) throw new Error(`Invalid download id: ${id}`);
                const before = clone(item);
                const deltaExtra = mutate(item);
                if (deltaExtra === null) {
                    // Explicit no-op: still persist nothing new.
                    continue;
                }
                this.queueEvent(extId, "downloads", "onChanged", {
                    id: item.id,
                    ...this.downloadDelta(item, before)
                });
            }
            await this.saveDownloadsLocked(extId, state);
        });
    }

    async downloadsDownload(extId: string, optionsInput: any): Promise<number> {
        const options: DownloadOptions = isRecord(optionsInput)
            ? (optionsInput as DownloadOptions)
            : typeof optionsInput === "string"
              ? { url: optionsInput }
              : {};
        const url = strValue(options.url);
        if (!url) throw new Error("downloads.download requires a url");
        const filename =
            typeof options.filename === "string" && options.filename
                ? options.filename
                : filenameFromUrl(url);

        return this.withLock(extId, "downloads", async () => {
            const state = await this.loadDownloadsLocked(extId);
            const nowMs = this.now();
            const item: DownloadItem = {
                id: state.nextId,
                url,
                filename,
                mime: mimeForFilename(filename),
                startTime: nowMs,
                bytesReceived: 0,
                totalBytes: -1,
                fileSize: -1,
                state: "in_progress",
                paused: false,
                canResume: true,
                exists: true,
                byExtensionId: extId,
                conflictAction:
                    typeof options.conflictAction === "string"
                        ? options.conflictAction
                        : "uniquify",
                incognito: false
            };
            state.nextId += 1;
            state.items.push(item);
            await this.saveDownloadsLocked(extId, state);
            this.queueEvent(extId, "downloads", "onCreated", clone(item));

            // Trigger the real download from the host page. The trigger
            // runs inside the lock so pause/cancel/search callers that
            // arrive after `download()` resolves observe the settled
            // state; the fetch->blob path can be slow for large files,
            // which is a known v1 trade-off.
            try {
                const byteSize = await this.triggerDownload(url, filename, options);
                item.state = "complete";
                item.paused = false;
                item.canResume = false;
                item.endTime = this.now();
                if (typeof byteSize === "number" && Number.isFinite(byteSize)) {
                    item.bytesReceived = byteSize;
                    item.totalBytes = byteSize;
                    item.fileSize = byteSize;
                }
                this.queueEvent(extId, "downloads", "onChanged", {
                    id: item.id,
                    state: { current: "complete", previous: "in_progress" },
                    canResume: { current: false, previous: true },
                    endTime: { current: item.endTime, previous: undefined }
                });
            } catch (error) {
                item.state = "interrupted";
                item.paused = false;
                item.canResume = false;
                item.endTime = this.now();
                item.error =
                    error instanceof Error && error.message ? error.message : "NETWORK_FAILED";
                this.queueEvent(extId, "downloads", "onChanged", {
                    id: item.id,
                    state: { current: "interrupted", previous: "in_progress" },
                    error: { current: item.error, previous: undefined },
                    endTime: { current: item.endTime, previous: undefined }
                });
            }
            await this.saveDownloadsLocked(extId, state);
            return item.id;
        });
    }

    async downloadsSearch(extId: string, queryInput?: any): Promise<DownloadItem[]> {
        const query: DownloadQuery = isRecord(queryInput) ? queryInput : {};
        return this.withLock(extId, "downloads", async () => {
            const state = await this.loadDownloadsLocked(extId);
            let items = state.items.filter((item) => matchesDownloadQuery(item, query));
            items = sortDownloads(items, query.orderBy);
            const limit = numValue(query.limit);
            if (limit !== undefined && limit >= 0) items = items.slice(0, Math.floor(limit));
            return clone(items);
        });
    }

    async downloadsPause(extId: string, idInput: any): Promise<void> {
        await this.mutateDownload(extId, idInput, (item) => {
            if (item.state !== "in_progress") return null;
            item.paused = true;
            return {};
        });
    }

    async downloadsResume(extId: string, idInput: any): Promise<void> {
        await this.mutateDownload(extId, idInput, (item) => {
            if (item.state !== "in_progress") return null;
            item.paused = false;
            return {};
        });
    }

    async downloadsCancel(extId: string, idInput: any): Promise<void> {
        await this.mutateDownload(extId, idInput, (item) => {
            if (item.state !== "in_progress") return null;
            item.state = "interrupted";
            item.paused = false;
            item.canResume = false;
            item.error = "USER_CANCELED";
            item.endTime = this.now();
            return {};
        });
    }

    async downloadsShow(extId: string, idInput: any): Promise<void> {
        const ids = downloadIdsFromInput(idInput);
        if (ids.length === 0) throw new Error(`Invalid download id: ${String(idInput)}`);
        await this.withLock(extId, "downloads", async () => {
            const state = await this.loadDownloadsLocked(extId);
            for (const id of ids) {
                if (!state.items.some((entry) => entry.id === id)) {
                    throw new Error(`Invalid download id: ${id}`);
                }
            }
            // A web page cannot open the OS downloads folder; the call
            // is validated and otherwise a no-op.
        });
    }

    async downloadsShowDefaultFolder(): Promise<void> {
        // See downloadsShow: no-op from a web page context.
    }

    async downloadsOpen(extId: string, idInput: any): Promise<void> {
        return this.downloadsShow(extId, idInput);
    }

    async downloadsSetShelfEnabled(): Promise<void> {
        // The shelf concept does not exist in the host page; no-op.
    }

    async downloadsSetUiOptions(): Promise<void> {
        // See downloadsSetShelfEnabled; no-op.
    }

    async downloadsErase(extId: string, queryInput: any): Promise<number[]> {
        return this.withLock(extId, "downloads", async () => {
            const state = await this.loadDownloadsLocked(extId);
            let query: DownloadQuery;
            if (typeof queryInput === "number" || Array.isArray(queryInput)) {
                query = { ids: downloadIdsFromInput(queryInput) };
            } else if (
                isRecord(queryInput) &&
                (queryInput.id !== undefined || queryInput.ids !== undefined)
            ) {
                query = queryInput as DownloadQuery;
            } else {
                query = isRecord(queryInput) ? (queryInput as DownloadQuery) : {};
            }
            const removed = state.items.filter((item) => matchesDownloadQuery(item, query));
            const removedIds = removed.map((item) => item.id).sort((a, b) => a - b);
            if (removedIds.length > 0) {
                const removedSet = new Set(removedIds);
                state.items = state.items.filter((item) => !removedSet.has(item.id));
                await this.saveDownloadsLocked(extId, state);
                this.queueEvent(extId, "downloads", "onErased", { ids: removedIds });
            }
            return removedIds;
        });
    }

    async downloadsRemoveFile(extId: string, idInput: any): Promise<void> {
        await this.mutateDownload(extId, idInput, (item) => {
            // The host page cannot delete files from disk; Chrome
            // semantics keep the history entry, so only flip `exists`.
            item.exists = false;
            return {};
        });
    }

    async downloadsGetFileIcon(extId: string, idInput: any, _options?: any): Promise<string> {
        const ids = downloadIdsFromInput(idInput);
        if (ids.length === 0) throw new Error(`Invalid download id: ${String(idInput)}`);
        return this.withLock(extId, "downloads", async () => {
            const state = await this.loadDownloadsLocked(extId);
            const item = state.items.find((entry) => entry.id === ids[0]);
            if (!item) throw new Error(`Invalid download id: ${ids[0]}`);
            return downloadIconDataUri();
        });
    }

    /* ---------------- history ---------------- */

    private async loadHistoryLocked(extId: string): Promise<HistoryState> {
        return sanitizeHistoryState(await this.loadRaw(extId, "history"));
    }

    private async saveHistoryLocked(extId: string, state: HistoryState): Promise<void> {
        await this.saveRaw(extId, "history", state);
    }

    async historySearch(extId: string, queryInput: any): Promise<HistoryItem[]> {
        const query: HistorySearchQuery =
            typeof queryInput === "string"
                ? { text: queryInput }
                : isRecord(queryInput)
                  ? queryInput
                  : {};
        const text = strValue(query.text || query.query);
        const tokens = text.toLowerCase().split(/\s+/).filter(Boolean);
        const startTime = numValue(query.startTime);
        const endTime = numValue(query.endTime);
        const maxResults = numValue(query.maxResults);
        const limit = maxResults !== undefined && maxResults >= 0 ? Math.floor(maxResults) : 100;
        return this.withLock(extId, "history", async () => {
            const state = await this.loadHistoryLocked(extId);
            let entries = state.entries.filter((entry) => {
                if (startTime !== undefined && entry.lastVisitTime < startTime) return false;
                if (endTime !== undefined && entry.lastVisitTime > endTime) return false;
                if (tokens.length === 0) return true;
                const haystack = `${entry.title} ${entry.url}`.toLowerCase();
                return tokens.every((token) => haystack.includes(token));
            });
            entries = [...entries].sort((a, b) => b.lastVisitTime - a.lastVisitTime);
            return entries.slice(0, limit).map(toHistoryItem);
        });
    }

    async historyGetVisits(extId: string, detailsInput: any): Promise<HistoryVisit[]> {
        const details =
            typeof detailsInput === "string"
                ? { url: detailsInput }
                : isRecord(detailsInput)
                  ? detailsInput
                  : {};
        const url = strValue(details.url);
        if (!url) return [];
        return this.withLock(extId, "history", async () => {
            const state = await this.loadHistoryLocked(extId);
            const entry = state.entries.find((candidate) => candidate.url === url);
            if (!entry) return [];
            return clone([...entry.visits].sort((a, b) => a.visitTime - b.visitTime));
        });
    }

    async historyAddUrl(extId: string, detailsInput: any, titleArg?: string): Promise<void> {
        const details: AnyRecord =
            typeof detailsInput === "string"
                ? { url: detailsInput, title: titleArg }
                : isRecord(detailsInput)
                  ? { ...detailsInput, title: titleArg ?? detailsInput.title }
                  : {};
        const url = strValue(details.url);
        if (!url || !parseUrl(url)) throw new Error(`history.addUrl requires a valid url: ${url}`);
        const title = typeof details.title === "string" ? details.title : "";
        await this.withLock(extId, "history", async () => {
            const state = await this.loadHistoryLocked(extId);
            const nowMs = this.now();
            let entry = state.entries.find((candidate) => candidate.url === url);
            if (!entry) {
                entry = {
                    id: url,
                    url,
                    title,
                    lastVisitTime: nowMs,
                    visitCount: 0,
                    typedCount: 0,
                    visits: []
                };
                state.entries.push(entry);
            }
            if (title) entry.title = title;
            entry.visitCount += 1;
            entry.lastVisitTime = nowMs;
            entry.visits.push({
                visitId: state.nextVisitId,
                visitTime: nowMs,
                referringVisitId: 0,
                transition: "link"
            });
            state.nextVisitId += 1;
            await this.saveHistoryLocked(extId, state);
            this.queueEvent(extId, "history", "onVisited", {
                ...toHistoryItem(entry),
                visitTime: nowMs
            });
        });
    }

    /** Alias used by hosts that record a tab visit into the jar. */
    recordVisit(extId: string, url: string, title?: string): Promise<void> {
        return this.historyAddUrl(extId, { url, title });
    }

    async historyDeleteUrl(extId: string, detailsInput: any): Promise<void> {
        const details =
            typeof detailsInput === "string"
                ? { url: detailsInput }
                : isRecord(detailsInput)
                  ? detailsInput
                  : {};
        const url = strValue(details.url);
        if (!url) return;
        await this.withLock(extId, "history", async () => {
            const state = await this.loadHistoryLocked(extId);
            const before = state.entries.length;
            state.entries = state.entries.filter((entry) => entry.url !== url);
            if (state.entries.length !== before) {
                await this.saveHistoryLocked(extId, state);
                this.queueEvent(extId, "history", "onVisitRemoved", {
                    urls: [url],
                    allHistory: false
                });
            }
        });
    }

    async historyDeleteRange(extId: string, detailsInput: any): Promise<void> {
        const details = asRecord(detailsInput);
        const startTime = numValue(details.startTime) ?? 0;
        const endTime = numValue(details.endTime) ?? Number.POSITIVE_INFINITY;
        await this.withLock(extId, "history", async () => {
            const state = await this.loadHistoryLocked(extId);
            const removed = state.entries.filter(
                (entry) => entry.lastVisitTime >= startTime && entry.lastVisitTime <= endTime
            );
            if (removed.length === 0) return;
            const removedUrls = new Set(removed.map((entry) => entry.url));
            state.entries = state.entries.filter((entry) => !removedUrls.has(entry.url));
            await this.saveHistoryLocked(extId, state);
            this.queueEvent(extId, "history", "onVisitRemoved", {
                urls: [...removedUrls],
                allHistory: false
            });
        });
    }

    /* ---------------- bookmarks ---------------- */

    private async loadBookmarksLocked(extId: string): Promise<BookmarksState> {
        return sanitizeBookmarksState(await this.loadRaw(extId, "bookmarks"), this.now());
    }

    private async saveBookmarksLocked(extId: string, state: BookmarksState): Promise<void> {
        await this.saveRaw(extId, "bookmarks", state);
    }

    private bookmarkIdsFromInput(value: unknown): string[] {
        if (typeof value === "string") return [value];
        if (typeof value === "number" && Number.isFinite(value)) return [String(Math.floor(value))];
        if (Array.isArray(value)) {
            const ids: string[] = [];
            for (const entry of value) ids.push(...this.bookmarkIdsFromInput(entry));
            return ids;
        }
        const record = asRecord(value);
        const direct = record.id ?? record.ids ?? record.bookmarkId;
        if (direct !== undefined) return this.bookmarkIdsFromInput(direct);
        return [];
    }

    async bookmarksGetTree(extId: string): Promise<BookmarkNode[]> {
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            return [clone(state.tree)];
        });
    }

    async bookmarksGet(extId: string, idOrIds: any): Promise<BookmarkNode[]> {
        const ids = this.bookmarkIdsFromInput(idOrIds);
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const out: BookmarkNode[] = [];
            for (const id of ids) {
                const node = findBookmarkNode(state.tree, id);
                if (node) out.push(stripBookmarkChildren(node));
            }
            return out;
        });
    }

    async bookmarksGetRecent(extId: string, countInput?: any): Promise<BookmarkNode[]> {
        const countValue =
            numValue(countInput) ??
            numValue(asRecord(countInput).n) ??
            numValue(asRecord(countInput).count);
        const count = countValue !== undefined && countValue >= 0 ? Math.floor(countValue) : 10;
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const nodes = flattenBookmarks(state.tree)
                .filter((node) => typeof node.url === "string" && node.url)
                .sort((a, b) => (b.dateAdded ?? 0) - (a.dateAdded ?? 0))
                .slice(0, count)
                .map(stripBookmarkChildren);
            return nodes;
        });
    }

    async bookmarksGetSubTree(extId: string, idOrIds: any): Promise<BookmarkNode[]> {
        const ids = this.bookmarkIdsFromInput(idOrIds);
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const out: BookmarkNode[] = [];
            for (const id of ids) {
                const node = findBookmarkNode(state.tree, id);
                if (node) out.push(clone(node));
            }
            return out;
        });
    }

    async bookmarksGetChildren(extId: string, idInput: any): Promise<BookmarkNode[]> {
        const ids = this.bookmarkIdsFromInput(idInput);
        const id = ids[0] ?? "";
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const node = findBookmarkNode(state.tree, id);
            if (!node) throw new Error(`Invalid bookmark id: ${id}`);
            return clone(node.children || []);
        });
    }

    async bookmarksSearch(extId: string, queryInput: any): Promise<BookmarkNode[]> {
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const all = flattenBookmarks(state.tree).filter((node) => node.id !== "0");
            let matched: BookmarkNode[];
            if (typeof queryInput === "string") {
                const tokens = queryInput.toLowerCase().split(/\s+/).filter(Boolean);
                matched = all.filter((node) => {
                    if (tokens.length === 0) return true;
                    const haystack = `${node.title || ""} ${node.url || ""}`.toLowerCase();
                    return tokens.every((token) => haystack.includes(token));
                });
            } else if (isRecord(queryInput)) {
                const titleNeedle =
                    typeof queryInput.title === "string" ? queryInput.title.toLowerCase() : null;
                const urlNeedle =
                    typeof queryInput.url === "string" ? queryInput.url.toLowerCase() : null;
                const textNeedle =
                    typeof queryInput.query === "string" ? queryInput.query.toLowerCase() : null;
                matched = all.filter((node) => {
                    if (titleNeedle && !(node.title || "").toLowerCase().includes(titleNeedle))
                        return false;
                    if (urlNeedle && !(node.url || "").toLowerCase().includes(urlNeedle))
                        return false;
                    if (textNeedle) {
                        const haystack = `${node.title || ""} ${node.url || ""}`.toLowerCase();
                        const tokens = textNeedle.split(/\s+/).filter(Boolean);
                        if (!tokens.every((token) => haystack.includes(token))) return false;
                    }
                    return true;
                });
            } else {
                matched = all;
            }
            return matched.map(stripBookmarkChildren);
        });
    }

    async bookmarksCreate(extId: string, detailsInput: any): Promise<BookmarkNode> {
        const details = asRecord(detailsInput);
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const nowMs = this.now();
            let parentId = typeof details.parentId === "string" ? details.parentId : "1";
            let parent = findBookmarkNode(state.tree, parentId);
            if (!parent || parent.type !== "folder") {
                if (typeof details.parentId === "string" && details.parentId) {
                    throw new Error(`Invalid bookmark parent id: ${details.parentId}`);
                }
                parent = findBookmarkNode(state.tree, "1") || state.tree;
                parentId = parent.id;
            }
            const hasUrl = typeof details.url === "string" && details.url.length > 0;
            const type: "bookmark" | "folder" =
                details.type === "folder"
                    ? "folder"
                    : details.type === "bookmark"
                      ? "bookmark"
                      : hasUrl
                        ? "bookmark"
                        : "folder";
            const node: BookmarkNode = {
                id: String(state.nextId),
                parentId,
                title: typeof details.title === "string" ? details.title : "",
                type,
                dateAdded: nowMs
            };
            state.nextId += 1;
            if (type === "bookmark") {
                if (typeof details.url === "string") node.url = details.url;
            } else {
                node.children = [];
                node.dateGroupModified = nowMs;
            }
            const siblings = parent.children || (parent.children = []);
            const requestedIndex = numValue(details.index);
            const insertAt =
                requestedIndex !== undefined
                    ? Math.min(Math.max(0, Math.floor(requestedIndex)), siblings.length)
                    : siblings.length;
            siblings.splice(insertAt, 0, node);
            parent.dateGroupModified = nowMs;
            reindexChildren(state.tree);
            await this.saveBookmarksLocked(extId, state);
            this.queueEvent(extId, "bookmarks", "onCreated", {
                id: node.id,
                node: clone(node)
            });
            return clone(node);
        });
    }

    async bookmarksUpdate(extId: string, idInput: any, changesInput: any): Promise<BookmarkNode> {
        const ids = this.bookmarkIdsFromInput(idInput);
        const id = ids[0] ?? "";
        const changes = asRecord(changesInput);
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const node = findBookmarkNode(state.tree, id);
            if (!node) throw new Error(`Invalid bookmark id: ${id}`);
            const changeInfo: AnyRecord = {};
            if (typeof changes.title === "string") {
                node.title = changes.title;
                changeInfo.title = changes.title;
            }
            if (typeof changes.url === "string" && node.type === "bookmark") {
                node.url = changes.url;
                changeInfo.url = changes.url;
            }
            await this.saveBookmarksLocked(extId, state);
            this.queueEvent(extId, "bookmarks", "onChanged", { id: node.id, changeInfo });
            return stripBookmarkChildren(node);
        });
    }

    async bookmarksMove(extId: string, idInput: any, destinationInput: any): Promise<BookmarkNode> {
        const ids = this.bookmarkIdsFromInput(idInput);
        const id = ids[0] ?? "";
        const destination = asRecord(destinationInput);
        if (SPECIAL_BOOKMARK_IDS.has(id)) {
            throw new Error(`Cannot move bookmark id: ${id}`);
        }
        return this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const node = findBookmarkNode(state.tree, id);
            if (!node) throw new Error(`Invalid bookmark id: ${id}`);
            const oldParent = findBookmarkParent(state.tree, id);
            if (!oldParent || !Array.isArray(oldParent.children)) {
                throw new Error(`Invalid bookmark id: ${id}`);
            }
            const oldIndex = oldParent.children.findIndex((child) => child.id === id);
            const destinationParentId =
                typeof destination.parentId === "string" ? destination.parentId : oldParent.id;
            const newParent = findBookmarkNode(state.tree, destinationParentId);
            if (!newParent || newParent.type !== "folder") {
                throw new Error(`Invalid bookmark parent id: ${destinationParentId}`);
            }
            if (
                destinationParentId === id ||
                flattenBookmarks(node).some((entry) => entry.id === destinationParentId)
            ) {
                throw new Error("Cannot move a folder into itself");
            }
            const sameParent = newParent.id === oldParent.id;
            oldParent.children.splice(oldIndex, 1);
            const newSiblings = newParent.children || (newParent.children = []);
            const requestedIndex = numValue(destination.index);
            const insertAt =
                requestedIndex !== undefined
                    ? Math.min(Math.max(0, Math.floor(requestedIndex)), newSiblings.length)
                    : newSiblings.length;
            newSiblings.splice(insertAt, 0, node);
            node.parentId = newParent.id;
            const nowMs = this.now();
            oldParent.dateGroupModified = nowMs;
            if (!sameParent) newParent.dateGroupModified = nowMs;
            reindexChildren(state.tree);
            await this.saveBookmarksLocked(extId, state);
            this.queueEvent(extId, "bookmarks", "onMoved", {
                id: node.id,
                parentId: newParent.id,
                index: node.index ?? insertAt,
                oldParentId: oldParent.id,
                oldIndex
            });
            void sameParent;
            return clone(node);
        });
    }

    private async removeBookmarkLocked(
        extId: string,
        id: string,
        allowFolderTree: boolean
    ): Promise<void> {
        if (SPECIAL_BOOKMARK_IDS.has(id)) {
            throw new Error(`Cannot remove bookmark id: ${id}`);
        }
        await this.withLock(extId, "bookmarks", async () => {
            const state = await this.loadBookmarksLocked(extId);
            const node = findBookmarkNode(state.tree, id);
            if (!node) throw new Error(`Invalid bookmark id: ${id}`);
            if (!allowFolderTree && node.type === "folder" && (node.children || []).length > 0) {
                throw new Error(`Cannot remove a non-empty folder: ${id}`);
            }
            const parent = findBookmarkParent(state.tree, id);
            if (!parent || !Array.isArray(parent.children)) {
                throw new Error(`Invalid bookmark id: ${id}`);
            }
            const index = parent.children.findIndex((child) => child.id === id);
            const [removed] = parent.children.splice(index, 1);
            parent.dateGroupModified = this.now();
            reindexChildren(state.tree);
            await this.saveBookmarksLocked(extId, state);
            this.queueEvent(extId, "bookmarks", "onRemoved", {
                id: removed.id,
                parentId: parent.id,
                index,
                node: clone(removed)
            });
        });
    }

    async bookmarksRemove(extId: string, idInput: any): Promise<void> {
        const ids = this.bookmarkIdsFromInput(idInput);
        const id = ids[0] ?? "";
        await this.removeBookmarkLocked(extId, id, false);
    }

    async bookmarksRemoveTree(extId: string, idInput: any): Promise<void> {
        const ids = this.bookmarkIdsFromInput(idInput);
        const id = ids[0] ?? "";
        await this.removeBookmarkLocked(extId, id, true);
    }

    /* ---------------- generic dispatch (host router) ---------------- */

    /**
     * Routes a `(kind, op, payload)` request — the shape the shims send
     * after `payload.op` is stripped by the host — to the matching
     * method. Payload extraction tolerates `{ details }`, `{ query }`,
     * `{ options }`, bare detail objects, and array argument lists.
     */
    async dispatch(extId: string, kindInput: string, opInput: string, payload?: any): Promise<any> {
        const kind = String(kindInput || "")
            .toLowerCase()
            .replace(/^chrome\./, "");
        const op = String(opInput || "")
            .toLowerCase()
            .replace(/[-_\s]/g, "");
        const record: AnyRecord = isRecord(payload) ? payload : {};
        const args: any[] = Array.isArray(payload) ? payload : [];
        const detailsOf = (...preferred: string[]): any => {
            if (Array.isArray(payload)) {
                return payload.length && isRecord(payload[0]) ? payload[0] : {};
            }
            for (const key of preferred) {
                if (isRecord(record[key])) return record[key];
                if (key === "details" && typeof record.details === "string") return record.details;
            }
            if (isRecord(record.args) && Array.isArray(record.args)) return record.args;
            if (Array.isArray(record.args) && record.args.length && isRecord(record.args[0])) {
                return record.args[0];
            }
            return record;
        };
        const idOf = (...keys: string[]): any => {
            if (typeof payload === "number" || typeof payload === "string") return payload;
            if (Array.isArray(payload) && payload.length) return payload[0];
            for (const key of keys) {
                if (record[key] !== undefined) return record[key];
            }
            return undefined;
        };

        switch (kind) {
            case "cookies": {
                switch (op) {
                    case "get":
                        return this.cookiesGet(extId, detailsOf("details", "options"));
                    case "getall":
                        return this.cookiesGetAll(extId, detailsOf("details", "options", "query"));
                    case "set":
                        return this.cookiesSet(extId, detailsOf("details", "options"));
                    case "remove":
                        return this.cookiesRemove(extId, detailsOf("details", "options"));
                    case "getallcookiestores":
                        return this.cookiesGetAllCookieStores(extId);
                    default:
                        throw new Error(`Unknown cookies operation: ${opInput || "(none)"}`);
                }
            }
            case "downloads": {
                switch (op) {
                    case "download":
                        return this.downloadsDownload(
                            extId,
                            typeof payload === "string" ? payload : detailsOf("options", "details")
                        );
                    case "search":
                        return this.downloadsSearch(
                            extId,
                            detailsOf("query", "details", "options")
                        );
                    case "cancel":
                        await this.downloadsCancel(extId, idOf("id", "downloadId", "ids"));
                        return undefined;
                    case "pause":
                        await this.downloadsPause(extId, idOf("id", "downloadId", "ids"));
                        return undefined;
                    case "resume":
                        await this.downloadsResume(extId, idOf("id", "downloadId", "ids"));
                        return undefined;
                    case "show":
                        await this.downloadsShow(extId, idOf("id", "downloadId", "ids"));
                        return undefined;
                    case "showdefaultfolder":
                        await this.downloadsShowDefaultFolder();
                        return undefined;
                    case "open":
                        await this.downloadsOpen(extId, idOf("id", "downloadId", "ids"));
                        return undefined;
                    case "setshelfenabled":
                        await this.downloadsSetShelfEnabled();
                        return undefined;
                    case "setuioptions":
                        await this.downloadsSetUiOptions();
                        return undefined;
                    case "erase":
                        return this.downloadsErase(
                            extId,
                            record.query ??
                                record.details ??
                                idOf("id", "ids") ??
                                detailsOf("query", "details")
                        );
                    case "removefile":
                        await this.downloadsRemoveFile(extId, idOf("id", "downloadId", "ids"));
                        return undefined;
                    case "getfileicon":
                        return this.downloadsGetFileIcon(extId, idOf("id", "downloadId", "ids"));
                    default:
                        throw new Error(`Unknown downloads operation: ${opInput || "(none)"}`);
                }
            }
            case "history": {
                switch (op) {
                    case "search":
                        return this.historySearch(
                            extId,
                            typeof payload === "string"
                                ? payload
                                : detailsOf("query", "details", "options")
                        );
                    case "getvisits":
                        return this.historyGetVisits(
                            extId,
                            typeof payload === "string" ? payload : detailsOf("details", "query")
                        );
                    case "addurl":
                        await this.historyAddUrl(
                            extId,
                            typeof payload === "string"
                                ? payload
                                : detailsOf("details", "options", "query")
                        );
                        return undefined;
                    case "deleteurl":
                        await this.historyDeleteUrl(
                            extId,
                            typeof payload === "string" ? payload : detailsOf("details", "options")
                        );
                        return undefined;
                    case "deleterange":
                        await this.historyDeleteRange(
                            extId,
                            detailsOf("details", "options", "range")
                        );
                        return undefined;
                    default:
                        throw new Error(`Unknown history operation: ${opInput || "(none)"}`);
                }
            }
            case "bookmarks": {
                switch (op) {
                    case "gettree":
                        return this.bookmarksGetTree(extId);
                    case "get":
                        return this.bookmarksGet(
                            extId,
                            idOf("id", "ids", "bookmarkId") ?? detailsOf()
                        );
                    case "getrecent": {
                        const count =
                            numValue(record.n) ??
                            numValue(record.count) ??
                            numValue(record.number) ??
                            (typeof payload === "number" ? payload : undefined) ??
                            (Array.isArray(payload) ? numValue(payload[0]) : undefined);
                        return this.bookmarksGetRecent(extId, count);
                    }
                    case "getsubtree":
                        return this.bookmarksGetSubTree(
                            extId,
                            idOf("id", "ids", "bookmarkId") ?? detailsOf()
                        );
                    case "getchildren":
                        return this.bookmarksGetChildren(extId, idOf("id", "bookmarkId", "ids"));
                    case "search":
                        return this.bookmarksSearch(
                            extId,
                            typeof payload === "string"
                                ? payload
                                : record.query !== undefined
                                  ? record.query
                                  : detailsOf("details", "options")
                        );
                    case "create":
                        return this.bookmarksCreate(extId, detailsOf("details", "options"));
                    case "update":
                        return this.bookmarksUpdate(
                            extId,
                            idOf("id", "bookmarkId"),
                            (Array.isArray(payload) ? payload[1] : undefined) ??
                                record.changes ??
                                record.details ??
                                record.updateInfo ??
                                record
                        );
                    case "move":
                        return this.bookmarksMove(
                            extId,
                            idOf("id", "bookmarkId"),
                            (Array.isArray(payload) ? payload[1] : undefined) ??
                                record.destination ??
                                record.details ??
                                record.dest ??
                                record
                        );
                    case "remove":
                        await this.bookmarksRemove(extId, idOf("id", "bookmarkId", "ids"));
                        return undefined;
                    case "removetree":
                        await this.bookmarksRemoveTree(extId, idOf("id", "bookmarkId", "ids"));
                        return undefined;
                    default:
                        throw new Error(`Unknown bookmarks operation: ${opInput || "(none)"}`);
                }
            }
            default:
                throw new Error(`Unknown browser data kind: ${kindInput || "(none)"}`);
        }
        void args;
    }
}

/** Alias names for callers that prefer a plural/other naming. */
export { ExtensionBrowserData as BrowserDataApis };
export { ExtensionBrowserData as ExtensionBrowserDataApis };

export function createExtensionBrowserData(
    storageOrGetterOrOptions?: BrowserDataStorage | ((() => any) | BrowserDataOptions | any),
    options?: BrowserDataOptions
): ExtensionBrowserData {
    return new ExtensionBrowserData(storageOrGetterOrOptions as any, options);
}

let defaultInstance: ExtensionBrowserData | null = null;

/** Shared lazily-created instance backed by the default localforage store. */
export function getDefaultExtensionBrowserData(): ExtensionBrowserData {
    if (!defaultInstance) defaultInstance = new ExtensionBrowserData();
    return defaultInstance;
}

export const extensionBrowserData: ExtensionBrowserData = getDefaultExtensionBrowserData();

export function clearBrowserDataForExtension(extId: string): Promise<void> {
    return getDefaultExtensionBrowserData().clearExtensionData(extId);
}

export default ExtensionBrowserData;
