// CHIPS-style partitioned cookie jar + Storage Access grants.
//
// Pure, deterministic when a clock is injected: the jar and the grants
// store both take `now()` in their constructors, and `parseSetCookie`
// takes an explicit `now`. No DOM, network, or storage APIs are used.
//
// Honest limitations (RFC6265-lite, deliberately not a full browser):
// - "Registrable host" (partition keys / top sites) reuses the naive
//   helper from `../features/privacyReport`: last two labels, last three
//   for a small hard-coded second-level-suffix set (e.g. `co.uk`). It is
//   NOT the Public Suffix List, so distinct tenants of a public suffix
//   (e.g. `*.github.io`) are grouped into one site. `localhost` is its
//   own registrable host ("localhost" -> "localhost"); `*.localhost`
//   and IP literals are returned as-is by that helper, and single-label
//   hosts (intranets) are returned unchanged.
// - The `Domain` attribute is checked with a plain suffix match only;
//   public suffixes as cookie domains are not rejected (no PSL).
// - `SameSite` is recorded but NOT enforced on retrieval: the only
//   context available here is the top-level URL used for the CHIPS
//   partition check, which is not enough to implement Lax/Strict
//   cross-site rules faithfully. Unpartitioned cookies are therefore
//   returned regardless of the top-level site.
// - Computed expiries are capped at 400 days from `now` (Chrome-like),
//   so an absurd `Max-Age`/`Expires` cannot produce Infinity-scale
//   timestamps; an already-past expiry is kept past (it deletes).
// - Secure cookies are only sent over HTTPS, except that
//   `http://localhost` / `http://*.localhost` count as trustworthy
//   (Chrome treats localhost as a secure context). Loopback IPs such
//   as 127.0.0.1 are NOT given this exception here.

import { registrableHost } from "../features/privacyReport";

export type SameSiteValue = "Lax" | "Strict" | "None";

export interface CookieRecord {
    name: string;
    value: string;
    domain: string;
    path: string;
    secure: boolean;
    httpOnly: boolean;
    sameSite: SameSiteValue | null;
    partitioned: boolean;
    partitionKey: string | null;
    hostOnly: boolean;
    expiresAt: number | null;
    createdAt: number;
}

export interface ParseSetCookieOptions {
    now?: number;
    partitionKey?: string | null;
}

export interface PartitionedCookieJarOptions {
    now?: () => number;
    maxCookies?: number;
    maxPerDomain?: number;
}

export interface GetCookiesOptions {
    includeHttpOnly?: boolean;
    now?: number;
}

const MAX_HEADER_LENGTH = 8192;
const MAX_EXPIRY_MS = 400 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_COOKIES = 3000;
const DEFAULT_MAX_PER_DOMAIN = 180;
const DEFAULT_GRANT_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const COOKIE_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const DOMAIN_INVALID_RE = /[\s\u0000-\u001f\u007f/?#@;,*"]/;

function isRecordObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteTrunc(value: unknown): number | null {
    return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : null;
}

function sanitizeCap(value: unknown, fallback: number): number {
    const n = finiteTrunc(value);
    return n === null ? fallback : Math.max(0, n);
}

function sanitizeTtl(value: unknown, fallback: number): number {
    const n = finiteTrunc(value);
    return n !== null && n >= 0 ? n : fallback;
}

function normalizeHost(host: string): string {
    return host.trim().toLowerCase().replace(/\.+$/, "");
}

/** Parse an http(s) URL; anything else (opaque, invalid, non-string) -> null. */
function parseHttpUrl(value: unknown): URL | null {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value.trim());
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        if (!url.hostname) return null;
        return url;
    } catch {
        return null;
    }
}

/** Canonical `URL.origin` for http(s) URLs only; opaque origins -> null. */
function canonicalOrigin(value: unknown): string | null {
    const url = parseHttpUrl(value);
    return url ? url.origin : null;
}

function isLocalhostHost(host: string): boolean {
    return host === "localhost" || host.endsWith(".localhost");
}

/**
 * Normalize a Domain-attribute / domain-string value: lowercase, strip
 * leading/trailing dots, tolerate a full URL (reduced to its host) and a
 * single `:port` suffix, strip IPv6 brackets. Returns null for empty or
 * illegal values (whitespace, controls, `/ ? # @ ; , * "`).
 */
