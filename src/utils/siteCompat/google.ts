// Google-host compatibility helpers (pure; no DOM/network/storage).
//
// Why this exists: Scramjet's cookie jar (shared/cookie.ts in the pinned
// build) keys cookies by `domain@path@name` with NO partition key, drops
// `__Host-` cookies unless Secure + no Domain + Path=/, drops `__Secure-`
// cookies without Secure, and defaults missing SameSite to Lax. Its
// same-site computation is a naive last-two-labels registrable domain
// (with a `www.` strip), which misclassifies e.g. mail.google.co.uk vs
// www.google.co.uk as cross-site. Live Google Set-Cookie headers observed
// 2026-12-11 (Chrome UA, curl): NID `Domain=.google.com; Secure; HttpOnly;
// SameSite=none`, `__Secure-STRP ... SameSite=strict`, `SEARCH_SAMESITE
// ... SameSite=strict` (no Secure), `AEC ... SameSite=lax`, and
// `__Host-GAPS ... Path=/; Secure; HttpOnly` (no Domain, no SameSite) on
// accounts.google.com. Those all pass the jar as-is; the normalizer below
// only repairs the shapes Google could plausibly send that the jar (or
// Chrome's SameSite=None-requires-Secure rule) would drop, and is a no-op
// for non-Google hosts and for already-valid Google cookies.
//
// Intended wiring (lead-owned files, not done here):
// - Cookie normalization: tap Scramjet `fetch.preresponse` (runs before
//   handleCookies ingests Set-Cookie into the jar) and rewrite each
//   `set-cookie` raw header through `normalizeGoogleSetCookie`.
// - Storage access: use `storageAccessPlan` to pick the `force` flag in
//   browserWorkspace.installStorageAccessForTab (see patch spec).
// - Long-poll timeout: use `isGoogleLongPollCandidate` in public/sw.js
//   routePlain to skip the 25s ROUTE_TIMEOUT_MS race for Gmail/Calendar
//   sync XHRs (inline equivalent; sw.js cannot import TS).

export type GoogleService =
    | "search"
    | "gmail"
    | "calendar"
    | "accounts"
    | "consent"
    | "google";

export type SiteRelation = "none" | "same-origin" | "same-site" | "cross-site";
export type SameSiteContext = "strict" | "lax" | "cross-site";

function parseUrl(value: unknown): URL | null {
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value.trim());
        if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ws:" && url.protocol !== "wss:") return null;
        return url;
    } catch {
        return null;
    }
}

function normalizeHost(host: string): string {
    return host.trim().toLowerCase().replace(/\.+$/, "");
}

/**
 * Index of the `google` label if `host` is a google.* host: `google.com`,
 * `www.google.co.uk`, `mail.google.com` -> index; `google.com.evil.com`,
 * `evilgoogle.com`, `googleusercontent.com` -> -1.
 */
function googleLabelIndex(host: string): number {
    const labels = host.split(".");
    for (let i = 0; i < labels.length; i += 1) {
        if (labels[i] !== "google") continue;
        const rest = labels.slice(i + 1);
        if (rest.length >= 1 && rest.length <= 2 && rest.every((label) => /^[a-z]{2,}$/.test(label))) {
            return i;
        }
    }
    return -1;
}

/** True for bare google.* registrable hosts and any subdomain of them. */
export function isGoogleHost(hostname: unknown): boolean {
    if (typeof hostname !== "string") return false;
    const host = normalizeHost(hostname);
    if (!host || !host.includes(".")) return false;
    return googleLabelIndex(host) >= 0;
}

/**
 * Registrable site for same-site comparisons. Google-aware: the site is
 * the `google.<tld>[.<tld2>]` suffix (google.co.uk, not co.uk). Other
 * hosts use the same naive last-two-labels rule as Scramjet (no PSL);
 * localhost/IPs/single labels are returned as-is.
 */
export function googleRegistrableSite(hostname: unknown): string | null {
    if (typeof hostname !== "string") return null;
    const host = normalizeHost(hostname);
    if (!host) return null;
    const gi = googleLabelIndex(host);
    if (gi >= 0) return host.slice(host.indexOf("google."));
    if (/^[0-9.]+$/.test(host) || host.includes(":") || !host.includes(".")) return host;
    const labels = host.split(".");
    return labels.slice(-2).join(".");
}

/** Classify a google.* URL. Non-Google URLs return null. */
export function googleServiceForUrl(value: unknown): GoogleService | null {
    const url = parseUrl(value);
    if (!url) return null;
    const host = normalizeHost(url.hostname);
    if (!isGoogleHost(host)) return null;
    const firstLabel = host.split(".")[0];
    if (firstLabel === "mail") return "gmail";
    if (firstLabel === "calendar") return "calendar";
    if (firstLabel === "accounts") return "accounts";
    if (firstLabel === "consent") return "consent";
    // Bare google.* or www.google.* is Google Search.
    const site = googleRegistrableSite(host);
    if (host === site || firstLabel === "www") return "search";
    return "google";
}

