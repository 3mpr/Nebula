// YouTube / googlevideo proxied-playback compat policy (pure helpers).
//
// What live responses actually require (verified with curl, desktop
// Chrome UA):
//  - www.youtube.com documents send NO COEP and NO CORP, COOP
//    same-origin-allow-popups, X-Frame-Options SAMEORIGIN, strict CSP
//    (incl. require-trusted-types-for 'script'), and Partitioned
//    __Secure-* cookies. The player therefore only becomes
//    crossOriginIsolated if WE serve the proxied document with
//    COOP + COEP: Scramjet adds those (require-corp) only when the
//    HOST page is itself isolated (Fastify helmet, server/server.ts),
//    which breaks on static hosting with no response headers.
//  - youtube.com/embed/* documents send CORP cross-origin and COEP
//    report-only: the embed player is designed to run non-isolated
//    inside arbitrary cross-origin pages, so a permissive COEP mode
//    (credentialless, which still sets crossOriginIsolated and thus
//    enables SharedArrayBuffer) matches its envelope better than
//    require-corp, which blocks every unrewritten no-CORS cross-origin
//    subresource the player happens to load directly.
//  - Playback is MSE (media segments fetched with Range headers from
//    *.googlevideo.com /videoplayback), so the service worker's flat
//    25s route race (public/sw.js routePlain) must not cut off a slow
//    first byte on a media/range request: later segments are retried
//    by the player, but a synthetic 504 text/plain body poisons the
//    SourceBuffer append.
//
// This module does NOT touch PO-token / BotGuard ("pot", bgChallenge):
// token generation runs obfuscated VM code in the player and depends
// on the Wisp egress reputation. Nothing here tries to bypass bot
// checks; playback that Google refuses at the token/IP level stays
// refused.
//
// Intended wiring (lead applies in shared files):
//  - public/sw.js sfInterceptedRoute, after `response = await
//    routePlain(routeEvent)`: if isYouTubeFamilyUrl(decoded), replace
//    response headers with youtubeDocumentResponseHeaders(...).
//  - public/sw.js routePlain: skip the timeout race when
//    youtubeRouteTimeoutMs(...) === null (media/range requests).
//  - browserWorkspace.ts proxied-iframe creation: set
//    iframe.allow = YOUTUBE_IFRAME_ALLOW.

export const DEFAULT_ROUTE_TIMEOUT_MS = 25000;

/** Permissions-Policy allowlist for a proxied iframe element. */
export const YOUTUBE_IFRAME_ALLOW =
	"accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share; fullscreen";

const YOUTUBE_HOSTS = new Set(["youtube.com", "youtube-nocookie.com", "youtu.be"]);

function asUrl(value: unknown): URL | null {
	try {
		if (value instanceof URL) return value;
		if (typeof value !== "string") return null;
		return new URL(value);
	} catch {
		return null;
	}
}

function hostOf(value: unknown): string {
	const url = asUrl(value);
	return url ? url.hostname.toLowerCase() : "";
}

/** www.youtube.com, m.youtube.com, www.youtube-nocookie.com, youtu.be… */
export function isYouTubeHost(value: unknown): boolean {
	const host = hostOf(value);
	if (!host) return false;
	if (YOUTUBE_HOSTS.has(host)) return true;
	return [...YOUTUBE_HOSTS].some((root) => host.endsWith(`.${root}`));
}

/** rr1---sn-….googlevideo.com and the apex host. */
export function isGoogleVideoHost(value: unknown): boolean {
	const host = hostOf(value);
	return host === "googlevideo.com" || host.endsWith(".googlevideo.com");
}

export function isYouTubeFamilyUrl(value: unknown): boolean {
	return isYouTubeHost(value) || isGoogleVideoHost(value);
}

type HeaderSource =
	| { get?: (name: string) => string | null; has?: (name: string) => boolean }
	| Iterable<readonly [string, string]>
	| Record<string, string>
	| null
	| undefined;

function headerHas(source: HeaderSource, name: string): boolean {
	try {
		if (!source) return false;
		const anySource = source as { has?: unknown; get?: unknown };
		if (typeof anySource.has === "function") {
			return Boolean((anySource.has as (n: string) => boolean).call(source, name));
		}
		if (typeof anySource.get === "function") {
			return (anySource.get as (n: string) => string | null).call(source, name) !== null;
		}
		if (Symbol.iterator in Object(source)) {
			const wanted = name.toLowerCase();
			for (const pair of source as Iterable<readonly [string, string]>) {
				if (String(pair[0]).toLowerCase() === wanted) return true;
			}
			return false;
		}
		return Object.keys(source as Record<string, string>).some(
			(key) => key.toLowerCase() === name.toLowerCase(),
		);
	} catch {
		return false;
	}
}