function normalizeDomainValue(value: string): string | null {
    let domain = value.trim().toLowerCase();
    if (!domain) return null;
    if (domain.includes("://")) {
        const url = parseHttpUrl(domain);
        if (!url) return null;
        domain = normalizeHost(url.hostname);
    } else {
        domain = domain.replace(/^\.+/, "").replace(/\.+$/, "");
        if (domain.startsWith("[")) {
            const close = domain.indexOf("]");
            if (close <= 1) return null;
            domain = domain.slice(1, close);
        }
        const colon = domain.indexOf(":");
        if (
            colon >= 0 &&
            colon === domain.lastIndexOf(":") &&
            /^\d+$/.test(domain.slice(colon + 1))
        ) {
            domain = domain.slice(0, colon);
        }
    }
    if (!domain) return null;
    return DOMAIN_INVALID_RE.test(domain) ? null : domain;
}

/**
 * Canonicalize a partition key: registrable host of the value. Full URLs
 * are reduced to their registrable host; bare hosts are passed through
 * `registrableHost`. Returns null for non-strings/empty/illegal input.
 */
function normalizePartitionKey(value: unknown): string | null {
    if (typeof value !== "string" || !value.trim()) return null;
    if (value.trim().includes("://")) return partitionKeyForTopLevel(value);
    const host = normalizeDomainValue(value);
    if (!host) return null;
    const registrable = registrableHost(host);
    return registrable || null;
}

function canonicalSameSite(value: unknown): SameSiteValue | null {
    if (typeof value !== "string") return null;
    switch (value.trim().toLowerCase()) {
        case "lax":
            return "Lax";
        case "strict":
            return "Strict";
        case "none":
            return "None";
        default:
            return null;
    }
}

function stripSurroundingQuotes(value: string): string {
    return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
        ? value.slice(1, -1)
        : value;
}

/** RFC6265 default-path: directory of the request path. */
function defaultPathFor(requestPath: string): string {
    if (!requestPath || !requestPath.startsWith("/")) return "/";
    const lastSlash = requestPath.lastIndexOf("/");
    if (lastSlash <= 0) return "/";
    return requestPath.slice(0, lastSlash);
}

function pathMatchesDomainPath(cookiePath: string, requestPath: string): boolean {
    if (cookiePath === requestPath) return true;
    if (!requestPath.startsWith(cookiePath)) return false;
    if (cookiePath.endsWith("/")) return true;
    return requestPath[cookiePath.length] === "/";
}

function cloneRecord(record: CookieRecord): CookieRecord {
    return { ...record };
}

/** Jar key: name|domain|path|partitionKey — NUL-joined to avoid collisions. */
function makeKey(parts: {
    name: string;
    domain: string;
    path: string;
    partitionKey: string | null;
}): string {
    return [parts.name, parts.domain, parts.path, parts.partitionKey ?? ""].join("\u0000");
}

function normalizePathValue(value: unknown): string | null {
    if (value === undefined) return "/";
    if (typeof value !== "string") return null;
    const path = value.trim();
    if (!path) return "/";
    return path.startsWith("/") ? path : `/${path}`;
}

function capExpiry(expiresAt: number, nowMs: number): number {
    return Math.min(expiresAt, nowMs + MAX_EXPIRY_MS);
}

/**
 * Defensively validate/normalize an arbitrary value into a CookieRecord.
 * Types are checked field by field; booleans are only true when `=== true`;
 * `sameSite` unrecognized values become null; expiry is capped. CHIPS is
 * fail-closed: a partitioned record without Secure + SameSite=None +
 * a valid partition key is REJECTED (null), never silently downgraded to
 * an unpartitioned cookie.
 */
