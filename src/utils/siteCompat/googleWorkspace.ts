// Pure compat policy helpers for Google sign-in / OAuth popups, Drive and
// Docs running through the Scramjet virtual-tab proxy. No DOM, network or
// storage access: every function is a deterministic decision over its
// inputs so the lead can wire the results into the workspace bridge
// (`hookOpenerBridge` in browserWorkspace.ts), the storage-access shim
// install (`installStorageAccessForTab`), or a future bare-transport
// redirect fix without changing behaviour here.
//
// Evidence base (live headers, 2026-12-12, bounded HEAD requests):
// - https://accounts.google.com/            -> 302 to /ServiceLogin, sets
//   `__Host-GAPS` (Path=/; Secure; HttpOnly), `x-frame-options: DENY`.
// - .../ServiceLogin                        -> 302 to /v3/signin/identifier,
//   sets `__Host-GAPS` again; identifier page itself is 200 with
//   `x-frame-options: DENY`, CSP `base-uri 'self'`, COOP report-only
//   same-origin, CORP same-site. All of XFO/CSP/COOP/CORP are stripped by
//   Scramjet's response-header denylist before the proxied document is
//   handed to the browser, so the interstitial *renders* in a virtual
//   tab even though Google forbids real embedding. Rendering is not the
//   same as being allowed: Google's own JS still applies secure-browser
//   / bot checks (see patch spec in the diagnosis report).
// - https://drive.google.com/ and /docs/    -> 302 to
//   accounts.google.com/ServiceLogin?service=wise|&osid=1&continue=<self>,
//   `set-cookie: NID=...; Domain=.google.com; Secure; HttpOnly;
//   SameSite=none`, `x-frame-options: SAMEORIGIN`, COOP same-origin.
// - .../o/oauth2/v2/auth (bad client probe) -> 302 with `__Host-GAPS`,
//   `x-frame-options: DENY`, COOP report-only same-origin.
// - https://accounts.google.com/gsi/client  -> 200 script, CORP
//   cross-origin (GIS may be loaded cross-origin by design).
//
// Cookie handling itself lives in Scramjet's jar (persisted in IndexedDB
// by the controller), not here: it enforces `__Host-`/`__Secure-`
// prefixes, defaults a missing SameSite to Lax, and picks the send mode
// (strict/lax/cross-site) per request from the fetch-site state. The
// storage-access grants in partitionedCookies.ts do NOT gate that jar;
// they only back the document shim and the extension cookies API.

import { registrableHost } from "../features/privacyReport";

function parseHttpUrl(value: unknown): URL | null {
    if (value instanceof URL) {
        return value.protocol === "http:" || value.protocol === "https:" ? value : null;
    }
    if (typeof value !== "string" || !value.trim()) return null;
    try {
        const url = new URL(value.trim());
        return url.protocol === "http:" || url.protocol === "https:" ? url : null;
    } catch {
        return null;
    }
}

function canonicalOrigin(value: unknown): string | null {
    const url = parseHttpUrl(value);
    return url ? url.origin : null;
}

// ---------------------------------------------------------------------------
// Google host classification
// ---------------------------------------------------------------------------

export type GoogleFlow = "sign-in" | "gsi" | "drive" | "docs" | "google-other" | "non-google";

const DRIVE_HOSTS = new Set(["drive.google.com"]);
const DOCS_HOSTS = new Set(["docs.google.com"]);
const ACCOUNTS_HOSTS = new Set(["accounts.google.com"]);

/**
 * Classify a real (unproxied) URL by the Google flow it belongs to.
 * Suffix matches are exact-host only for the named flows; any other
 * `*.google.com` host is "google-other".
 */