/**
 * Relation between initiator and target, mirroring Scramjet's
 * computeFetchSite but with google-aware registrable domains.
 */
export function sameSiteRelation(initiatorUrl: unknown, targetUrl: unknown): SiteRelation {
    const initiator = parseUrl(initiatorUrl);
    const target = parseUrl(targetUrl);
    if (!initiator || !target) return "none";
    const normScheme = (u: URL) => (u.protocol === "ws:" ? "http:" : u.protocol === "wss:" ? "https:" : u.protocol);
    if (normScheme(initiator) === normScheme(target) && initiator.host === target.host) return "same-origin";
    if (
        normScheme(initiator) === normScheme(target) &&
        googleRegistrableSite(initiator.hostname) === googleRegistrableSite(target.hostname)
    ) {
        return "same-site";
    }
    return "cross-site";
}

/**
 * Scramjet jar SameSite context for a request (mirrors upstream
 * computeSameSiteContext, google-aware). "strict" = jar sends all
 * cookies; "lax" = Strict blocked (top-level GET/HEAD navigation);
 * "cross-site" = only SameSite=None sent.
 */
export function scramjetSameSiteContext(
    initiatorUrl: unknown,
    targetUrl: unknown,
    opts?: { destination?: string; method?: string; crossSiteRedirect?: boolean },
): SameSiteContext {
    const target = parseUrl(targetUrl);
    if (!target) return "strict";
    const isNavigation = opts?.destination === "document" || opts?.destination === "iframe";
    const method = (opts?.method ?? "GET").toUpperCase();
    const isSafeMethod = method === "GET" || method === "HEAD";
    if (opts?.crossSiteRedirect) return isNavigation && isSafeMethod ? "lax" : "cross-site";
    const initiator = parseUrl(initiatorUrl);
    if (!initiator) return "strict";
    const relation = sameSiteRelation(initiator.href, target.href);
    if (relation === "same-origin" || relation === "same-site") return "strict";
    return isNavigation && isSafeMethod ? "lax" : "cross-site";
}

export interface StorageAccessPlan {
    /** "native" = leave the browser's hasStorageAccess alone; "shim" = install the grants-backed shim. */
    mode: "native" | "shim";
    /** Value to pass as `force` when installing the shim. */
    force: boolean;
    reason: string;
}

/**
 * Decide whether the grants-backed storage-access shim should be forced
 * for a proxied document. Every proxied frame is same-origin with the
 * Superfission host, so the NATIVE document.hasStorageAccess() returns
 * true for first-party documents (e.g. a Gmail tab). Forcing the shim
 * there makes hasStorageAccess() return false until requestStorageAccess()
 * is called, which breaks Google code paths that only check (consent /
 * signin interstitials). Only force the shim for genuinely cross-site
 * embeds (a Google subframe inside a non-Google proxied top page), where
 * the grant must be keyed by the real subframe origin.
 */
export function storageAccessPlan(realUrl: unknown, topLevelRealUrl: unknown): StorageAccessPlan {
    const real = parseUrl(realUrl);
    const top = parseUrl(topLevelRealUrl);
    if (!real || !top) return { mode: "native", force: false, reason: "unparseable url" };
    const relation = sameSiteRelation(top.href, real.href);
    if (relation === "same-origin" || relation === "same-site") {
        return { mode: "native", force: false, reason: "first-party proxied document; native hasStorageAccess is true" };
    }
    return { mode: "shim", force: true, reason: "cross-site embed; grant keyed by real subframe origin" };
}

interface ParsedSetCookieLike {
    name: string;
    lowerName: string;
    attrs: Array<{ key: string; value: string; raw: string }>;
}

function parseSetCookieLike(header: string): ParsedSetCookieLike | null {
    const segments = header.split(";").map((s) => s.trim()).filter((s) => s.length > 0);
    if (segments.length === 0) return null;
    const first = segments[0];
    const eq = first.indexOf("=");
    const name = (eq >= 0 ? first.slice(0, eq) : first).trim();
    if (!name) return null;
    const attrs = segments.slice(1).map((raw) => {
        const ae = raw.indexOf("=");
        return {
            key: (ae >= 0 ? raw.slice(0, ae) : raw).trim().toLowerCase(),
            value: ae >= 0 ? raw.slice(ae + 1).trim() : "",
            raw,
        };
    });
    return { name, lowerName: name.toLowerCase(), attrs };
}

/**
 * Replicates the pinned Scramjet jar's prefix acceptance rules:
 * `__Secure-` requires Secure; `__Host-` requires Secure, no Domain,
 * and Path=/. Other cookies are accepted.
 */