function sanitizeRecord(raw: unknown, nowMs: number): CookieRecord | null {
    if (!isRecordObject(raw)) return null;

    if (typeof raw.name !== "string" || !COOKIE_NAME_RE.test(raw.name)) return null;
    if (typeof raw.value !== "string") return null;
    const rawValue = raw.value.trim();
    if (CONTROL_RE.test(rawValue) || rawValue.includes(";")) return null;
    const value = stripSurroundingQuotes(rawValue);
    if (CONTROL_RE.test(value)) return null;

    if (typeof raw.domain !== "string") return null;
    const domain = normalizeDomainValue(raw.domain);
    if (!domain) return null;

    const path = normalizePathValue(raw.path);
    if (path === null || CONTROL_RE.test(path)) return null;

    const secure = raw.secure === true;
    const httpOnly = raw.httpOnly === true;
    const partitioned = raw.partitioned === true;
    const hostOnly = raw.hostOnly === true;
    const sameSite = canonicalSameSite(raw.sameSite);

    let expiresAt: number | null = null;
    if (raw.expiresAt !== null && raw.expiresAt !== undefined) {
        const parsed = finiteTrunc(raw.expiresAt);
        if (parsed === null) return null;
        expiresAt = capExpiry(parsed, nowMs);
    }

    const createdAt = finiteTrunc(raw.createdAt) ?? nowMs;

    let partitionKey: string | null = null;
    if (partitioned) {
        partitionKey = normalizePartitionKey(raw.partitionKey);
        if (!secure || sameSite !== "None" || !partitionKey) return null;
    }

    return {
        name: raw.name,
        value,
        domain,
        path,
        secure,
        httpOnly,
        sameSite,
        partitioned,
        partitionKey,
        hostOnly,
        expiresAt,
        createdAt
    };
}

/**
 * Registrable host ("site") of a top-level URL, used as the CHIPS
 * partition key. Only http/https URLs qualify: invalid, opaque
 * (`data:`, `about:blank`, …), and non-string input return null.
 * `http://localhost:3000` returns "localhost" (registrableHost treats
 * localhost as its own site); `*.localhost` and IP literals are also
 * returned as-is by that helper — see the file header.
 */
export function partitionKeyForTopLevel(topLevelUrl: unknown): string | null {
    const url = parseHttpUrl(topLevelUrl);
    if (!url) return null;
    const registrable = registrableHost(normalizeHost(url.hostname));
    return registrable || null;
}

/**
 * Parse a `Set-Cookie` header (RFC6265-lite + CHIPS).
 *
 * - Header must be a string of at most 8192 chars; the first pair must be
 *   `name=value` with a token name (no controls/separators/`=`/`;`) and a
 *   possibly-empty value (one surrounding DQUOTE pair is stripped).
 * - Attributes are case-insensitive. `Domain` strips a leading dot, is
 *   lowercased, and must equal the request host or be a parent of it
 *   (otherwise the cookie is rejected); its presence makes the cookie
 *   not host-only. `Path` must start with `/` or the RFC6265
 *   default-path (directory of the request path) is used.
 *   `Max-Age` (integer seconds) overrides `Expires`; `Max-Age <= 0`
 *   yields `expiresAt = now` (a deletion); invalid values are ignored.
 *   `SameSite` accepts Lax/Strict/None (case-insensitive); invalid
 *   values are ignored. Computed expiries are capped at now + 400 days.
 * - CHIPS rejection: a `Partitioned` cookie without both `Secure` and
 *   `SameSite=None` is rejected (null).
 * - `partitionKey` defaults to null here even for partitioned cookies:
 *   the jar assigns it from the top-level context. `opts.partitionKey`
 *   may pre-supply an already-canonicalized key, and `opts.now` (or a
 *   bare number as `opts`) fixes `createdAt`/expiry computation.
 */