export function classifyGoogleFlow(rawUrl: unknown): GoogleFlow {
    const url = parseHttpUrl(rawUrl);
    if (!url) return "non-google";
    const host = url.hostname.toLowerCase();
    if (ACCOUNTS_HOSTS.has(host)) {
        if (url.pathname === "/gsi/client" || url.pathname.startsWith("/gsi/")) return "gsi";
        return "sign-in";
    }
    if (DRIVE_HOSTS.has(host)) return "drive";
    if (DOCS_HOSTS.has(host)) return "docs";
    if (host === "google.com" || host.endsWith(".google.com")) return "google-other";
    return "non-google";
}

export interface GoogleFlowRequirements {
    flow: GoogleFlow;
    host: string;
    /** Upstream sends X-Frame-Options DENY/SAMEORIGIN (stripped by Scramjet). */
    upstreamFrameDenied: boolean;
    /** Upstream sets __Host-/__Secure- prefixed cookies on this flow. */
    setsPrefixedCookies: boolean;
    /** Upstream sets SameSite=None cookies (needs cross-site send mode). */
    setsSameSiteNoneCookies: boolean;
    /** Upstream Cross-Origin-Opener-Policy value, when observed. */
    coopUpstream: string | null;
    /** Unauthenticated entry redirects to accounts.google.com/ServiceLogin. */
    redirectsToSignIn: boolean;
}

/**
 * Requirements observed from live response headers (see module header).
 * Returns null for non-Google hosts. This is a policy table for gating
 * UX/diagnostics, not a claim that satisfying it makes Google permit the
 * embedded sign-in (it does not; see diagnosis report).
 */
export function googleFlowRequirements(rawUrl: unknown): GoogleFlowRequirements | null {
    const url = parseHttpUrl(rawUrl);
    if (!url) return null;
    const flow = classifyGoogleFlow(url);
    if (flow === "non-google") return null;
    const host = url.hostname.toLowerCase();
    switch (flow) {
        case "sign-in":
            return {
                flow,
                host,
                upstreamFrameDenied: true,
                setsPrefixedCookies: true,
                setsSameSiteNoneCookies: false,
                coopUpstream: "unsafe-none (ServiceLogin redirect) / same-origin report-only (identifier page)",
                redirectsToSignIn: false,
            };
        case "gsi":
            return {
                flow,
                host,
                upstreamFrameDenied: true,
                setsPrefixedCookies: false,
                setsSameSiteNoneCookies: false,
                coopUpstream: "same-origin report-only",
                redirectsToSignIn: false,
            };
        case "drive":
            return {
                flow,
                host,
                upstreamFrameDenied: true,
                setsPrefixedCookies: false,
                setsSameSiteNoneCookies: true,
                coopUpstream: "same-origin",
                redirectsToSignIn: true,
            };
        case "docs":
            return {
                flow,
                host,
                upstreamFrameDenied: true,
                setsPrefixedCookies: false,
                setsSameSiteNoneCookies: true,
                coopUpstream: "same-origin",
                redirectsToSignIn: true,
            };
        default:
            return {
                flow,
                host,
                upstreamFrameDenied: host === "www.google.com",
                setsPrefixedCookies: true,
                setsSameSiteNoneCookies: true,
                coopUpstream: "same-origin-allow-popups (www.google.com)",
                redirectsToSignIn: false,
            };
    }
}

