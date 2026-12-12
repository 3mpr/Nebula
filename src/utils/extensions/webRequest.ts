/**
 * Pure host-side `chrome.webRequest` listener registry and decision logic.
 *
 * The host (not this module) wires the real `chrome.webRequest` events in
 * the service worker to {@link WebRequestRegistry.listenersFor}, feeds the
 * raw event details back through {@link WebRequestRegistry.buildDetails},
 * and returns the extensions' {@link WebRequestDecision}s aggregated by
 * {@link WebRequestRegistry.aggregateDecisions}. The service worker should
 * only bridge an event to the host when it is "armed" (see
 * {@link WebRequestRegistry.armedEvents}); {@link prefilterHostsForPatterns}
 * provides a cheap host-suffix prefilter to sync to the worker so it can
 * skip obviously irrelevant requests without a round-trip.
 *
 * URL filters are MV3 match patterns, delegated to `./matchPattern`
 * (`matchPattern`): a `*` scheme matches http/https only, a `*.host` host
 * matches the host and its subdomains, `*` in the path is a glob, and
 * `<all_urls>` matches every permitted scheme. An empty filter `urls`
 * list matches every (valid) URL, mirroring a `webRequest` listener
 * registered without a URL filter.
 *
 * Every entry point sanitizes unknown input and never throws on garbage.
 */

import { matchPattern, parseMatchPattern } from "./matchPattern";
import { normalizeResourceType } from "./requestRules";

export type WebRequestEventName =
	| "onBeforeRequest"
	| "onBeforeSendHeaders"
	| "onHeadersReceived"
	| "onBeforeRedirect"
	| "onCompleted"
	| "onErrorOccurred";

const WEB_REQUEST_EVENT_NAMES: readonly WebRequestEventName[] = [
	"onBeforeRequest",
	"onBeforeSendHeaders",
	"onHeadersReceived",
	"onBeforeRedirect",
	"onCompleted",
	"onErrorOccurred"
];

/** True when `value` is one of the six `chrome.webRequest` event names. */
export function isWebRequestEventName(value: unknown): value is WebRequestEventName {
	try {
		return (
			typeof value === "string" &&
			(WEB_REQUEST_EVENT_NAMES as readonly string[]).includes(value)
		);
	} catch {
		return false;
	}
}

export interface WebRequestListenerReg {
	id: number;
	extId: string;
	event: WebRequestEventName;
	/** URL match-pattern filter; `[]` matches every URL. */
	urls: string[];
	extraInfoSpec: string[];
	blocking: boolean;
}

export interface WebRequestDetailsInput {
	url: string;
	method?: string;
	resourceType?: string;
	initiator?: string;
	tabId?: number;
	requestHeaders?: Array<{ name: string; value: string }>;
	responseHeaders?: Array<{ name: string; value: string }>;
	statusCode?: number;
	error?: string;
	requestId?: string;
}

export interface WebRequestDecision {
	cancel?: boolean;
	redirectUrl?: string;
	requestHeaders?: Array<{ name: string; value: string }>;
	responseHeaders?: Array<{ name: string; value: string }>;
}

/**
 * The `details` object handed to a `webRequest` listener, built by
 * {@link WebRequestRegistry.buildDetails}. Header/status/error fields are
 * present only when the gating rules documented there admit them.
 */
export interface WebRequestDetails {
	requestId: string;
	url: string;
	method: string;
	resourceType: string;
	initiator: string;
	originUrl: string;
	tabId: number;
	frameId: number;
	timeStamp: number;
	requestHeaders?: Array<{ name: string; value: string }>;
	responseHeaders?: Array<{ name: string; value: string }>;
	statusCode?: number;
	error?: string;
}

/** Chrome-style listener filter accepted by `addListener` (`types` is ignored). */
export interface WebRequestUrlFilter {
	urls?: readonly string[];
	[key: string]: unknown;
}

const MAX_LISTENERS_PER_EXT = 500;
const MAX_DECISION_HEADERS = 100;
const MAX_HEADER_FIELD_LENGTH = 8192;
const MAX_REDIRECT_URL_LENGTH = 4096;
const MAX_PREFILTER_HOSTS = 200;

const ALLOWED_REDIRECT_PROTOCOLS: ReadonlySet<string> = new Set([
	"http:",
	"https:",
	"chrome-extension:"
]);