export function parseSetCookie(
    header: unknown,
    requestUrl: unknown,
    opts?: ParseSetCookieOptions | number
): CookieRecord | null {
    const options: ParseSetCookieOptions =
        typeof opts === "number" ? { now: opts } : isRecordObject(opts) ? opts : {};
    const nowMs = finiteTrunc(options.now) ?? Date.now();

    if (typeof header !== "string" || header.length > MAX_HEADER_LENGTH) return null;
    const url = parseHttpUrl(requestUrl);
    if (!url) return null;
    const requestHost = normalizeHost(url.hostname);
    if (!requestHost) return null;

    const segments = header.split(";");
    const first = segments[0] ?? "";
    const eqIndex = first.indexOf("=");
    if (eqIndex < 0) return null;
    const name = first.slice(0, eqIndex).trim();
    if (!COOKIE_NAME_RE.test(name)) return null;
    const rawValue = first.slice(eqIndex + 1).trim();
    if (CONTROL_RE.test(rawValue)) return null;
    const value = stripSurroundingQuotes(rawValue);
    if (CONTROL_RE.test(value)) return null;

    let domain = requestHost;
    let domainAttr: string | null = null;
    let path = defaultPathFor(url.pathname);
    let secure = false;
    let httpOnly = false;
    let partitioned = false;
    let sameSite: SameSiteValue | null = null;
    let maxAge: number | null = null;
    let expiresTs: number | null = null;

    for (const segment of segments.slice(1)) {
        const trimmed = segment.trim();
        if (!trimmed) continue;
        const attrEq = trimmed.indexOf("=");
        const attrName = (attrEq >= 0 ? trimmed.slice(0, attrEq) : trimmed).trim().toLowerCase();
        const attrValue = attrEq >= 0 ? trimmed.slice(attrEq + 1).trim() : "";
        switch (attrName) {
            case "domain": {
                if (!attrValue) break;
                const normalized = normalizeDomainValue(attrValue);
                if (normalized === null) return null;
                domainAttr = normalized;
                break;
            }
            case "path":
                if (attrValue.startsWith("/") && !CONTROL_RE.test(attrValue)) path = attrValue;
                break;
            case "secure":
                secure = true;
                break;
            case "httponly":
                httpOnly = true;
                break;
            case "samesite": {
                const canonical = canonicalSameSite(attrValue);
                if (canonical !== null) sameSite = canonical;
                break;
            }
            case "partitioned":
                partitioned = true;
                break;
            case "max-age": {
                if (/^[+-]?\d+$/.test(attrValue)) {
                    const parsed = Number(attrValue);
                    maxAge = Number.isFinite(parsed)
                        ? parsed
                        : attrValue.startsWith("-")
                          ? -Number.MAX_SAFE_INTEGER
                          : Number.MAX_SAFE_INTEGER;
                }
                break;
            }
            case "expires": {
                const parsed = Date.parse(attrValue);
                if (Number.isFinite(parsed)) expiresTs = parsed;
                break;
            }
            default:
                break;
        }
    }

    let hostOnly = true;
    if (domainAttr !== null) {
        if (requestHost !== domainAttr && !requestHost.endsWith(`.${domainAttr}`)) return null;
        domain = domainAttr;
        hostOnly = false;
    }

    if (partitioned && !(secure && sameSite === "None")) return null;

    let expiresAt: number | null = null;
    if (maxAge !== null) {
        expiresAt = maxAge <= 0 ? nowMs : capExpiry(nowMs + maxAge * 1000, nowMs);
    } else if (expiresTs !== null) {
        expiresAt = capExpiry(expiresTs, nowMs);
    }

    return {
        name,
        value,
        domain,
        path,
        secure,
        httpOnly,
        sameSite,
        partitioned,
        partitionKey: partitioned ? normalizePartitionKey(options.partitionKey) : null,
        hostOnly,
        expiresAt,
        createdAt: nowMs
    };
}

/**
 * In-memory cookie jar with CHIPS partitioning.
 *
 * Records are keyed by name|domain|path|partitionKey. Re-setting an
 * existing key replaces the value/attributes but preserves the original
 * `createdAt` (RFC6265 §5.3). Setting an already-expired cookie deletes
 * any existing record with that key and returns null. Caps evict the
 * oldest records (createdAt ascending, insertion order breaking ties):
 * `maxPerDomain` is per exact domain *string* (not registrable domain),
 * so host-only cookies for different subdomains count separately.
 * All returned records are clones.
 */
export class PartitionedCookieJar {
    private readonly nowFn: () => number;
    private readonly maxCookies: number;
    private readonly maxPerDomain: number;
    private readonly store = new Map<string, CookieRecord>();

    constructor(opts?: PartitionedCookieJarOptions) {
        this.nowFn = typeof opts?.now === "function" ? opts.now : () => Date.now();
        this.maxCookies = sanitizeCap(opts?.maxCookies, DEFAULT_MAX_COOKIES);
        this.maxPerDomain = sanitizeCap(opts?.maxPerDomain, DEFAULT_MAX_PER_DOMAIN);
    }

