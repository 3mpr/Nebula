// Cloudflare challenge-path route-timeout policy (pure helpers).
//
// The service worker in public/sw.js races every proxied request against
// a single 25s ROUTE_TIMEOUT_MS. That budget is per routed fetch, not
// per page load, so a whole challenge flow does not accumulate against
// it. A single challenge fetch can still legitimately exceed 25s: the
// /cdn-cgi/challenge-platform/ orchestrate script is fetched through
// the Wisp relay, and a TLS/connect failure inside a transport is
// retried once on the other transport (see transportFallback.ts) before
// the response arrives. Extending only challenge-platform paths (and
// the Turnstile host) keeps that slow path from being cut off while
// leaving the normal 25s budget untouched everywhere else.
//
// This module only decides a timeout. It does not detect clearance
// cookies, alter headers, retry mitigated responses, or otherwise try
// to pass a challenge. Callers in the service worker must pass the
// DECODED target URL (in sw.js, SF_DNR.decodeProxiedUrl(request.url),
// the pattern already used for DNR evaluation): the raw request URL
// seen by the worker is the proxied prefix URL, whose pathname never
// contains /cdn-cgi/challenge-platform/.

export const DEFAULT_ROUTE_TIMEOUT_MS = 25000;
export const CLOUDFLARE_CHALLENGE_ROUTE_TIMEOUT_MS = 60000;

const TURNSTILE_HOST = "challenges.cloudflare.com";
const CHALLENGE_PLATFORM_PREFIX = "/cdn-cgi/challenge-platform";

function asUrl(value: unknown): URL | null {
	try {
		if (value instanceof URL) return value;
		if (typeof value !== "string") return null;
		return new URL(value);
	} catch {
		return null;
	}
}

/** True for the Turnstile host itself (api.js and the widget iframe). */
export function isTurnstileUrl(value: unknown): boolean {
	const url = asUrl(value);
	return url !== null && url.hostname === TURNSTILE_HOST;
}

/**
 * True for Cloudflare challenge-platform requests on any host
 * (/cdn-cgi/challenge-platform/... orchestrate scripts, proof POSTs)
 * and for any request to the Turnstile host. Lookalike hosts and
 * lookalike paths fail closed.
 */
export function isCloudflareChallengeUrl(value: unknown): boolean {
	const url = asUrl(value);
	if (!url) return false;
	if (url.hostname === TURNSTILE_HOST) return true;
	const pathname = url.pathname;
	return pathname === CHALLENGE_PLATFORM_PREFIX || pathname.startsWith(`${CHALLENGE_PLATFORM_PREFIX}/`);
}

/**
 * Route timeout for a (decoded) target URL: the challenge budget only
 * on challenge-platform paths / the Turnstile host, otherwise the
 * caller's base budget. Never lowers a larger base budget, and a
 * non-positive or non-finite base falls back to the default.
 */
export function cloudflareRouteTimeoutMs(value: unknown, baseTimeoutMs: unknown = DEFAULT_ROUTE_TIMEOUT_MS): number {
	const base =
		typeof baseTimeoutMs === "number" && Number.isFinite(baseTimeoutMs) && baseTimeoutMs > 0
			? Math.floor(baseTimeoutMs)
			: DEFAULT_ROUTE_TIMEOUT_MS;
	if (!isCloudflareChallengeUrl(value)) return base;
	return Math.max(base, CLOUDFLARE_CHALLENGE_ROUTE_TIMEOUT_MS);
}