export function scramjetJarVerdict(header: unknown): { accepted: boolean; reason: string } {
    if (typeof header !== "string") return { accepted: false, reason: "not a string" };
    const parsed = parseSetCookieLike(header);
    if (!parsed) return { accepted: false, reason: "empty cookie" };
    const secure = parsed.attrs.some((a) => a.key === "secure");
    const domain = parsed.attrs.find((a) => a.key === "domain");
    const path = parsed.attrs.find((a) => a.key === "path");
    if (parsed.lowerName.startsWith("__secure-") && !secure) {
        return { accepted: false, reason: "__Secure- prefix without Secure" };
    }
    if (parsed.lowerName.startsWith("__host-")) {
        if (!secure) return { accepted: false, reason: "__Host- prefix without Secure" };
        if (domain) return { accepted: false, reason: "__Host- prefix with Domain" };
        if (!path || path.value !== "/") return { accepted: false, reason: "__Host- prefix without Path=/" };
    }
    return { accepted: true, reason: "accepted by jar prefix rules" };
}

/**
 * Repair a Google `Set-Cookie` header so the Scramjet jar (and Chrome's
 * SameSite=None-requires-Secure / CHIPS rules) accept it. No-op (header
 * returned verbatim) for non-Google request URLs and for already-valid
 * cookies. Rules, applied in order:
 * - `__Host-` cookies: drop any Domain attribute; force Path=/.
 * - `__Secure-` cookies without Secure: append Secure.
 * - SameSite=None without Secure: append Secure.
 * - Partitioned cookies: append Secure if missing; set SameSite=None
 *   (replace a non-None value, append if absent).
 * Attribute order/casing of untouched segments is preserved.
 */
export function normalizeGoogleSetCookie(header: unknown, requestUrl: unknown): string {
    if (typeof header !== "string" || !header.trim()) return typeof header === "string" ? header : "";
    const url = parseUrl(requestUrl);
    if (!url || !isGoogleHost(url.hostname)) return header;
    const parsed = parseSetCookieLike(header);
    if (!parsed) return header;

    let segments = header.split(";").map((s) => s.trim()).filter((s) => s.length > 0);
    const nameValue = segments[0];
    let rest = segments.slice(1);
    const keyOf = (seg: string) => {
        const ae = seg.indexOf("=");
        return (ae >= 0 ? seg.slice(0, ae) : seg).trim().toLowerCase();
    };
    const hasKey = (key: string) => rest.some((s) => keyOf(s) === key);
    const attrValue = (key: string) => {
        const seg = rest.find((s) => keyOf(s) === key);
        if (!seg) return null;
        const ae = seg.indexOf("=");
        return ae >= 0 ? seg.slice(ae + 1).trim() : "";
    };

    const isHostPrefixed = parsed.lowerName.startsWith("__host-");
    const isSecurePrefixed = parsed.lowerName.startsWith("__secure-");
    const isPartitioned = hasKey("partitioned");

    if (isHostPrefixed) {
        rest = rest.filter((s) => keyOf(s) !== "domain");
        const pathIndex = rest.findIndex((s) => keyOf(s) === "path");
        if (pathIndex >= 0) rest[pathIndex] = "Path=/";
        else rest.push("Path=/");
    }

    const secure = hasKey("secure");
    const sameSite = attrValue("samesite");
    const sameSiteNone = sameSite !== null && sameSite.toLowerCase() === "none";
    if ((isSecurePrefixed || sameSiteNone || isPartitioned) && !secure) {
        rest.push("Secure");
    }

    if (isPartitioned) {
        const ssIndex = rest.findIndex((s) => keyOf(s) === "samesite");
        if (ssIndex >= 0) rest[ssIndex] = "SameSite=None";
        else rest.push("SameSite=None");
    }

    return [nameValue, ...rest].join("; ");
}

/** Static-asset path extensions never used by Gmail/Calendar sync XHRs. */
const STATIC_ASSET_RE = /\.(?:js|mjs|css|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|json|map)(?:\?.*)?$/i;

/**
 * Heuristic: is this request a Gmail/Calendar sync long-poll (fetch/XHR,
 * destination "") that must not be killed by the service worker's 25s
 * route timeout? Deliberately host-scoped to gmail/calendar services;
 * document/script/style destinations and static assets are excluded.
 */
export function isGoogleLongPollCandidate(
    value: unknown,
    opts?: { destination?: string; method?: string },
): boolean {
    const url = parseUrl(value);
    if (!url) return false;
    const service = googleServiceForUrl(url.href);
    if (service !== "gmail" && service !== "calendar") return false;
    const destination = opts?.destination ?? "";
    if (destination !== "") return false;
    if (STATIC_ASSET_RE.test(url.pathname)) return false;
    return true;
}