    private nowMs(): number {
        try {
            const value = this.nowFn();
            return typeof value === "number" && Number.isFinite(value)
                ? Math.trunc(value)
                : Date.now();
        } catch {
            return Date.now();
        }
    }

    private purgeExpired(nowMs: number): void {
        for (const [key, record] of this.store) {
            if (record.expiresAt !== null && record.expiresAt <= nowMs) this.store.delete(key);
        }
    }

    private enforceCaps(): void {
        if (this.maxPerDomain >= 0) {
            const byDomain = new Map<string, Array<[string, CookieRecord]>>();
            for (const entry of this.store) {
                const bucket = byDomain.get(entry[1].domain);
                if (bucket) bucket.push(entry);
                else byDomain.set(entry[1].domain, [entry]);
            }
            for (const bucket of byDomain.values()) {
                if (bucket.length <= this.maxPerDomain) continue;
                const sorted = [...bucket].sort((a, b) => a[1].createdAt - b[1].createdAt);
                for (const [key] of sorted.slice(0, bucket.length - this.maxPerDomain)) {
                    this.store.delete(key);
                }
            }
        }
        if (this.store.size > this.maxCookies) {
            const sorted = [...this.store.entries()].sort(
                (a, b) => a[1].createdAt - b[1].createdAt
            );
            for (const [key] of sorted.slice(0, this.store.size - this.maxCookies)) {
                this.store.delete(key);
            }
        }
    }

    private storeRecord(record: CookieRecord): CookieRecord {
        const key = makeKey(record);
        const existing = this.store.get(key);
        const toStore = cloneRecord(record);
        if (existing) toStore.createdAt = existing.createdAt;
        this.store.set(key, toStore);
        this.enforceCaps();
        return cloneRecord(toStore);
    }

    /**
     * Set a cookie from a `Set-Cookie` header in a request/top-level
     * context. Partitioned cookies take their partition key from
     * `topLevelUrl`; without a valid http(s) top-level URL they are
     * rejected (CHIPS cookies exist only in a partitioned context).
     */
    setFromHeader(
        requestUrl: unknown,
        header: unknown,
        topLevelUrl?: unknown
    ): CookieRecord | null {
        const nowMs = this.nowMs();
        const parsed = parseSetCookie(header, requestUrl, {
            now: nowMs,
            partitionKey: partitionKeyForTopLevel(topLevelUrl)
        });
        if (!parsed) return null;
        if (parsed.partitioned && !parsed.partitionKey) return null;
        if (parsed.expiresAt !== null && parsed.expiresAt <= nowMs) {
            this.store.delete(makeKey(parsed));
            return null;
        }
        return this.storeRecord(parsed);
    }

    /**
     * Store a record directly, after defensive normalization (see
     * `sanitizeRecord`). Returns null for invalid records — including
     * partitioned records lacking Secure + SameSite=None + partition
     * key (fail-closed; the partitioned flag is never silently dropped)
     * — and for already-expired records (which delete the existing key).
     */
    set(record: CookieRecord): CookieRecord | null {
        const nowMs = this.nowMs();
        const sanitized = sanitizeRecord(record, nowMs);
        if (!sanitized) return null;
        if (sanitized.expiresAt !== null && sanitized.expiresAt <= nowMs) {
            this.store.delete(makeKey(sanitized));
            return null;
        }
        return this.storeRecord(sanitized);
    }