// ---------------------------------------------------------------------------
// Opener bridge policy
// ---------------------------------------------------------------------------
//
// The current bridge (browserWorkspace.ts hookOpenerBridge) installs a
// plain object as `window.opener` with only {postMessage, focus, blur,
// close, closed, location:{href}, document}. Measured against what OAuth
// popup / GIS caller and callee scripts actually touch:
//
// 1. postMessage(message, targetOrigin) ignores targetOrigin entirely and
//    posts the raw payload natively to the opener iframe with the OUTER
//    (proxy) origin. The opener document is Scramjet-rewritten, so its
//    MessageEvent proxy unwraps `$scramjet$data` and reports
//    `$scramjet$origin` when present, falling back to the opener page's
//    own real origin otherwise. A raw post therefore surfaces with
//    event.origin === opener's own origin (wrong: helpers assert
//    event.origin === "https://accounts.google.com") and delivers even
//    when the caller asked for a different targetOrigin. Scramjet's own
//    window.postMessage hook wraps payloads as
//    {$scramjet$messagetype:"window", $scramjet$origin:<real sender>,
//     $scramjet$data:<payload>} and forces native targetOrigin "*";
//    the bridge must produce the same envelope and pick the native
//    target from the *semantic* check below.
// 2. `closed` is defined as "opener tab no longer exists". Window.closed
//    semantics are the opposite object: it reports whether the *popup*
//    (the window the script holds) is closed. Poll loops in the opener
//    (`if (popup.closed)`) are unaffected only because that path uses
//    Scramjet's real window.open return value, never this bridge; any
//    script reading `window.opener.closed` gets inverted state.
// 3. `location` is a bare {href}. Scripts reading
//    `window.opener.location.origin` (the standard way to compute the
//    postMessage target) get undefined; assignments
//    (`opener.location = url`) silently fail on a plain object.
// 4. The bridge is installed from the iframe load path
//    (syncFrame -> attachFrameContextMenu), i.e. AFTER the popup
//    document's scripts have run. Scripts that captured
//    `window.opener` during initialisation keep the captured value
//    (null or Scramjet's) forever. No pure helper fixes timing; that
//    needs install-time injection (patch spec in the report).

export interface OpenerBridgePolicyInput {
    openerTabId?: string | null;
    selfTabId?: string | null;
    openerExists: boolean;
    popupRealUrl?: string | null;
    openerRealUrl?: string | null;
}

/** Install the bridge only for a workspace-opened tab with a live opener. */
export function shouldInstallOpenerBridge(input: OpenerBridgePolicyInput): boolean {
    if (!input.openerTabId || !input.selfTabId) return false;
    if (input.openerTabId === input.selfTabId) return false;
    if (!input.openerExists) return false;
    if (!canonicalOrigin(input.openerRealUrl)) return false;
    // A popup URL, when known, must be http(s); an unknown popup URL
    // (about:blank intermediate) must not block installation.
    if (input.popupRealUrl && !canonicalOrigin(input.popupRealUrl)) return false;
    return true;
}

/**
 * Extract the requested targetOrigin from either postMessage form:
 * postMessage(msg, targetOrigin[, transfer]) or
 * postMessage(msg, {targetOrigin}). Returns undefined when unspecified.
 */
export function extractBridgeTargetOrigin(args: unknown[]): string | undefined {
    const second = args[1];
    if (typeof second === "string" && second) return second;
    if (second && typeof second === "object") {
        const target = (second as { targetOrigin?: unknown }).targetOrigin;
        if (typeof target === "string" && target) return target;
    }
    return undefined;
}

export interface BridgePostMessageEnvelope {
    $scramjet$messagetype: "window";
    $scramjet$origin: string;
    $scramjet$data: unknown;
}

export interface BridgePostMessageDecision {
    deliver: boolean;
    /** Native targetOrigin to pass to the real Window.postMessage. */
    nativeTargetOrigin: string | null;
    /** Scramjet-shaped envelope to deliver, or null when refusing. */
    envelope: BridgePostMessageEnvelope | null;
    refuseReason: "invalid-sender-origin" | "invalid-opener-origin" | "target-origin-mismatch" | null;
}

export interface BridgePostMessageInput {
    data: unknown;
    requestedTargetOrigin?: string | null;
    senderRealOrigin?: string | null;
    openerRealOrigin?: string | null;
    /** Outer (proxy) origin the opener iframe is actually same-origin with. */
    proxyOrigin?: string | null;
}

/**
 * Decide delivery for `window.opener.postMessage` through the bridge.
 * Semantic origin rules (per Window.postMessage) are evaluated against
 * the opener's REAL origin; only a semantic match is delivered, and it
 * is delivered natively to the proxy origin wrapped in Scramjet's
 * envelope so the opener's MessageEvent proxy reports the popup's real
 * origin (e.g. https://accounts.google.com).
 */
