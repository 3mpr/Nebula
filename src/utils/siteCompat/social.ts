// X / Reddit compatibility helpers for proxied browsing (pure functions).
//
// Wiring these rules into public/sw.js / public/dnr-sw.js is a separate
// patch (see the diagnosis report that accompanies this module); nothing
// here is auto-applied. The codec below is the load-bearing piece:
//
// Nebula configures Scramjet with a custom Base32 URL codec
// (src/components/settings/Loader.astro: prefix "/study/science/…",
// encode = RFC 4648 Base32 of the UTF-8 URL, no padding). A real proxied
// URL therefore looks like
//   <prefix><BASE32(target-url-without-hash)>[?<scramjet-$QP params>][#<BASE32(hash)>]
// but SF_DNR.decodeProxiedUrl (public/dnr-sw.js) only understands the
// legacy encodeURIComponent segment format. Verified live against the
// bundle: decodeProxiedUrl returns null for every real Scramjet URL, so
// sfInterceptedRoute (public/sw.js) always falls through to routePlain
// and DNR/webRequest rules never fire on proxied traffic. The functions
// below decode the format the worker actually sees (and re-encode
// redirects in the same format), with the legacy format kept as a
// fallback. They exist so the transplant into dnr-sw.js is tested here
// first; the codec constants must stay in sync with Loader.astro.

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Scramjet per-request query params appended after the codec segment. */
export const SCRAMJET_QP_PARAMS: readonly string[] = [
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
	"$fakedataurl",
];

const SCRAMJET_QP_SET = new Set(SCRAMJET_QP_PARAMS);

export function isScramjetQpParam(key: string): boolean {
	return SCRAMJET_QP_SET.has(key);
}

function base32Encode(text: string): string {
	const bytes = new TextEncoder().encode(text);
	let bits = 0;
	let value = 0;
	let out = "";
	for (let i = 0; i < bytes.length; i++) {
		value = (value << 8) | bytes[i];
		bits += 8;
		while (bits >= 5) {
			out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
			bits -= 5;
			if (bits < 32) value &= (1 << bits) - 1;
		}
	}
	if (bits > 0) out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
	return out;
}

/** Base32-decodes (RFC 4648, unpadded, case-insensitive); null on bad input. */
function base32Decode(segment: string): string | null {
	const clean = segment.trim().toUpperCase().replace(/=+$/, "");
	if (!clean) return null;
	let bits = 0;
	let value = 0;
	const bytes: number[] = [];
	for (const ch of clean) {
		const idx = BASE32_ALPHABET.indexOf(ch);
		if (idx === -1) return null;
		value = (value << 5) | idx;
		bits += 5;
		while (bits >= 8) {
			bits -= 8;
			bytes.push((value >>> bits) & 0xff);
		}
	}
	try {
		return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
	} catch {
		return null;
	}
}