    /**
     * Cookies visible for `url` in the context of `topLevelUrl`, purging
     * expired records first. Matching: domain (host-only = exact host;
     * otherwise host equals or is a subdomain of the cookie domain),
     * RFC6265 path-match, Secure only over HTTPS (or trustworthy
     * http://localhost), and CHIPS partition: partitioned cookies are
     * only returned when the top-level site equals their partition key —
     * with no/invalid top-level URL they are NOT returned. HttpOnly
     * cookies are included by default (this jar is host-side; pass
     * `{ includeHttpOnly: false }` for a script-visible view). Sorted by
     * longer path first, then createdAt ascending.
     */
    getCookiesFor(url: unknown, topLevelUrl?: unknown, opts?: GetCookiesOptions): CookieRecord[] {
        const nowMs = finiteTrunc(opts?.now) ?? this.nowMs();
        this.purgeExpired(nowMs);
        const parsedUrl = parseHttpUrl(url);
        if (!parsedUrl) return [];

        const host = normalizeHost(parsedUrl.hostname);
        const requestPath = parsedUrl.pathname || "/";
        const includeHttpOnly = opts?.includeHttpOnly !== false;
        const secureTransport =
            parsedUrl.protocol === "https:" ||
            (parsedUrl.protocol === "http:" && isLocalhostHost(host));
        const topKey = partitionKeyForTopLevel(topLevelUrl);

        const matches: CookieRecord[] = [];
        for (const record of this.store.values()) {
            if (record.hostOnly) {
                if (host !== record.domain) continue;
            } else if (host !== record.domain && !host.endsWith(`.${record.domain}`)) {
                continue;
            }
            if (!pathMatchesDomainPath(record.path, requestPath)) continue;
            if (record.secure && !secureTransport) continue;
            if (record.httpOnly && !includeHttpOnly) continue;
            if (record.partitioned && (topKey === null || topKey !== record.partitionKey)) {
                continue;
            }
            matches.push(record);
        }
        matches.sort((a, b) => b.path.length - a.path.length || a.createdAt - b.createdAt);
        return matches.map(cloneRecord);
    }

    /** `name=value; name2=value2` Cookie header for the visible cookies. */
    headerFor(url: unknown, topLevelUrl?: unknown, opts?: GetCookiesOptions): string {
        return this.getCookiesFor(url, topLevelUrl, opts)
            .map((record) => `${record.name}=${record.value}`)
            .join("; ");
    }

    /** Exact-key lookup by name/domain/path/partitionKey (cloned, or null). */
    find(
        name: unknown,
        domain: unknown,
        path: unknown,
        partitionKey?: string | null
    ): CookieRecord | null {
        if (typeof name !== "string" || typeof domain !== "string") return null;
        this.purgeExpired(this.nowMs());
        const normalizedDomain = normalizeDomainValue(domain);
        if (!normalizedDomain) return null;
        const normalizedPath = normalizePathValue(path) ?? "/";
        const key = makeKey({
            name,
            domain: normalizedDomain,
            path: normalizedPath,
            partitionKey:
                partitionKey === undefined || partitionKey === null
                    ? null
                    : normalizePartitionKey(partitionKey)
        });
        const record = this.store.get(key);
        return record ? cloneRecord(record) : null;
    }

    /** Delete by exact key (domain/path normalized defensively). */
    delete(name: string, domain: string, path: string, partitionKey?: string | null): boolean {
        if (typeof name !== "string" || typeof domain !== "string") return false;
        const normalizedDomain = normalizeDomainValue(domain);
        if (!normalizedDomain) return false;
        const normalizedPath = normalizePathValue(path) ?? "/";
        return this.store.delete(
            makeKey({
                name,
                domain: normalizedDomain,
                path: normalizedPath,
                partitionKey:
                    partitionKey === undefined || partitionKey === null
                        ? null
                        : normalizePartitionKey(partitionKey)
            })
        );
    }

    clear(): void {
        this.store.clear();
    }

    /** Number of live cookies (expired records are purged first). */
    count(): number {
        this.purgeExpired(this.nowMs());
        return this.store.size;
    }

    /** Snapshot of live records (array of clones, insertion order). */
    serialize(): CookieRecord[] {
        this.purgeExpired(this.nowMs());
        return [...this.store.values()].map(cloneRecord);
    }