export function buildBridgePostMessage(input: BridgePostMessageInput): BridgePostMessageDecision {
    const sender = canonicalOrigin(input.senderRealOrigin);
    if (!sender) {
        return { deliver: false, nativeTargetOrigin: null, envelope: null, refuseReason: "invalid-sender-origin" };
    }
    const opener = canonicalOrigin(input.openerRealOrigin);
    if (!opener) {
        return { deliver: false, nativeTargetOrigin: null, envelope: null, refuseReason: "invalid-opener-origin" };
    }
    const proxy = canonicalOrigin(input.proxyOrigin) ?? "*";
    const requested = (input.requestedTargetOrigin ?? "").trim();
    const semanticOk =
        requested === "" ||
        requested === "*" ||
        requested === opener ||
        requested === proxy ||
        (requested === "/" && sender === opener);
    if (!semanticOk) {
        return { deliver: false, nativeTargetOrigin: null, envelope: null, refuseReason: "target-origin-mismatch" };
    }
    return {
        deliver: true,
        nativeTargetOrigin: proxy,
        envelope: {
            $scramjet$messagetype: "window",
            $scramjet$origin: sender,
            $scramjet$data: input.data,
        },
        refuseReason: null,
    };
}

/**
 * Correct `closed` semantics for anything holding the bridge as a
 * window reference: closed tracks the POPUP window, never the opener.
 * (The current workspace bridge returns `openerTab() === undefined`.)
 */
export function openerBridgeClosedState(input: { popupClosed: boolean }): boolean {
    return Boolean(input?.popupClosed);
}

export interface OpenerLocationParts {
    href: string;
    origin: string;
    protocol: string;
    host: string;
    hostname: string;
    port: string;
    pathname: string;
    search: string;
    hash: string;
}

/** Full Location-shaped parts for the opener's real URL, or null. */
export function openerLocationParts(rawHref: unknown): OpenerLocationParts | null {
    const url = parseHttpUrl(rawHref);
    if (!url) return null;
    return {
        href: url.href,
        origin: url.origin,
        protocol: url.protocol,
        host: url.host,
        hostname: url.hostname,
        port: url.port,
        pathname: url.pathname,
        search: url.search,
        hash: url.hash,
    };
}

export type OpenerLocationAssignment =
    | { action: "navigate-opener"; url: string }
    | { action: "none"; reason: "invalid-current-url" | "non-http-url" };

/**
 * Pure decision for `window.opener.location = assigned` (and assign()):
 * resolve against the opener's current real URL; only http(s)
 * destinations may navigate the opener tab.
 */
export function resolveOpenerLocationAssignment(
    currentHref: unknown,
    assigned: unknown,
): OpenerLocationAssignment {
    const current = parseHttpUrl(currentHref);
    if (!current) return { action: "none", reason: "invalid-current-url" };
    if (typeof assigned !== "string" || !assigned) return { action: "none", reason: "non-http-url" };
    try {
        const next = new URL(assigned, current);
        if (next.protocol !== "http:" && next.protocol !== "https:") {
            return { action: "none", reason: "non-http-url" };
        }
        return { action: "navigate-opener", url: next.href };
    } catch {
        return { action: "none", reason: "non-http-url" };
    }
}

