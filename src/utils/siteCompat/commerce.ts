// Commerce (Amazon/eBay) site-compat helpers for the Superfission SW
// interception layer. Pure and dependency-free so it can be unit-tested
// in isolation; not yet wired into public/sw.js / public/dnr-sw.js.
//
// Why this exists — codec mismatch (verified against production config):
//   * Production Scramjet codec is Base32 (RFC 4648, no padding), configured
//     in src/components/settings/Loader.astro (codec.encode/decode). The
//     proxied URL is: <prefix>/<frame>/<base32(full-target-url)>?<meta>
//     where <full-target-url> includes its own query string (hash is
//     encoded separately and never reaches the SW).
//   * public/dnr-sw.js decodeProxiedUrl()/proxiedUrlFor() assume the
//     scramjet-controller *default* codec (encodeURIComponent, see
//     node_modules/@mercuryworkshop/scramjet-controller/src/index.ts).
//     For every real Base32 proxied URL decodeProxiedUrl returns null, so
//     sfInterceptedRoute() in public/sw.js always falls through to plain
//     Scramjet routing: DNR/webRequest block/redirect/header rules never
//     fire in production (existing tests pass because their fixtures use
//     encodeURIComponent URLs, which production never emits).
//   * If decode were "fixed" alone, sfRedirectResponse() would emit
//     encodeURIComponent segments; Scramjet's Base32 decoder would turn
//     those into garbage bytes and the navigation would break. Any fix
//     must encode with the production codec — as done here — and must
//     gate redirects by method (307 preserves method; stream bodies
//     cannot be replayed by the browser, so non-GET/HEAD fall through).
//
// Scramjet meta params ($rfp, $rfs, ...) are appended by Scramjet itself
// as real query params on proxied URLs and must never be treated as part
// of the target URL. Unknown params are GET-form fields (Scramjet's
// <form> handling) and do belong to the effective target URL.

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP: Record<string, number> = {};
for (let i = 0; i < BASE32_ALPHABET.length; i++) BASE32_LOOKUP[BASE32_ALPHABET[i]] = i;

export const SCRAMJET_META_PARAMS = [
    "$rfp",
    "$rfs",
    "$module",
    "$tf",
    "$pf",
    "$iframe",
    "$mode",
    "$cred",
    "$dest",
    "$io",
    "$fs",
    "$csr",
    "$fakedataurl"
] as const;

const META_PARAM_SET = new Set<string>(SCRAMJET_META_PARAMS);

/** Same algorithm as the production codec in Loader.astro. */
export function base32Encode(input: string): string {
    if (!input) return input;
    const bytes = new TextEncoder().encode(input);
    let bits = 0;
    let value = 0;
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
        value = (value << 8) | bytes[i];
        bits += 8;
        while (bits >= 5) {
            out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
    return out;
}

/**
 * Strict Base32 decode: returns null if any character is outside the
 * production alphabet (the Loader decoder silently skips unknown chars,
 * which would turn encodeURIComponent segments into garbage instead of
 * a clean miss). Leftover trailing bits (< 8) are ignored, matching the
 * encoder.
 */
export function base32DecodeStrict(input: string): string | null {
    if (!input) return null;
    let bits = 0;
    let value = 0;
    const bytes: number[] = [];
    for (let i = 0; i < input.length; i++) {
        const c = BASE32_LOOKUP[input[i]];
        if (c === undefined) return null;
        value = (value << 5) | c;
        bits += 5;
        if (bits >= 8) {
            bytes.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return new TextDecoder().decode(new Uint8Array(bytes));
}

/** URL href up to and including the `/` before the last pathname segment. */
export function framePrefixOf(urlString: string): string | null {
    try {
        if (typeof urlString !== "string" || !urlString) return null;
        const parsed = new URL(urlString);
        const slash = parsed.pathname.lastIndexOf("/");
        if (slash === -1) return null;
        return parsed.origin + parsed.pathname.slice(0, slash + 1);
    } catch {
        return null;
    }
}

/**
 * Decode a production proxied URL back to its effective target URL:
 * Base32-decodes the last segment, strips Scramjet meta params, and
 * re-attaches unknown query params (GET-form fields; Scramjet treats
 * these as part of the target). Falls back to the legacy
 * encodeURIComponent segment form used by older fixtures. Returns null
 * when no http(s) target can be recovered; never throws.
 */
export function decodeProxiedCommerceUrl(urlString: string): string | null {
    try {
        if (typeof urlString !== "string" || !urlString) return null;
        const parsed = new URL(urlString);
        const segment = parsed.pathname.slice(parsed.pathname.lastIndexOf("/") + 1);
        if (!segment) return null;

        let decoded = base32DecodeStrict(segment);
        if (!decoded || !/^https?:\/\//i.test(decoded)) {
            try {
                const legacy = decodeURIComponent(segment);
                decoded = /^https?:\/\//i.test(legacy) ? legacy : null;
            } catch {
                decoded = null;
            }
        }
        if (!decoded) return null;

        const target = new URL(decoded);
        for (const [name, value] of parsed.searchParams) {
            if (!META_PARAM_SET.has(name)) target.searchParams.append(name, value);
        }
        return target.href;
    } catch {
        return null;
    }
}

/**
 * Rebuild a proxied URL for a redirect target using the production
 * Base32 codec (target's own query is encoded inside the segment,
 * exactly like Scramjet's rewriteUrl). Inverse of
 * decodeProxiedCommerceUrl for targets without Scramjet meta params.
 */
export function encodeProxiedCommerceUrl(framePrefixUrl: string, realTargetUrl: string): string {
    return framePrefixUrl + base32Encode(realTargetUrl);
}

export type CommerceRedirectDecision = "allow-307" | "fall-through";

/**
 * Method-safe redirect policy for SW-synthesized redirects on commerce
 * flows. A 307 preserves the method, so the browser must resend the
 * body: fine for real GET/HEAD, unsafe for POST/PUT/etc. whose bodies
 * are streams (fetch/XHR/form uploads) that cannot be replayed once
 * the first attempt is short-circuited. Checkout/login/cart POSTs must
 * fall through to plain Scramjet routing untouched.
 */
export function commerceRedirectDecision(method: unknown): CommerceRedirectDecision {
    const m = typeof method === "string" ? method.trim().toUpperCase() : "";
    return m === "GET" || m === "HEAD" ? "allow-307" : "fall-through";
}

const SECOND_LEVEL_TLDS = new Set(["co", "com", "org", "net", "ac", "gov"]);

/**
 * Classify Amazon/eBay hosts for diagnostics/logging only (no routing
 * or evasion decisions). Matches the registrable domain: the brand
 * label must be the second-level domain, optionally under a
 * second-level ccTLD label (amazon.co.uk). Subdomains of any depth
 * (www, smile, sso, payments, m) match; lookalikes (evilamazon.com,
 * amazon.evil.com) do not.
 */
export function commerceSiteOf(url: string): "amazon" | "ebay" | null {
    try {
        const host = new URL(url).hostname.toLowerCase().replace(/\.$/, "");
        const labels = host.split(".").filter(Boolean);
        if (labels.length < 2) return null;
        const brandIndex = labels.length - 2;
        const brand = labels[brandIndex];
        if (brand !== "amazon" && brand !== "ebay") {
            // brand.<sld>.<tld> with a three-label registrable suffix
            if (labels.length >= 3 && SECOND_LEVEL_TLDS.has(labels[labels.length - 2])) {
                const deep = labels[labels.length - 3];
                if (deep === "amazon" || deep === "ebay") return deep;
            }
            return null;
        }
        return brand;
    } catch {
        return null;
    }
}
