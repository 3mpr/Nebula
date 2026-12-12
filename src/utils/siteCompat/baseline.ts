// Pure response-header classification for proxied-site compatibility checks.
//
// Mirrors two verified behaviors of the pinned stack (no DOM, no I/O):
//  1. Scramjet 2.1.0's response processor
//     (node_modules/@mercuryworkshop/scramjet/dist/scramjet.js, module 49)
//     deletes a fixed set of response headers — including X-Frame-Options
//     and Content-Security-Policy — before the proxied response reaches the
//     embedding iframe. It also deletes Permissions-Policy and Set-Cookie,
//     rewrites Location/Content-Location/Referer/Link, and (only when the
//     host window is cross-origin isolated) stamps COOP/COEP back on.
//  2. Superfission's SW interceptor (public/sw.js, sfInterceptedRoute)
//     applies DNR/webRequest request-header edits only to GET/HEAD
//     requests; body-carrying requests keep their original headers.
//
// classifyFramePolicy answers the native-embedding question only: would
// these headers block a foreign-origin embedder if served unproxied?
// The proxy origin is never same-origin with the target site, so by
// default SAMEORIGIN / 'self' count as blockers. Report-only CSP never
// blocks. Explicit source matching against a concrete embedder origin
// is intentionally out of scope.

export type HeaderPairs = Iterable<readonly [string, string]>;

/** Headers deleted by Scramjet's response processor (pinned 2.1.0 build). */
export const STRIPPED_RESPONSE_HEADERS: readonly string[] = [
    "cross-origin-embedder-policy",
    "cross-origin-opener-policy",
    "cross-origin-resource-policy",
    "content-security-policy",
    "content-security-policy-report-only",
    "expect-ct",
    "feature-policy",
    "origin-isolation",
    "strict-transport-security",
    "upgrade-insecure-requests",
    "x-content-type-options",
    "x-download-options",
    "x-frame-options",
    "x-permitted-cross-domain-policies",
    "x-powered-by",
    "x-xss-protection",
    "clear-site-data",
    // Deleted separately in the same processor function:
    "permissions-policy",
    "set-cookie"
];

const STRIPPED_SET = new Set(STRIPPED_RESPONSE_HEADERS);

export type XfoDirective =
    | { kind: "deny" }
    | { kind: "sameorigin" }
    | { kind: "allow-from"; uri: string }
    | { kind: "unknown"; raw: string };

export function parseXFrameOptions(raw: string | null | undefined): XfoDirective | null {
    if (raw == null) return null;
    const value = raw.trim();
    if (!value) return null;
    const upper = value.toUpperCase();
    if (upper === "DENY") return { kind: "deny" };
    if (upper === "SAMEORIGIN") return { kind: "sameorigin" };
    const allowFrom = /^ALLOW-FROM\s+(.+)$/i.exec(value);
    if (allowFrom) return { kind: "allow-from", uri: allowFrom[1].trim() };
    return { kind: "unknown", raw: value };
}

/** Value of one CSP directive (first occurrence), or null when absent. */
export function cspDirectiveValue(csp: string | null | undefined, name: string): string | null {
    if (!csp) return null;
    const wanted = name.toLowerCase();
    for (const part of csp.split(";")) {
        const directive = part.trim();
        if (!directive) continue;
        const space = directive.search(/\s/);
        const directiveName = (space === -1 ? directive : directive.slice(0, space)).toLowerCase();
        if (directiveName === wanted) {
            return space === -1 ? "" : directive.slice(space + 1).trim();
        }
    }
    return null;
}

export function parseFrameAncestors(csp: string | null | undefined): string | null {
    return cspDirectiveValue(csp, "frame-ancestors");
}

export type FrameBlocker = "x-frame-options" | "csp-frame-ancestors";

export interface FramePolicyVerdict {
    xfo: XfoDirective | null;
    /** Enforcing-CSP frame-ancestors values (one per CSP header). */
    frameAncestors: string[];
    /** Report-only values; recorded for diagnostics, never blocking. */
    reportOnlyFrameAncestors: string[];
    /** Headers that would block a native (unproxied) embed. */
    nativeBlockers: FrameBlocker[];
    /**
     * True when Scramjet's processor removes both blocking header kinds, so
     * the proxied iframe receives neither. Always true for this stack;
     * kept explicit so callers do not re-derive it.
     */
    strippedByProxy: boolean;
}

function headerValues(headers: HeaderPairs, name: string): string[] {
    const wanted = name.toLowerCase();
    const values: string[] = [];
    for (const [headerName, value] of headers) {
        if (String(headerName).toLowerCase() === wanted) values.push(String(value));
    }
    return values;
}

function isWildcardOnly(value: string): boolean {
    return value.trim() === "*";
}

export function classifyFramePolicy(
    headers: HeaderPairs,
    options: { embedderSameOrigin?: boolean } = {}
): FramePolicyVerdict {
    const embedderSameOrigin = options.embedderSameOrigin ?? false;
    const xfoValues = headerValues(headers, "x-frame-options");
    const xfo = parseXFrameOptions(xfoValues[0]);

    const frameAncestors: string[] = [];
    for (const csp of headerValues(headers, "content-security-policy")) {
        const value = parseFrameAncestors(csp);
        if (value !== null) frameAncestors.push(value);
    }
    const reportOnlyFrameAncestors: string[] = [];
    for (const csp of headerValues(headers, "content-security-policy-report-only")) {
        const value = parseFrameAncestors(csp);
        if (value !== null) reportOnlyFrameAncestors.push(value);
    }

    const nativeBlockers: FrameBlocker[] = [];
    // ALLOW-FROM is ignored by modern browsers (treated as absent);
    // unknown values likewise fail open in practice.
    if (xfo && (xfo.kind === "deny" || (xfo.kind === "sameorigin" && !embedderSameOrigin))) {
        nativeBlockers.push("x-frame-options");
    }
    const cspBlocks = frameAncestors.some((value) => {
        if (isWildcardOnly(value)) return false;
        if (embedderSameOrigin && /(^|\s)'self'(?=\s|$)/i.test(value)) {
            // 'self' plus other sources: only a blocker if nothing but
            // foreign sources could still match; approximated as blocked
            // unless the list is exactly 'self'.
            return value.trim().toLowerCase() !== "'self'";
        }
        return true;
    });
    if (cspBlocks) nativeBlockers.push("csp-frame-ancestors");

    return {
        xfo,
        frameAncestors,
        reportOnlyFrameAncestors,
        nativeBlockers,
        strippedByProxy: true
    };
}

/**
 * Mirrors the processor's deletion step only. Location/Referer rewriting
 * and the conditional COOP/COEP stamping are not reproduced here.
 */
export function applyProxyResponseStripping(headers: HeaderPairs): Array<[string, string]> {
    const kept: Array<[string, string]> = [];
    for (const [name, value] of headers) {
        if (!STRIPPED_SET.has(String(name).toLowerCase())) {
            kept.push([String(name), String(value)]);
        }
    }
    return kept;
}

/** public/sw.js sfInterceptedRoute: header edits apply to GET/HEAD only. */
export function headerOpsApplyToMethod(method: string): boolean {
    const normalized = String(method).toUpperCase();
    return normalized === "GET" || normalized === "HEAD";
}

export function isBodyCarryingMethod(method: string): boolean {
    const normalized = String(method).toUpperCase();
    return !headerOpsApplyToMethod(normalized);
}
