/**
 * GitHub-specific compatibility rules for proxied browsing.
 *
 * Pure helpers only: no DOM, no network, no storage, no imports from
 * shared Nebula modules. Wiring these rules into the service worker /
 * transport / workspace is a separate patch (see the diagnosis report
 * that accompanies this module); nothing here is auto-applied.
 *
 * Why GitHub needs rules at all (verified against live responses and
 * the pinned Scramjet 2.1.0 bundle in node_modules):
 *
 * - Every github.com HTML response carries
 *   `Strict-Transport-Security`, `X-Frame-Options: deny` and a CSP with
 *   `frame-ancestors 'none'`, `default-src 'none'` and
 *   `script-src github.githubassets.com 'sha256-…'`. Scramjet's
 *   response-header rewrite already deletes CSP / X-Frame-Options /
 *   Permissions-Policy / COOP / COEP / CORP for proxied responses
 *   (SEC_HEADERS in packages/core/src/fetch/headers.ts of
 *   @mercuryworkshop/scramjet@2.1.0) and deletes CSP `<meta>` elements
 *   in the HTML rewriter. The strip list below mirrors that set for
 *   GitHub hosts so a defense-in-depth pass in public/sw.js
 *   (`sfInterceptedRoute`, after `routePlain`) stays correct even if a
 *   DNR/webRequest response-header op or a future Scramjet change
 *   reintroduces one of these headers on the proxy origin.
 * - Archive/release downloads are navigations ending in
 *   `Content-Disposition: attachment` on codeload.github.com (or a
 *   signed objects.githubusercontent.com redirect). They must not be
 *   cut off by the SW route timeout in routePlain.
 * - Realtime traffic is `wss://alive.github.com` plus Codespaces
 *   tunnels `wss://*.rel.tunnels.api.visualstudio.com` (both listed in
 *   GitHub's CSP connect-src). These go through transport connect(),
 *   where the fallback wrapper only retries via an already-instantiated
 *   fallback transport.
 * - Copy buttons use the Clipboard API (`clipboard-write`), which the
 *   iframe `allow` attribute governs. `clipboard-write` is not even in
 *   src/utils/features/sitePermissions.ts PERMISSIONS (only
 *   `clipboard-read` is), and that module is record-only UI state.
 */

/** Hosts whose responses this compat module applies to. */
export const GITHUB_HOSTS: readonly string[] = [
	"github.com",
	"gist.github.com",
	"raw.githubusercontent.com",
	"codeload.github.com",
	"uploads.github.com",
	"api.github.com",
	"github.githubassets.com",
	"objects.githubusercontent.com",
	"objects-origin.githubusercontent.com",
	"alive.github.com",
];

const GITHUB_HOST_SET = new Set(GITHUB_HOSTS);

/**
 * Response headers stripped for GitHub hosts on the proxy origin.
 * Mirrors Scramjet's SEC_HEADERS set (the subset that can break
 * framing/subresources when a github.com origin's policy is applied
 * to a document actually served from the proxy origin).
 */
export const GITHUB_STRIP_RESPONSE_HEADERS: readonly string[] = [
	"content-security-policy",
	"content-security-policy-report-only",
	"x-frame-options",
	"permissions-policy",
	"feature-policy",
	"cross-origin-embedder-policy",
	"cross-origin-opener-policy",
	"cross-origin-resource-policy",
	"clear-site-data",
	"strict-transport-security",
	"x-content-type-options",
];

const STRIP_SET = new Set(GITHUB_STRIP_RESPONSE_HEADERS);

