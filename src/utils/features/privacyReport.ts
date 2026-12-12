// Privacy Report heuristics, in the spirit of the Brave Shields panel,
// Firefox Enhanced Tracking Protection panel, and the Safari Privacy Report.
//
// Given a page URL and the resource URLs observed while loading it, this
// module classifies each resource as first-party / third-party (by
// registrable site, not by origin) and flags hosts that appear on a small
// hard-coded list of well-known tracker / advertising domains.
//
// Honest limitations (this is a heuristic summary, not a blocker):
// - Registrable-domain detection is naive: last two labels, extended to
//   last three labels for the small SECOND_LEVEL_SUFFIXES set below. It is
//   NOT the Public Suffix List. Structures missing from the set (and PSL
//   exceptions) will be mis-grouped, and distinct tenants of a public
//   suffix service such as `*.github.io` will be treated as one site.
// - TRACKER_HOST_SUFFIXES is a short static snapshot of well-known
//   analytics/ads domains. It is not EasyPrivacy/Disconnect, is never
//   updated automatically, and says nothing about what a host actually
//   does. A listed host is a "blocked candidate", not proof of tracking:
//   some listed services also serve legitimate content, and self-hosted /
//   first-party-proxied / CNAME-cloaked trackers are not detected at all.
// - Classification is by hostname only. Resource `type` is carried for
//   future use and does not affect any count today.
// - No DOM, network, or platform APIs are used; `new URL` only.

/**
 * Common second-level suffixes under multi-label public suffixes. When the
 * last two labels of a host are in this set, the registrable host is the
 * last three labels (e.g. `www.example.co.uk` -> `example.co.uk`).
 * Deliberately small and incomplete; see the limitations note above.
 */
export const SECOND_LEVEL_SUFFIXES: ReadonlySet<string> = new Set([
    "co.uk",
    "org.uk",
    "com.au",
    "net.au",
    "org.au",
    "co.jp",
    "or.jp",
    "ne.jp",
    "co.kr",
    "com.br",
    "com.cn",
    "com.tw",
    "co.nz",
    "com.sg",
    "co.in",
]);

/**
 * Host suffixes of well-known tracker / advertising / analytics services.
 * A host matches when it equals a suffix or ends with `"." + suffix`, so
 * `www.google-analytics.com` matches but `notgoogle-analytics.com` and
 * `google-analytics.com.evil.example` do not. `connect.facebook.net` is
 * listed explicitly even though `facebook.net` already covers it.
 * `twitter.com` is intentionally as broad as the widget/embed hosts under
 * it (e.g. `platform.twitter.com`); `ads.yahoo.com` and `bat.bing.com`
 * are deliberately narrow rather than covering all of yahoo.com / bing.com.
 */
export const TRACKER_HOST_SUFFIXES: readonly string[] = Object.freeze([
    "google-analytics.com",
    "googletagmanager.com",
    "doubleclick.net",
    "googlesyndication.com",
    "facebook.net",
    "connect.facebook.net",
    "twitter.com",
    "scorecardresearch.com",
    "quantserve.com",
    "chartbeat.com",
    "amazon-adsystem.com",
    "adnxs.com",
    "criteo.com",
    "pubmatic.com",
    "rubiconproject.com",
    "ads.yahoo.com",
    "hotjar.com",
    "clarity.ms",
    "segment.io",
    "mixpanel.com",
    "bat.bing.com",
    "snap.licdn.com",
]);

export type ResourceType = "script" | "image" | "fetch" | "font" | "stylesheet" | "other";

export interface ResourceRef {
    url: string;
    type?: ResourceType;
}

export interface ThirdPartyHost {
    host: string;
    count: number;
}

export interface PrivacyReport {
    /** Normalized hostname of the page, or "" when the page URL is unusable. */
    pageHost: string;
    /**
     * Number of counted resources. Invalid URLs and non-HTTP(S) URLs
     * (including `data:` and `blob:`) are skipped entirely: they appear in
     * no count in this report, including `total`.
     */
    total: number;
    /** Counted resources on the same registrable site as the page. */
    firstParty: number;
    thirdParty: number;
    /**
     * Counted third-party resources whose host is on
     * TRACKER_HOST_SUFFIXES. These are candidates a shield/blocker would
     * block; nothing has actually been blocked by this module.
     */
    trackersBlockedCandidate: number;
    /** Distinct tracker hostnames observed, sorted alphabetically. */
    trackerHosts: string[];
    /**
     * Third-party hosts with request counts, sorted by count descending
     * and then by host ascending. Tracker hosts are included here too.
     */
    thirdPartyHosts: ThirdPartyHost[];
}