    /**
     * Rebuild a jar from `serialize()` output (an array, or an object
     * with a `cookies`/`records` array). Never throws: each entry is
     * sanitized defensively, invalid and already-expired entries are
     * dropped, and caps are enforced through the normal store path.
     */
    static deserialize(raw: unknown, opts?: PartitionedCookieJarOptions): PartitionedCookieJar {
        const jar = new PartitionedCookieJar(opts);
        try {
            const entries: unknown[] = Array.isArray(raw)
                ? raw
                : isRecordObject(raw) && Array.isArray(raw.cookies)
                  ? raw.cookies
                  : isRecordObject(raw) && Array.isArray(raw.records)
                    ? raw.records
                    : [];
            const nowMs = jar.nowMs();
            for (const entry of entries) {
                const sanitized = sanitizeRecord(entry, nowMs);
                if (!sanitized) continue;
                if (sanitized.expiresAt !== null && sanitized.expiresAt <= nowMs) continue;
                jar.storeRecord(sanitized);
            }
        } catch {
            // Never throws: return whatever was recovered.
        }
        return jar;
    }
}

export interface StorageAccessGrant {
    origin: string;
    /** Registrable host of the top-level site the grant was made for. */
    topSite: string;
    grantedAt: number;
    expiresAt: number;
}

export interface StorageAccessGrantsOptions {
    now?: () => number;
    ttlMs?: number;
}

function grantKey(origin: string, topSite: string): string {
    return `${origin}\u0000${topSite}`;
}

/**
 * Storage Access API grants, keyed by (origin, top-level site). Origins
 * are canonicalized via `URL.origin` (http/https only); top sites are
 * registrable hosts of the top-level URL. Grants expire after `ttlMs`
 * (default 30 days) and are purged lazily on access.
 */
export class StorageAccessGrants {
    private readonly nowFn: () => number;
    private readonly defaultTtlMs: number;
    private readonly grants = new Map<string, StorageAccessGrant>();

    constructor(opts?: StorageAccessGrantsOptions) {
        this.nowFn = typeof opts?.now === "function" ? opts.now : () => Date.now();
        this.defaultTtlMs = sanitizeTtl(opts?.ttlMs, DEFAULT_GRANT_TTL_MS);
    }

    private nowMs(): number {
        try {
            const value = this.nowFn();
            return typeof value === "number" && Number.isFinite(value)
                ? Math.trunc(value)
                : Date.now();
        } catch {
            return Date.now();
        }
    }

    private purgeExpired(nowMs: number): void {
        for (const [key, grant] of this.grants) {
            if (grant.expiresAt <= nowMs) this.grants.delete(key);
        }
    }

    /**
     * Grant storage access for `origin` under the registrable site of
     * `topLevelUrl`, replacing any existing grant for the same pair.
     * Returns null for non-http(s)/invalid origins or top-level URLs.
     */
    grant(
        origin: unknown,
        topLevelUrl: unknown,
        opts?: { ttlMs?: number }
    ): StorageAccessGrant | null {
        const canonical = canonicalOrigin(origin);
        if (!canonical) return null;
        const topSite = partitionKeyForTopLevel(topLevelUrl);
        if (!topSite) return null;
        const nowMs = this.nowMs();
        const ttl = sanitizeTtl(opts?.ttlMs, this.defaultTtlMs);
        const expiresAt = nowMs + ttl;
        if (!Number.isFinite(expiresAt)) return null;
        const grant: StorageAccessGrant = {
            origin: canonical,
            topSite,
            grantedAt: nowMs,
            expiresAt
        };
        this.grants.set(grantKey(canonical, topSite), grant);
        return { ...grant };
    }

    /** True when an unexpired grant exists for (origin, top-level site). */
    has(origin: unknown, topLevelUrl: unknown): boolean {
        const canonical = canonicalOrigin(origin);
        if (!canonical) return false;
        const topSite = partitionKeyForTopLevel(topLevelUrl);
        if (!topSite) return false;
        this.purgeExpired(this.nowMs());
        return this.grants.has(grantKey(canonical, topSite));
    }

    /**
     * Revoke the grant for (origin, top-level site). With no top-level
     * URL argument, revokes every grant for the origin. Returns whether
     * anything was removed.
     */
    revoke(origin: unknown, topLevelUrl?: unknown): boolean {
        const canonical = canonicalOrigin(origin);
        if (!canonical) return false;
        this.purgeExpired(this.nowMs());
        if (topLevelUrl === undefined) {
            let removed = false;
            for (const [key, grant] of this.grants) {
                if (grant.origin === canonical) {
                    this.grants.delete(key);
                    removed = true;
                }
            }
            return removed;
        }
        const topSite = partitionKeyForTopLevel(topLevelUrl);
        if (!topSite) return false;
        return this.grants.delete(grantKey(canonical, topSite));
    }