export interface MediaRequestLike {
	url?: unknown;
	destination?: unknown;
	headers?: HeaderSource;
}

/**
 * True when a proxied request is a media fetch the 25s route race must
 * not cut off: a googlevideo segment (any path), a YouTube-family
 * request carrying Range or a video/audio destination, or — because a
 * Range request / media element load is a media fetch regardless of
 * host — any request with a Range header or video/audio destination.
 * Fails closed: unknown hosts without media signals are not media.
 */
export function isYouTubeMediaRequest(input: unknown): boolean {
	if (typeof input === "string" || input instanceof URL) {
		return isGoogleVideoHost(input);
	}
	if (!input || typeof input !== "object") return false;
	const { url, destination, headers } = input as MediaRequestLike;
	if (isGoogleVideoHost(url)) return true;
	const dest = typeof destination === "string" ? destination.toLowerCase() : "";
	const isMediaDest = dest === "video" || dest === "audio";
	if (headerHas(headers, "range")) return true;
	if (isMediaDest) return true;
	return false;
}

/**
 * Route timeout for a proxied request: null means "do not race this
 * request" (media/range — the transport/provider will settle it, and
 * aborts propagate through Scramjet). Every other request keeps the
 * caller's sanitized base budget (the 25s default, never lowered).
 */
export function youtubeRouteTimeoutMs(
	input: unknown,
	baseTimeoutMs: unknown = DEFAULT_ROUTE_TIMEOUT_MS,
): number | null {
	if (isYouTubeMediaRequest(input)) return null;
	return typeof baseTimeoutMs === "number" &&
		Number.isFinite(baseTimeoutMs) &&
		baseTimeoutMs > 0
		? Math.floor(baseTimeoutMs)
		: DEFAULT_ROUTE_TIMEOUT_MS;
}

const STRIPPED_DOCUMENT_HEADERS = [
	"x-frame-options",
	"content-security-policy",
	"content-security-policy-report-only",
	"permissions-policy",
];

/**
 * Isolation/framing headers for a proxied YouTube-family document:
 * COOP same-origin + COEP credentialless (crossOriginIsolated stays
 * true, so SharedArrayBuffer/MSE workers keep working, while
 * unrewritten no-CORS cross-origin subresources are not hard-blocked
 * the way require-corp blocks them), with upstream framing/CSP/
 * permissions headers removed so the document can be embedded and
 * Scramjet's injected scripts are not subject to YouTube's
 * TrustedTypes CSP. Accepts any Headers-like source and returns a
 * fresh Headers; the input is never mutated.
 */
export function youtubeDocumentResponseHeaders(
	headers: HeaderSource,
): Headers {
	const out = new Headers();
	try {
		if (Array.isArray(headers)) {
			for (const [key, value] of headers) out.append(String(key), String(value));
		} else if (
			headers &&
			typeof (headers as { get?: unknown }).get === "function" &&
			typeof (headers as { forEach?: unknown }).forEach === "function"
		) {
			(headers as Headers).forEach((value, key) => out.append(key, value));
		} else if (headers && Symbol.iterator in Object(headers)) {
			for (const [key, value] of headers as Iterable<readonly [string, string]>) {
				out.append(String(key), String(value));
			}
		} else if (headers && typeof headers === "object") {
			for (const [key, value] of Object.entries(headers as Record<string, string>)) {
				out.append(key, String(value));
			}
		}
	} catch {
		// Keep whatever was copied; the policy headers below still apply.
	}
	for (const name of STRIPPED_DOCUMENT_HEADERS) out.delete(name);
	out.set("Cross-Origin-Opener-Policy", "same-origin");
	out.set("Cross-Origin-Embedder-Policy", "credentialless");
	return out;
}

/**
 * Apply the iframe permissions surface a YouTube player/embed needs
 * (autoplay, encrypted-media for MSE/EME, picture-in-picture,
 * fullscreen) to a duck-typed iframe element. Same-origin proxied
 * frames mostly pass Permissions-Policy defaults either way; this
 * makes the delegation explicit instead of depending on defaults
 * surviving future host-page policy changes. No-ops on nullish or
 * non-element inputs.
 */
export function applyYouTubeIframePermissions(element: unknown): void {
	if (!element || typeof element !== "object") return;
	try {
		(element as { allow?: string }).allow = YOUTUBE_IFRAME_ALLOW;
	} catch {}
	try {
		(element as { allowFullscreen?: boolean }).allowFullscreen = true;
	} catch {}
}