/** Parse a bare host or a full URL string into a lower-cased hostname. */
function hostnameOf(urlOrHost: unknown): string | null {
	if (typeof urlOrHost !== "string") return null;
	const trimmed = urlOrHost.trim();
	if (!trimmed) return null;
	try {
		return new URL(trimmed).hostname.toLowerCase() || null;
	} catch {
		// Bare host[:port] form.
		const host = trimmed.split(/[/?#]/, 1)[0]?.split("@").pop() ?? "";
		const bare = host.split(":", 1)[0]?.toLowerCase() ?? "";
		return /^[a-z0-9.-]+$/.test(bare) ? bare : null;
	}
}

/** True when the value is a GitHub host or a URL on a GitHub host. */
export function isGitHubHost(urlOrHost: unknown): boolean {
	const host = hostnameOf(urlOrHost);
	return host !== null && GITHUB_HOST_SET.has(host);
}

/**
 * Remove GitHub framing/policy headers from raw proxied response
 * header pairs (case-insensitive names). Order and duplicates of all
 * other headers are preserved. Input pairs are [name, value] tuples;
 * non-array / malformed entries pass through untouched. Pure.
 */
export function stripGitHubResponseHeaders(
	urlOrHost: unknown,
	pairs: readonly (readonly [string, string])[],
): (readonly [string, string])[] {
	if (!Array.isArray(pairs) || !isGitHubHost(urlOrHost)) {
		return Array.isArray(pairs) ? [...pairs] : [];
	}
	return pairs.filter(
		(pair) =>
			!Array.isArray(pair) ||
			typeof pair[0] !== "string" ||
			!STRIP_SET.has(pair[0].toLowerCase()),
	);
}

/**
 * Header-pair form of {@link stripGitHubResponseHeaders} for a
 * `Headers`-like entries list. Returns a fresh array.
 */
export function stripGitHubResponseHeaderEntries(
	urlOrHost: unknown,
	entries: Iterable<readonly [string, string]>,
): [string, string][] {
	const pairs: [string, string][] = [];
	for (const [name, value] of entries ?? []) {
		pairs.push([String(name), String(value)]);
	}
	return stripGitHubResponseHeaders(urlOrHost, pairs) as [string, string][];
}

const DOWNLOAD_PATH_PATTERNS: readonly RegExp[] = [
	/\/zipball(?:\/|$)/,
	/\/tarball(?:\/|$)/,
	/\/archive\//,
	/\/releases\/download\//,
];

/**
 * True for GitHub navigations that end in an attachment download:
 * repo archive zip/tarball (github.com → codeload.github.com), release
 * assets, and the `/raw/` redirector. Used to exempt download
 * navigations from the short SW route timeout — patch spec applies
 * this in routePlain (public/sw.js), this module only classifies.
 */
export function isGitHubDownloadUrl(url: unknown): boolean {
	if (typeof url !== "string") return false;
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		return false;
	}
	if (parsed.hostname.toLowerCase() === "codeload.github.com") return true;
	if (!isGitHubHost(parsed.href)) return false;
	return DOWNLOAD_PATH_PATTERNS.some((pattern) => pattern.test(parsed.pathname));
}

/**
 * True for GitHub realtime WebSocket endpoints: the notifications /
 * live-region socket at alive.github.com (wss://alive.github.com in
 * CSP connect-src) and Codespaces/Pages tunnel sockets
 * (wss://*.rel.tunnels.api.visualstudio.com). Used to flag connect()
 * calls that deserve the lazy fallback-transport retry.
 */
export function isGitHubRealtimeWebSocketUrl(url: unknown): boolean {
	if (typeof url !== "string") return false;
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		return false;
	}
	if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") return false;
	const host = parsed.hostname.toLowerCase();
	return (
		host === "alive.github.com" ||
		host === "alive-staging.github.com" ||
		host.endsWith(".rel.tunnels.api.visualstudio.com")
	);
}

/**
 * True for the GitHub OAuth authorize endpoint. Popup-based OAuth
 * (`window.opener.postMessage` back to the app) cannot be repaired by
 * header rules: the receiver's real origin is the proxy origin, so a
 * targetOrigin of the app origin never matches. Same-frame redirect
 * OAuth (authorize → login → redirect_uri) is unaffected.
 */
export function isGitHubOAuthAuthorizeUrl(url: unknown): boolean {
	if (typeof url !== "string") return false;
	let parsed: URL;
	try {
		parsed = new URL(url.trim());
	} catch {
		return false;
	}
	return (
		parsed.hostname.toLowerCase() === "github.com" &&
		parsed.pathname === "/login/oauth/authorize"
	);
}

export type GitHubFeatureState = "allow" | "ask" | "block";

/** Features the computed iframe `allow` value covers, in output order. */
export const GITHUB_IFRAME_FEATURES = [
	"clipboard-write",
	"clipboard-read",
	"camera",
	"microphone",
	"fullscreen",
] as const;

export type GitHubIframeFeature = (typeof GITHUB_IFRAME_FEATURES)[number];

/**
 * Compute the iframe `allow` attribute for a proxied GitHub frame from
 * per-feature states. The proxied document is same-origin with the
 * workspace host page, so `'self'` is the correct grant scope:
 * `"allow"`/`"ask"` → `'self'` (browser prompt behaviour is unchanged
 * for camera/microphone/clipboard-read), `"block"` → `'none'`.
 * Unknown features and non-object input are ignored; missing states
 * default to `'self'` for clipboard-write/clipboard-read/fullscreen
 * (GitHub copy buttons and code-view video need them without a prompt
 * in the common case) and are omitted otherwise. Pure.
 */
export function githubIframeAllow(
	states?: Partial<Record<string, GitHubFeatureState>> | null,
): string {
	const parts: string[] = [];
	for (const feature of GITHUB_IFRAME_FEATURES) {
		const state = states?.[feature];
		if (state === "block") {
			parts.push(`${feature} 'none'`);
		} else if (state === "allow" || state === "ask") {
			parts.push(`${feature} 'self'`);
		} else if (
			feature === "clipboard-write" ||
			feature === "clipboard-read" ||
			feature === "fullscreen"
		) {
			parts.push(`${feature} 'self'`);
		}
	}
	return parts.join("; ");
}