    clear(): void {
        this.grants.clear();
    }

    /** Unexpired grants (clones, insertion order). */
    list(): StorageAccessGrant[] {
        this.purgeExpired(this.nowMs());
        return [...this.grants.values()].map((grant) => ({ ...grant }));
    }

    serialize(): StorageAccessGrant[] {
        return this.list();
    }

    /**
     * Rebuild from `serialize()` output (an array, or an object with a
     * `grants` array). Never throws: entries are sanitized (canonical
     * http(s) origin, valid top site, finite expiry), expired entries
     * are dropped.
     */
    static deserialize(raw: unknown, opts?: StorageAccessGrantsOptions): StorageAccessGrants {
        const store = new StorageAccessGrants(opts);
        try {
            const entries: unknown[] = Array.isArray(raw)
                ? raw
                : isRecordObject(raw) && Array.isArray(raw.grants)
                  ? raw.grants
                  : [];
            const nowMs = store.nowMs();
            for (const entry of entries) {
                if (!isRecordObject(entry)) continue;
                const origin = canonicalOrigin(entry.origin);
                if (!origin) continue;
                const topSite =
                    typeof entry.topSite === "string" ? normalizePartitionKey(entry.topSite) : null;
                if (!topSite) continue;
                const expiresAt = finiteTrunc(entry.expiresAt);
                if (expiresAt === null || expiresAt <= nowMs) continue;
                const grantedAt = finiteTrunc(entry.grantedAt) ?? nowMs;
                if (grantedAt > expiresAt) continue;
                store.grants.set(grantKey(origin, topSite), {
                    origin,
                    topSite,
                    grantedAt,
                    expiresAt
                });
            }
        } catch {
            // Never throws: return whatever was recovered.
        }
        return store;
    }
}

export interface StorageAccessShimOptions {
    realOrigin: string;
    topLevelUrl: string;
    force?: boolean;
}

/**
 * Install `hasStorageAccess` / `requestStorageAccess` on a document-like
 * object, backed by `grants` for the captured origin/top-level pair.
 * Returns false (installing nothing) when `doc` is not an object, the
 * options/grants are unusable, a native `hasStorageAccess` already
 * exists and `force` is not set, or the properties cannot be defined
 * (e.g. a frozen document). `requestStorageAccess` grants immediately
 * (this is an embedder shim, not a user-gesture gate) and resolves; if
 * the grant cannot be made it rejects with a TypeError, mirroring the
 * native API's failure mode. `win` is accepted for call-site symmetry
 * with native shims and is not otherwise used.
 */
export function installStorageAccessShim(
    win: any,
    doc: any,
    grants: StorageAccessGrants,
    opts: StorageAccessShimOptions
): boolean {
    void win;
    if (!doc || typeof doc !== "object") return false;
    if (!isRecordObject(opts)) return false;
    if (typeof opts.realOrigin !== "string" || !opts.realOrigin) return false;
    if (typeof opts.topLevelUrl !== "string" || !opts.topLevelUrl) return false;
    if (!grants || typeof grants.has !== "function" || typeof grants.grant !== "function") {
        return false;
    }
    if (typeof doc.hasStorageAccess === "function" && !opts.force) return false;

    const realOrigin = opts.realOrigin;
    const topLevelUrl = opts.topLevelUrl;
    const hasStorageAccess = async (): Promise<boolean> => grants.has(realOrigin, topLevelUrl);
    const requestStorageAccess = async (): Promise<void> => {
        const granted = grants.grant(realOrigin, topLevelUrl);
        if (!granted) {
            throw new TypeError(
                "requestStorageAccess: unable to grant storage access for this origin/top-level site"
            );
        }
    };

    try {
        Object.defineProperty(doc, "hasStorageAccess", {
            value: hasStorageAccess,
            writable: true,
            configurable: true,
            enumerable: true
        });
        Object.defineProperty(doc, "requestStorageAccess", {
            value: requestStorageAccess,
            writable: true,
            configurable: true,
            enumerable: true
        });
    } catch {
        return false;
    }
    return true;
}