export type PrivacyLocale = "en" | "jp";

// Normalize a hostname-ish string: trim, lowercase, strip a trailing dot,
// a leading "*." / ".", any path/query/fragment, and a single ":port".
// Full URLs ("https://host/path") are tolerated and reduced to their host.
// Bracketed IPv6 literals are returned without the brackets so "[::1]"
// and "::1" agree. Returns "" for non-strings and empty input.
function normalizeHostname(value: unknown): string {
    if (typeof value !== "string") return "";
    let host = value.trim().toLowerCase();
    if (!host) return "";
    if (host.includes("://")) {
        try {
            host = new URL(host).hostname.toLowerCase();
        } catch {
            return "";
        }
    } else {
        if (host.startsWith("*.")) host = host.slice(2);
        const pathStart = host.search(/[/?#]/);
        if (pathStart >= 0) host = host.slice(0, pathStart);
    }
    if (host.startsWith("[")) {
        const close = host.indexOf("]");
        return close > 1 ? host.slice(1, close) : "";
    }
    host = host.replace(/^\.+/, "");
    if (host.startsWith("*.")) host = host.slice(2);
    // A single colon can only be a port separator here; multiple colons
    // mean a bare IPv6 literal, which is returned unchanged below.
    const colon = host.indexOf(":");
    if (colon >= 0 && colon === host.lastIndexOf(":")) host = host.slice(0, colon);
    return host.replace(/\.+$/, "");
}

function isIpHost(host: string): boolean {
    if (host.includes(":")) return true; // bare IPv6 (brackets already stripped)
    const labels = host.split(".");
    return (
        labels.length === 4 &&
        labels.every((label) => /^\d{1,3}$/.test(label) && Number(label) <= 255)
    );
}

/**
 * Naive registrable host ("site") for a hostname: the last two labels, or
 * the last three when the last two are a known second-level suffix such as
 * `co.uk`. `localhost` (and any `*.localhost`), IP literals, and
 * single-label hosts are returned as-is. Empty input returns "".
 */
export function registrableHost(hostname: string): string {
    const host = normalizeHostname(hostname);
    if (!host) return "";
    if (host === "localhost" || host.endsWith(".localhost") || isIpHost(host)) return host;
    const labels = host.split(".").filter(Boolean);
    if (labels.length <= 2) return labels.join(".");
    const lastTwo = labels.slice(-2).join(".");
    if (SECOND_LEVEL_SUFFIXES.has(lastTwo)) return labels.slice(-3).join(".");
    return lastTwo;
}

/** True when both hosts share the same naive registrable host. */
export function sameSite(a: string, b: string): boolean {
    const siteA = registrableHost(a);
    return siteA !== "" && siteA === registrableHost(b);
}

/** True when the host equals, or is a subdomain of, a known tracker suffix. */
export function isTrackerHost(hostname: string): boolean {
    const host = normalizeHostname(hostname);
    if (!host || host === "localhost" || host.endsWith(".localhost") || isIpHost(host)) {
        return false;
    }
    return TRACKER_HOST_SUFFIXES.some(
        (suffix) => host === suffix || host.endsWith(`.${suffix}`),
    );
}

// Parse the page URL. Only HTTP(S) pages yield a host/base; a bare host
// ("www.example.com/page") is tolerated as HTTPS. Anything else yields
// null, meaning "no first party": every counted resource is third-party
// and relative resource URLs cannot be resolved.
function parsePageUrl(pageUrl: unknown): { hostname: string; href: string } | null {
    if (typeof pageUrl !== "string" || !pageUrl.trim()) return null;
    const candidates = [pageUrl.trim(), `https://${pageUrl.trim()}`];
    for (const candidate of candidates) {
        try {
            const url = new URL(candidate);
            if (url.protocol !== "http:" && url.protocol !== "https:") return null;
            const hostname = normalizeHostname(url.hostname);
            return hostname ? { hostname, href: url.href } : null;
        } catch {
            // Try the next candidate form.
        }
    }
    return null;
}

// Resolve one resource URL against the page (when available). Returns its
// normalized hostname, or null when the entry must be skipped entirely:
// non-string/empty, unparseable even against the page base, or a
// non-HTTP(S) scheme such as data:, blob:, javascript:, or sf:.
function resourceHostname(rawUrl: unknown, pageHref: string | null): string | null {
    if (typeof rawUrl !== "string" || !rawUrl.trim()) return null;
    try {
        const url = pageHref ? new URL(rawUrl.trim(), pageHref) : new URL(rawUrl.trim());
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;
        return normalizeHostname(url.hostname) || null;
    } catch {
        return null;
    }
}

function compareHosts(a: ThirdPartyHost, b: ThirdPartyHost): number {
    if (b.count !== a.count) return b.count - a.count;
    return a.host < b.host ? -1 : a.host > b.host ? 1 : 0;
}

/**
 * Classify observed resources for a page. First-party means same
 * registrable site as the page (subdomains included), not same origin.
 * Relative resource URLs are resolved against the page URL. Invalid and
 * non-HTTP(S) resource URLs are skipped entirely (see PrivacyReport).
 * At runtime, plain string entries in `resources` are also tolerated and
 * treated as `{ url }`.
 */
export function analyzePrivacy(pageUrl: string, resources: ResourceRef[]): PrivacyReport {
    const page = parsePageUrl(pageUrl);
    const pageHost = page?.hostname ?? "";
    const pageSite = pageHost ? registrableHost(pageHost) : "";

    let total = 0;
    let firstParty = 0;
    let trackersBlockedCandidate = 0;
    const thirdPartyCounts = new Map<string, number>();
    const trackerHosts = new Set<string>();

    if (Array.isArray(resources)) {
        for (const resource of resources) {
            const rawUrl =
                typeof resource === "string"
                    ? resource
                    : (resource as { url?: unknown } | null)?.url;
            const host = resourceHostname(rawUrl, page?.href ?? null);
            if (!host) continue;
            total += 1;
            if (pageSite && registrableHost(host) === pageSite) {
                firstParty += 1;
                continue;
            }
            thirdPartyCounts.set(host, (thirdPartyCounts.get(host) ?? 0) + 1);
            if (isTrackerHost(host)) {
                trackersBlockedCandidate += 1;
                trackerHosts.add(host);
            }
        }
    }

    return {
        pageHost,
        total,
        firstParty,
        thirdParty: total - firstParty,
        trackersBlockedCandidate,
        trackerHosts: [...trackerHosts].sort(),
        thirdPartyHosts: [...thirdPartyCounts.entries()]
            .map(([host, count]) => ({ host, count }))
            .sort(compareHosts),
    };
}

function safeCount(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value)
        ? Math.max(0, Math.trunc(value))
        : 0;
}

/**
 * One-line human summary, e.g.
 * "12 trackers blocked on this site · 34 third-party requests".
 * `locale` is "en" (default) or "jp"; an options object `{ locale }` is
 * also accepted. Wording follows the trackersBlockedCandidate /
 * thirdParty counts, with correct singular/plural in English.
 */
export function summarizePrivacy(
    report: PrivacyReport,
    locale: PrivacyLocale | { locale?: PrivacyLocale } = "en",
): string {
    const resolved = typeof locale === "string" ? locale : locale?.locale;
    const trackers = safeCount((report as { trackersBlockedCandidate?: unknown } | null)?.trackersBlockedCandidate);
    const thirdParty = safeCount((report as { thirdParty?: unknown } | null)?.thirdParty);
    if (resolved === "jp") {
        return `${trackers}件のトラッカーがブロック候補です · ${thirdParty}件のサードパーティリクエスト`;
    }
    return `${trackers} tracker${trackers === 1 ? "" : "s"} blocked on this site · ${thirdParty} third-party request${thirdParty === 1 ? "" : "s"}`;
}