const STATUS_CODE_EVENTS: ReadonlySet<WebRequestEventName> = new Set([
	"onHeadersReceived",
	"onCompleted",
	"onBeforeRedirect"
]);

const PREFILTER_PERMITTED_SCHEMES: ReadonlySet<string> = new Set([
	"http",
	"https",
	"file",
	"ftp",
	"chrome-extension",
	"ws",
	"wss"
]);

type Header = { name: string; value: string };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
	return /[\u0000-\u001f\u007f]/.test(value);
}

function trimmedExtId(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/**
 * Sanitizes a header list: non-array input yields `undefined`; array input
 * yields a fresh list (possibly empty) capped at 100 entries, where each
 * entry must be an object with a non-empty, control-char-free string name
 * and a string value. Names/values are truncated to 8192 chars and unknown
 * entry fields are stripped.
 */
function sanitizeHeaders(value: unknown): Header[] | undefined {
	try {
		if (!Array.isArray(value)) return undefined;
		const out: Header[] = [];
		for (const entry of value.slice(0, MAX_DECISION_HEADERS)) {
			if (!isRecord(entry)) continue;
			if (typeof entry.name !== "string" || typeof entry.value !== "string") continue;
			const name = entry.name.slice(0, MAX_HEADER_FIELD_LENGTH);
			if (name.trim().length === 0 || hasControlChars(name)) continue;
			out.push({ name, value: entry.value.slice(0, MAX_HEADER_FIELD_LENGTH) });
		}
		return out;
	} catch {
		return undefined;
	}
}

/**
 * Sanitizes an unknown value into a {@link WebRequestDecision}, or null
 * when it is not an object or yields no fields. Only these inputs are
 * accepted (everything else is stripped):
 * - `cancel` strictly `=== true` (truthy non-booleans are dropped);
 * - `redirectUrl`: a string of at most 4096 chars, free of control
 *   characters, whose scheme is `http:`, `https:`, or `chrome-extension:`
 *   with a non-empty host (so `javascript:` etc. are dropped);
 * - `requestHeaders` / `responseHeaders`: arrays sanitized by the header
 *   rules above (capped at 100 entries, fields capped at 8192 chars). An
 *   input array yields the field even when no entry survives, so an
 *   extension can clear headers with `[]`.
 */
export function sanitizeWebRequestDecision(raw: unknown): WebRequestDecision | null {
	try {
		if (!isRecord(raw)) return null;
		const out: WebRequestDecision = {};

		if (raw.cancel === true) out.cancel = true;

		if (typeof raw.redirectUrl === "string" && raw.redirectUrl.length <= MAX_REDIRECT_URL_LENGTH) {
			const redirectUrl = raw.redirectUrl.trim();
			if (redirectUrl.length > 0 && !hasControlChars(redirectUrl)) {
				try {
					const parsed = new URL(redirectUrl);
					if (ALLOWED_REDIRECT_PROTOCOLS.has(parsed.protocol) && parsed.hostname.length > 0) {
						out.redirectUrl = redirectUrl;
					}
				} catch {
					// Invalid URL: the field is dropped.
				}
			}
		}

		const requestHeaders = sanitizeHeaders(raw.requestHeaders);
		if (requestHeaders !== undefined) out.requestHeaders = requestHeaders;
		const responseHeaders = sanitizeHeaders(raw.responseHeaders);
		if (responseHeaders !== undefined) out.responseHeaders = responseHeaders;

		return Object.keys(out).length > 0 ? out : null;
	} catch {
		return null;
	}
}

/**
 * Tests `url` against a listener's URL filter. An empty filter matches
 * every URL; an invalid URL matches nothing (even an empty filter).
 * Patterns are MV3 match patterns (see `./matchPattern`); invalid
 * patterns simply never match. Never throws.
 */
export function matchesWebRequestFilter(urls: readonly string[], url: string): boolean {
	try {
		if (typeof url !== "string" || url.length === 0) return false;
		try {
			new URL(url);
		} catch {
			return false;
		}
		const list: readonly unknown[] = Array.isArray(urls) ? (urls as readonly unknown[]) : [];
		if (list.length === 0) return true;
		return list.some((pattern) => typeof pattern === "string" && matchPattern(pattern, url));
	} catch {
		return false;
	}
}

function stripPortFromHost(host: string): string {
	if (host.startsWith("[")) {
		const close = host.indexOf("]");
		return close === -1 ? host : host.slice(0, close + 1);
	}
	const colon = host.indexOf(":");
	return colon === -1 ? host : host.slice(0, colon);
}

function stripTrailingDots(value: string): string {
	let out = value;
	while (out.endsWith(".")) out = out.slice(0, -1);
	return out;
}

/** Host-suffix for a parsed (canonicalized) match-pattern host, or null. */
function hostSuffixFromParsedHost(rawHost: string): string | null {
	try {
		let host = stripTrailingDots(stripPortFromHost(rawHost).trim().toLowerCase());
		if (host === "" || host === "<all_urls>") return "*";
		if (host === "*") return "*";
		if (host.startsWith("*.")) {
			const suffix = stripTrailingDots(host.slice(2));
			return suffix.length > 0 ? suffix : "*";
		}
		return host.length > 0 ? host : null;
	} catch {
		return null;
	}
}

function isValidHostLabels(host: string): boolean {
	if (host.length === 0 || host.length > 253) return false;
	return host.split(".").every((label) => {
		return (
			label.length >= 1 &&
			label.length <= 63 &&
			/^[a-z0-9_-]+$/.test(label) &&
			!label.startsWith("-") &&
			!label.endsWith("-")
		);
	});
}

/**
 * Canonicalizes a bare hostname through the URL parser (punycode,
 * shorthand IPv4, trailing dots), falling back to label validation.
 */
function canonicalExactHost(host: string): string | null {
	try {
		let canonical = "";
		try {
			canonical = stripTrailingDots(new URL(`http://${host}/`).hostname.toLowerCase());
		} catch {
			canonical = "";
		}
		if (canonical && !canonical.includes("*")) return canonical;
		return isValidHostLabels(host) ? host : null;
	} catch {
		return null;
	}
}

/**
 * Lenient fallback host extraction for patterns `parseMatchPattern`
 * rejects (e.g. a missing path): the scheme must still be `*` or a
 * permitted MV3 scheme and the authority a plausible host. Returns a
 * host suffix, `"*"` for wildcard/file authorities, or null.
 */
function hostSuffixFromFallback(text: string): string | null {
	try {
		const match = /^([a-zA-Z*][a-zA-Z0-9+.-]*):\/\/(.*)$/.exec(text);
		if (!match) return null;
		const scheme = (match[1] ?? "").toLowerCase();
		if (scheme !== "*" && !PREFILTER_PERMITTED_SCHEMES.has(scheme)) return null;
		if (scheme === "file") return "*";
		const authority = (match[2] ?? "").split(/[/?#]/)[0] ?? "";
		if (!authority || authority.includes("@") || /\s/.test(authority)) return null;

		let hostPart = authority;
		if (hostPart.startsWith("[")) {
			const close = hostPart.indexOf("]");
			if (close === -1) return null;
			const tail = hostPart.slice(close + 1);
			if (tail !== "" && tail !== ":*" && !/^:\d+$/.test(tail)) return null;
			hostPart = hostPart.slice(0, close + 1);
		} else {
			const firstColon = hostPart.indexOf(":");
			if (firstColon !== -1) {
				if (hostPart.indexOf(":", firstColon + 1) !== -1) return null;
				const port = hostPart.slice(firstColon + 1);
				if (port !== "*" && !/^\d+$/.test(port)) return null;
				hostPart = hostPart.slice(0, firstColon);
			}
		}

		hostPart = stripTrailingDots(hostPart.toLowerCase());
		if (hostPart === "*") return "*";
		if (hostPart.startsWith("*.")) {
			const suffix = stripTrailingDots(hostPart.slice(2));
			if (suffix.length === 0) return "*";
			return canonicalExactHost(suffix);
		}
		if (hostPart.includes("*")) return null;
		if (hostPart.startsWith("[")) return hostPart;
		return canonicalExactHost(hostPart);
	} catch {
		return null;
	}
}

function hostSuffixForPattern(pattern: unknown): string | null {
	try {
		if (typeof pattern !== "string") return null;
		const text = pattern.trim();
		if (text.length === 0 || hasControlChars(text)) return null;
		if (text === "<all_urls>") return "*";
		const parsed = parseMatchPattern(text);
		if (parsed !== null) return hostSuffixFromParsedHost(parsed.host);
		return hostSuffixFromFallback(text);
	} catch {
		return null;
	}
}

/**
 * Extracts cheap host prefilter suffixes from match patterns, for syncing
 * to the service worker: scheme and path are stripped, `*.example.com`
 * becomes `example.com`, a wildcard host (or `<all_urls>` / file pattern)
 * becomes `"*"`, and ports are dropped. Results are de-duplicated (first
 * occurrence wins) and capped at 200. Invalid patterns are skipped.
 * Never throws.
 */
export function prefilterHostsForPatterns(urls: readonly string[]): string[] {
	try {
		if (!Array.isArray(urls)) return [];
		const seen = new Set<string>();
		const out: string[] = [];
		for (const pattern of urls as readonly unknown[]) {
			if (out.length >= MAX_PREFILTER_HOSTS) break;
			const suffix = hostSuffixForPattern(pattern);
			if (suffix === null || seen.has(suffix)) continue;
			seen.add(suffix);
			out.push(suffix);
		}
		return out;
	} catch {
		return [];
	}
}

function urlsFromFilter(filter: unknown): string[] {
	try {
		if (Array.isArray(filter)) {
			return filter.filter(
				(entry): entry is string => typeof entry === "string" && entry.length > 0
			);
		}
		if (isRecord(filter)) {
			const urls = filter.urls;
			if (Array.isArray(urls)) {
				return urls.filter(
					(entry): entry is string => typeof entry === "string" && entry.length > 0
				);
			}
			if (typeof urls === "string" && urls.length > 0) return [urls];
		}
		return [];
	} catch {
		return [];
	}
}

function extraInfoSpecFrom(value: unknown): string[] {
	try {
		const list: readonly unknown[] = Array.isArray(value)
			? (value as readonly unknown[])
			: typeof value === "string"
				? [value]
				: [];
		const seen = new Set<string>();
		const out: string[] = [];
		for (const entry of list) {
			if (typeof entry !== "string" || entry.length === 0 || seen.has(entry)) continue;
			seen.add(entry);
			out.push(entry);
		}
		return out;
	} catch {
		return [];
	}
}

function cloneReg(reg: WebRequestListenerReg): WebRequestListenerReg {
	return {
		id: reg.id,
		extId: reg.extId,
		event: reg.event,
		urls: [...reg.urls],
		extraInfoSpec: [...reg.extraInfoSpec],
		blocking: reg.blocking
	};
}

/**
 * Registry of extension `webRequest` listeners, in registration order.
 * Listener ids increase monotonically for the lifetime of the registry
 * (never reused, including across {@link clear}); at most 500 listeners
 * per extension are retained. All methods sanitize unknown input and
 * never throw on garbage.
 */
export class WebRequestRegistry {
	private listeners: WebRequestListenerReg[] = [];
	private nextListenerId = 1;
	private nextGeneratedRequestId = 1;

	/**
	 * Registers a listener. `filter` may be a Chrome-style `{ urls }`
	 * object, a bare urls array, or omitted (match everything).
	 * `blocking` is set when `extraInfoSpec` includes `"blocking"`.
	 * Returns a copy of the registration, or null when the extension id
	 * or event is invalid, or the extension already has 500 listeners.
	 */
	addListener(
		extId: string,
		event: WebRequestEventName,
		filter?: WebRequestUrlFilter | readonly string[] | null,
		extraInfoSpec?: readonly string[]
	): WebRequestListenerReg | null {
		try {
			const ownerId = trimmedExtId(extId as unknown);
			if (ownerId.length === 0) return null;
			if (!isWebRequestEventName(event as unknown)) return null;
			let owned = 0;
			for (const reg of this.listeners) {
				if (reg.extId === ownerId) owned += 1;
			}
			if (owned >= MAX_LISTENERS_PER_EXT) return null;
			const spec = extraInfoSpecFrom(extraInfoSpec as unknown);
			const reg: WebRequestListenerReg = {
				id: this.nextListenerId,
				extId: ownerId,
				event,
				urls: urlsFromFilter(filter as unknown),
				extraInfoSpec: spec,
				blocking: spec.includes("blocking")
			};
			this.nextListenerId += 1;
			this.listeners.push(reg);
			return cloneReg(reg);
		} catch {
			return null;
		}
	}

	/** Removes one listener by extension, event, and id. */
	removeListener(extId: string, event: WebRequestEventName, id: number): boolean {
		try {
			const ownerId = trimmedExtId(extId as unknown);
			if (
				ownerId.length === 0 ||
				!isWebRequestEventName(event as unknown) ||
				typeof id !== "number" ||
				!Number.isFinite(id)
			) {
				return false;
			}
			const index = this.listeners.findIndex(
				(reg) => reg.extId === ownerId && reg.event === event && reg.id === id
			);
			if (index === -1) return false;
			this.listeners.splice(index, 1);
			return true;
		} catch {
			return false;
		}
	}

	/** Removes every listener belonging to an extension. */
	removeAllForExt(extId: string): void {
		try {
			const ownerId = trimmedExtId(extId as unknown);
			if (ownerId.length === 0) return;
			this.listeners = this.listeners.filter((reg) => reg.extId !== ownerId);
		} catch {
			// Never throws on garbage input.
		}
	}

	/** Drops all listeners. Id and request-id counters keep increasing. */
	clear(): void {
		try {
			this.listeners = [];
		} catch {
			// Never throws.
		}
	}

	/** Listeners for `event` whose URL filter matches the input, in registration order. */
	listenersFor(
		event: WebRequestEventName,
		detailsInput: WebRequestDetailsInput
	): WebRequestListenerReg[] {
		try {
			if (!isWebRequestEventName(event as unknown)) return [];
			const input: Record<string, unknown> = isRecord(detailsInput as unknown)
				? (detailsInput as unknown as Record<string, unknown>)
				: {};
			const url = typeof input.url === "string" ? input.url : "";
			return this.listeners
				.filter((reg) => reg.event === event && matchesWebRequestFilter(reg.urls, url))
				.map(cloneReg);
		} catch {
			return [];
		}
	}

	/** Every registration (copies), in registration order. */
	allListeners(): WebRequestListenerReg[] {
		try {
			return this.listeners.map(cloneReg);
		} catch {
			return [];
		}
	}

	/** Whether any listener exists overall, or for `event` when given. */
	hasAnyListener(event?: WebRequestEventName): boolean {
		try {
			if (event === undefined) return this.listeners.length > 0;
			if (!isWebRequestEventName(event as unknown)) return false;
			return this.listeners.some((reg) => reg.event === event);
		} catch {
			return false;
		}
	}

	/**
	 * Events with at least one listener, in canonical event order. The
	 * service worker should only bridge these events to the host.
	 */
	armedEvents(): WebRequestEventName[] {
		try {
			const armed = new Set<WebRequestEventName>(this.listeners.map((reg) => reg.event));
			return WEB_REQUEST_EVENT_NAMES.filter((event) => armed.has(event));
		} catch {
			return [];
		}
	}

	/**
	 * Builds the `details` object for one listener invocation. Always
	 * includes `requestId` (the input's, or a generated `sf-<n>`), `url`,
	 * `method` (uppercased, default `GET`), `resourceType` (normalized via
	 * `normalizeResourceType` from `./requestRules`), `initiator` and
	 * `originUrl` (both the input initiator or `""`), `tabId` (default
	 * `-1`), `frameId: 0`, and `timeStamp` (`now`, injectable for tests).
	 * `requestHeaders` is included only when the registration's
	 * `extraInfoSpec` includes `"requestHeaders"` and the input carries
	 * them (likewise `responseHeaders` / `"responseHeaders"`); `statusCode`
	 * is included when finite and the event is `onHeadersReceived`,
	 * `onCompleted`, or `onBeforeRedirect`; `error` is included only for
	 * `onErrorOccurred`. No other fields are added. Never throws.
	 */
	buildDetails(
		reg: WebRequestListenerReg,
		event: WebRequestEventName,
		input: WebRequestDetailsInput,
		now: number = Date.now()
	): WebRequestDetails {
		try {
			const rawReg: Record<string, unknown> = isRecord(reg as unknown)
				? (reg as unknown as Record<string, unknown>)
				: {};
			const rawInput: Record<string, unknown> = isRecord(input as unknown)
				? (input as unknown as Record<string, unknown>)
				: {};
			const spec = extraInfoSpecFrom(rawReg.extraInfoSpec);
			const regEvent: unknown = rawReg.event;
			const effectiveEvent: WebRequestEventName | null = isWebRequestEventName(
				event as unknown
			)
				? event
				: isWebRequestEventName(regEvent)
					? regEvent
					: null;

			const requestId =
				typeof rawInput.requestId === "string" && rawInput.requestId.length > 0
					? rawInput.requestId
					: `sf-${this.nextGeneratedRequestId++}`;
			const initiator = typeof rawInput.initiator === "string" ? rawInput.initiator : "";
			const method =
				typeof rawInput.method === "string" && rawInput.method.trim().length > 0
					? rawInput.method.trim().toUpperCase()
					: "GET";

			const details: WebRequestDetails = {
				requestId,
				url: typeof rawInput.url === "string" ? rawInput.url : "",
				method,
				resourceType: normalizeResourceType(rawInput.resourceType),
				initiator,
				originUrl: initiator,
				tabId:
					typeof rawInput.tabId === "number" && Number.isFinite(rawInput.tabId)
						? Math.trunc(rawInput.tabId)
						: -1,
				frameId: 0,
				timeStamp:
					typeof now === "number" && Number.isFinite(now) ? Math.trunc(now) : Date.now()
			};

			if (spec.includes("requestHeaders") && Array.isArray(rawInput.requestHeaders)) {
				details.requestHeaders = sanitizeHeaders(rawInput.requestHeaders);
			}
			if (spec.includes("responseHeaders") && Array.isArray(rawInput.responseHeaders)) {
				details.responseHeaders = sanitizeHeaders(rawInput.responseHeaders);
			}
			if (
				effectiveEvent !== null &&
				STATUS_CODE_EVENTS.has(effectiveEvent) &&
				typeof rawInput.statusCode === "number" &&
				Number.isFinite(rawInput.statusCode)
			) {
				details.statusCode = Math.trunc(rawInput.statusCode);
			}
			if (
				effectiveEvent === "onErrorOccurred" &&
				typeof rawInput.error === "string" &&
				rawInput.error.length > 0
			) {
				details.error = rawInput.error;
			}
			return details;
		} catch {
			return {
				requestId: `sf-${this.nextGeneratedRequestId++}`,
				url: "",
				method: "GET",
				resourceType: "",
				initiator: "",
				originUrl: "",
				tabId: -1,
				frameId: 0,
				timeStamp: Date.now()
			};
		}
	}

	/**
	 * Aggregates listener decisions in listener (registration) order after
	 * sanitizing each with {@link sanitizeWebRequestDecision}:
	 * - the first `cancel === true` wins outright: scanning stops (later
	 *   decisions, including their headers, are ignored) and any redirect
	 *   accumulated so far is discarded;
	 * - otherwise the first `redirectUrl` wins;
	 * - `requestHeaders` / `responseHeaders` are last-defined-wins,
	 *   independently per field, so later listeners observe (and may
	 *   replace) earlier modifications — including the cancelling
	 *   listener's own headers, which are retained alongside `cancel`.
	 */
	static aggregateDecisions(decisions: WebRequestDecision[]): WebRequestDecision {
		try {
			if (!Array.isArray(decisions)) return {};
			const result: WebRequestDecision = {};
			let redirectUrl: string | undefined;
			for (const raw of decisions as readonly unknown[]) {
				const decision = sanitizeWebRequestDecision(raw);
				if (decision === null) continue;
				if (decision.requestHeaders !== undefined) {
					result.requestHeaders = decision.requestHeaders;
				}
				if (decision.responseHeaders !== undefined) {
					result.responseHeaders = decision.responseHeaders;
				}
				if (decision.cancel === true) {
					const out: WebRequestDecision = { cancel: true };
					if (result.requestHeaders !== undefined) {
						out.requestHeaders = result.requestHeaders;
					}
					if (result.responseHeaders !== undefined) {
						out.responseHeaders = result.responseHeaders;
					}
					return out;
				}
				if (redirectUrl === undefined && decision.redirectUrl !== undefined) {
					redirectUrl = decision.redirectUrl;
				}
			}
			if (redirectUrl !== undefined) result.redirectUrl = redirectUrl;
			return result;
		} catch {
			return {};
		}
	}
}

export default WebRequestRegistry;