function asHttpUrl(text: string): string | null {
	if (!/^https?:\/\//i.test(text)) return null;
	try {
		const url = new URL(text);
		return url.protocol === "http:" || url.protocol === "https:" ? text : null;
	} catch {
		return null;
	}
}

/** Outer search with Scramjet $QP params removed; "" when nothing remains. */
function stripQpParams(search: string): string {
	if (!search || search === "?") return "";
	try {
		const params = new URLSearchParams(search);
		const kept = new URLSearchParams();
		for (const [key, val] of params) {
			if (!isScramjetQpParam(key)) kept.append(key, val);
		}
		const qs = kept.toString();
		return qs ? `?${qs}` : "";
	} catch {
		return "";
	}
}

/**
 * Decodes a proxied URL (as seen by the service worker) back to its real
 * target, for both Nebula's Base32 Scramjet codec and the legacy
 * encodeURIComponent segment format SF_DNR.proxiedUrlFor produces.
 * Scramjet $QP params in the outer query are stripped; a real target
 * query survives because it is inside the codec segment. Null when no
 * http(s) target can be recovered; never throws.
 */
export function decodeProxiedTargetUrl(urlString: unknown): string | null {
	try {
		if (typeof urlString !== "string" || !urlString) return null;
		const parsed = new URL(urlString);
		const pathname = parsed.pathname || "";
		const segment = pathname.slice(pathname.lastIndexOf("/") + 1);
		if (segment) {
			const decodedB32 = base32Decode(segment);
			if (decodedB32 !== null) {
				const target = asHttpUrl(decodedB32);
				if (target) return target;
			}
			try {
				const decodedUri = decodeURIComponent(segment);
				const target = asHttpUrl(decodedUri);
				if (target) return target + stripQpParams(parsed.search);
			} catch {
				// Malformed escape in the segment: try the whole pathname below.
			}
		}
		try {
			const whole = decodeURIComponent(pathname);
			const lowered = whole.toLowerCase();
			const httpIndex = lowered.indexOf("http://");
			const httpsIndex = lowered.indexOf("https://");
			let start = -1;
			if (httpIndex === -1) start = httpsIndex;
			else if (httpsIndex === -1) start = httpIndex;
			else start = Math.min(httpIndex, httpsIndex);
			if (start >= 0) {
				const found = whole.slice(start);
				const target = asHttpUrl(found);
				if (target) return target + stripQpParams(parsed.search);
			}
		} catch {
			// Malformed escape in the pathname.
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Encodes a redirect target into a proxied URL in Nebula's Base32 codec
 * format, so a Location built by the worker round-trips through
 * Scramjet's codecDecode. (SF_DNR.proxiedUrlFor's encodeURIComponent
 * output does not: Scramjet would Base32-decode it to garbage.)
 */
export function encodeProxiedTargetUrl(framePrefix: string, target: string): string {
	return framePrefix + base32Encode(target);
}

/** Hosts belonging to X (x.com/Twitter + twimg media/static). */
export const X_HOSTS: readonly string[] = ["x.com", "twitter.com", "twimg.com"];

/** Hosts belonging to Reddit (incl. static/media subdomains). */
export const REDDIT_HOSTS: readonly string[] = ["reddit.com", "redditstatic.com", "redd.it"];

function hostMatches(host: string, roots: readonly string[]): boolean {
	return roots.some(root => host === root || host.endsWith(`.${root}`));
}

function asUrl(value: unknown): URL | null {
	try {
		if (value instanceof URL) return value;
		if (typeof value !== "string") return null;
		return new URL(value);
	} catch {
		return null;
	}
}

export type SocialSite = "x" | "reddit" | null;

/** Which social site a (decoded) target URL belongs to; lookalikes fail closed. */
export function socialSiteOf(value: unknown): SocialSite {
	const url = asUrl(value);
	if (!url) return null;
	const host = url.hostname.toLowerCase();
	if (hostMatches(host, X_HOSTS)) return "x";
	if (hostMatches(host, REDDIT_HOSTS)) return "reddit";
	return null;
}

export type SocialRequestKind =
	| "websocket"
	| "graphql"
	| "media"
	| "page"
	| "static"
	| "api"
	| "other";

const MEDIA_PATH_RE = /\.(?:m3u8|mp4|m4s|webm|mov|mp3|aac|ogg)(?:$|\?)/i;
const STATIC_DESTS = new Set(["script", "style", "image", "font"]);

function isMediaHost(host: string): boolean {
	return (
		host === "video.twimg.com" ||
		host.endsWith(".video.twimg.com") ||
		host === "v.redd.it" ||
		host.endsWith(".pscp.tv") ||
		host === "watch.x.com" ||
		host.endsWith(".watch.x.com")
	);
}

/**
 * Coarse request classification for X/Reddit targets. Destination comes
 * from the SW Request ("" for fetch/XHR, "video"/"audio" for media
 * elements); MSE segment loads are fetch() calls, so destination ""
 * on a known media host still classifies as "media".
 */
export function classifySocialRequest(
	value: unknown,
	destination?: string,
): { site: SocialSite; kind: SocialRequestKind } {
	const url = asUrl(value);
	const site = socialSiteOf(value);
	const dest = typeof destination === "string" ? destination.trim().toLowerCase() : "";
	if (!url || !site) return { site, kind: "other" };
	const host = url.hostname.toLowerCase();
	const path = url.pathname;
	if (url.protocol === "wss:" || url.protocol === "ws:" || host === "chat-ws.x.com") {
		return { site, kind: "websocket" };
	}
	if (path.includes("/graphql/") || path.endsWith("/graphql")) {
		return { site, kind: "graphql" };
	}
	if (dest === "audio" || dest === "video" || isMediaHost(host) || MEDIA_PATH_RE.test(path)) {
		return { site, kind: "media" };
	}
	if (dest === "document" || dest === "iframe") return { site, kind: "page" };
	if (STATIC_DESTS.has(dest)) return { site, kind: "static" };
	if (
		host === "api.x.com" ||
		host === "api.twitter.com" ||
		host === "upload.x.com" ||
		path.includes("/api/") ||
		path.includes("/svc/") ||
		path.endsWith(".json")
	) {
		return { site, kind: "api" };
	}
	return { site, kind: "other" };
}

/**
 * DNR resource type for a decoded target: mirrors
 * SF_DNR.resourceTypeFromDestination (fetch/XHR conflated to
 * "xmlhttprequest", since a service worker cannot tell them apart),
 * except that media loads — including MSE segment fetches on media
 * hosts, whose destination is "" — stay "media" so xmlhttprequest-
 * scoped rules cannot kill playback and media-scoped rules match.
 */
export function effectiveDnrResourceType(
	value: unknown,
	destination?: string,
	mode?: string,
): string {
	const dest = typeof destination === "string" ? destination.trim().toLowerCase() : "";
	const reqMode = typeof mode === "string" ? mode.trim().toLowerCase() : "";
	if (reqMode === "navigate" || dest === "document") return "main_frame";
	const { kind } = classifySocialRequest(value, dest);
	if (kind === "media") return "media";
	switch (dest) {
		case "iframe":
			return "sub_frame";
		case "script":
			return "script";
		case "image":
			return "image";
		case "style":
			return "stylesheet";
		case "font":
			return "font";
		case "audio":
		case "video":
			return "media";
		case "fetch":
		case "":
			return "xmlhttprequest";
		default:
			return "other";
	}
}

/**
 * Whether DNR/webRequest request-header ops may be applied to a request.
 * Mirrors public/sw.js sfInterceptedRoute, which only rebuilds the
 * request for GET/HEAD: a POST (X GraphQL mutations, Reddit votes) must
 * never be reconstructed, or its body is at risk.
 */
export function canApplyDnrRequestHeaderOps(method: unknown): boolean {
	if (typeof method !== "string") return false;
	const m = method.trim().toUpperCase();
	return m === "GET" || m === "HEAD";
}

type HeaderLike =
	| Headers
	| ReadonlyMapLike
	| Record<string, string>
	| Iterable<readonly [string, string]>
	| null
	| undefined;

interface ReadonlyMapLike {
	has?: unknown;
	get?: unknown;
}

/** True when the headers carry a Range (media element / MSE probes). */
export function hasRangeHeader(headers: HeaderLike): boolean {
	try {
		if (!headers) return false;
		const anyHeaders = headers as unknown as Record<string, unknown>;
		if (typeof anyHeaders.has === "function") {
			return Boolean((anyHeaders.has as (n: string) => boolean).call(headers, "range"));
		}
		if (typeof anyHeaders.get === "function") {
			return (anyHeaders.get as (n: string) => unknown).call(headers, "range") != null;
		}
		if (Symbol.iterator in Object(headers)) {
			for (const pair of headers as Iterable<readonly [string, string]>) {
				if (Array.isArray(pair) && String(pair[0]).toLowerCase() === "range") return true;
			}
			return false;
		}
		return Object.keys(headers as Record<string, string>).some(
			key => key.toLowerCase() === "range",
		);
	} catch {
		return false;
	}
}