// ---------------------------------------------------------------------------
// Storage Access policy
// ---------------------------------------------------------------------------
//
// The current shim install keys grants by (origin of tab.url, registrable
// site of tab.url) on the TOP frame document only, from the load path.
// Two consequences for Google flows:
// - For a top-level Drive/Docs tab the grant pair is (drive/docs origin,
//   google.com) — but a top-level document is first-party to itself and
//   never needs storage access; Google sign-in subframes (GIS, One Tap,
//   account chooser iframes embedded in a third-party proxied page) are
//   the documents that call document.requestStorageAccess(), and those
//   are SUBframe documents the workspace never hooks. Their shim keys
//   would need (accounts.google.com, registrable site of the TOP
//   proxied page), which this policy computes from the frame and top
//   real URLs separately instead of collapsing both to tab.url.
// - Grants do not gate Scramjet's cookie jar at all (the jar computes
//   its own SameSite send mode per request), so a grant can neither
//   enable nor break the __Host-GAPS / SID / NID flows above. The shim
//   only affects page feature-detection and our extension cookies API.

export interface StorageAccessPolicyInput {
    frameRealUrl?: string | null;
    topLevelRealUrl?: string | null;
    isTopFrame: boolean;
}

export interface StorageAccessPolicy {
    installShim: boolean;
    /** Origin to key the grant by: the FRAME document's real origin. */
    grantOrigin: string | null;
    /** Registrable site of the top-level real URL. */
    topSite: string | null;
    reason: "cross-site-frame" | "top-frame" | "same-origin-frame" | "invalid-frame-url" | "invalid-top-url";
}

export function storageAccessPolicy(input: StorageAccessPolicyInput): StorageAccessPolicy {
    const frame = parseHttpUrl(input.frameRealUrl);
    if (!frame) {
        return { installShim: false, grantOrigin: null, topSite: null, reason: "invalid-frame-url" };
    }
    const topUrl = input.isTopFrame ? frame : parseHttpUrl(input.topLevelRealUrl);
    if (!topUrl) {
        return { installShim: false, grantOrigin: frame.origin, topSite: null, reason: "invalid-top-url" };
    }
    const topSite = registrableHost(topUrl.hostname.toLowerCase()) || null;
    if (!topSite) {
        return { installShim: false, grantOrigin: frame.origin, topSite: null, reason: "invalid-top-url" };
    }
    if (input.isTopFrame) {
        // Harmless but semantically inert: a top-level document is
        // first-party. Kept installable to preserve current behaviour
        // for scripts that feature-detect the API.
        return { installShim: true, grantOrigin: frame.origin, topSite, reason: "top-frame" };
    }
    if (frame.origin === topUrl.origin) {
        return { installShim: false, grantOrigin: frame.origin, topSite, reason: "same-origin-frame" };
    }
    return { installShim: true, grantOrigin: frame.origin, topSite, reason: "cross-site-frame" };
}

// ---------------------------------------------------------------------------
// Redirect method rewriting (fetch spec)
// ---------------------------------------------------------------------------
//
// Scramjet's bare fetch loop follows redirects by re-issuing the request
// with the ORIGINAL method and body for every status (301/302/303/307/
// 308 alike). Per the fetch spec, 303 always becomes GET (except HEAD),
// 301/302 rewrite POST to GET, and 307/308 preserve method and body.
// Replaying a consumed ReadableStream body on a second hop additionally
// yields an empty/truncated body. This helper is the decision the loop
// (or a future transport-level wrapper) must apply per hop; it is pure
// so it can be unit-tested without forking the bare layer.
//
// Google relevance: the consent/OAuth form POST ends in a 302 to the
// client's redirect_uri; preserving POST+body sends the form body to
// an endpoint expecting a bare GET, which strict clients reject.

export function isRedirectStatus(status: unknown): boolean {
    return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export interface RedirectRewrite {
    method: string;
    dropBody: boolean;
}

export function redirectRewrite(status: unknown, method: unknown): RedirectRewrite {
    const upper = typeof method === "string" && method ? method.toUpperCase() : "GET";
    if (status === 303) {
        return upper === "HEAD" ? { method: "HEAD", dropBody: false } : { method: "GET", dropBody: true };
    }
    if ((status === 301 || status === 302) && upper === "POST") {
        return { method: "GET", dropBody: true };
    }
    return { method: upper, dropBody: false };
}
