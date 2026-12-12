/**
 * Pure tab/desktop capture planning and stream assembly for the
 * `chrome.tabCapture` / `chrome.desktopCapture` emulation.
 *
 * Superfission renders every virtual tab in an iframe, so there is no real
 * browser window or screen to hand to `getDisplayMedia`. Instead the host
 * supplies a structural {@link AssembleEnv} for a tab (its frame document
 * and window) and this module:
 *
 * - mints and validates the opaque stream/source ids returned to
 *   extensions ({@link encodeMediaStreamId} / {@link decodeMediaStreamId});
 * - enumerates the desktop sources an extension may pick
 *   ({@link listDesktopSources});
 * - plans a capture from element counts alone ({@link planCapture}); and
 * - assembles a real (or synthetic) media stream from the structural env
 *   ({@link assembleTabMediaStream}).
 *
 * Stream ids are tamper-evident, not authenticated: the checksum is a
 * public FNV-1a hash (no secret key), so anyone can mint a fresh id. The
 * checksum plus expiry only detect corrupted or casually altered ids;
 * they must not be treated as an authorization boundary.
 *
 * Ids, plans, and track teardown never throw on garbage input (the one
 * exception is {@link assembleTabMediaStream}, which throws
 * `"No capturable media in tab"` when nothing can be captured). All DOM
 * and window access is structural so tests can use fakes (jsdom has no
 * `captureStream`).
 */

// ---------------------------------------------------------------------------
// Stream / source id codec
// ---------------------------------------------------------------------------

export type MediaStreamIdKind = "tab" | "window" | "screen";

export interface MediaStreamIdTarget {
	tabId: number;
	kind: MediaStreamIdKind;
	exp: number;
}

const MEDIA_STREAM_ID_PREFIX = "sfmc1";
const MAX_MEDIA_STREAM_ID_LENGTH = 512;
const DEFAULT_MEDIA_STREAM_ID_TTL_MS = 5 * 60 * 1000;
/** Largest tabId {@link encodeMediaStreamId} emits (2^31 - 1). */
const MAX_ENCODED_TAB_ID = 2147483647;
/** Largest tabId {@link decodeMediaStreamId} accepts (2^31). */
const MAX_DECODED_TAB_ID = 2147483648;

const MEDIA_STREAM_ID_KINDS: ReadonlySet<string> = new Set(["tab", "window", "screen"]);
const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_VALUES: ReadonlyMap<string, number> = new Map(
	Array.from(BASE64URL_ALPHABET, (ch, index) => [ch, index] as const)
);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUsableObject(value: unknown): boolean {
	return (typeof value === "object" && value !== null) || typeof value === "function";
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return isUsableObject(value) ? (value as Record<string, unknown>) : null;
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function sanitizeNow(now: unknown): number {
	try {
		const value = finiteNumber(now);
		return value !== undefined ? Math.trunc(value) : Date.now();
	} catch {
		return Date.now();
	}
}

function sanitizeTtlMs(ttlMs: unknown): number {
	try {
		const value = finiteNumber(ttlMs);
		return value !== undefined && value >= 0 ? Math.trunc(value) : DEFAULT_MEDIA_STREAM_ID_TTL_MS;
	} catch {
		return DEFAULT_MEDIA_STREAM_ID_TTL_MS;
	}
}

function sanitizeKind(value: unknown): MediaStreamIdKind | null {
	try {
		return typeof value === "string" && MEDIA_STREAM_ID_KINDS.has(value)
			? (value as MediaStreamIdKind)
			: null;
	} catch {
		return null;
	}
}

/**
 * TabId used when encoding. Screens always encode `-1` (a screen is not a
 * tab); other kinds clamp a finite number into `-1..2^31-1` and fall back
 * to `-1` for non-numbers.
 */
function sanitizeTabIdForEncode(value: unknown, kind: MediaStreamIdKind): number {
	try {
		if (kind === "screen") return -1;
		const num = finiteNumber(value);
		if (num === undefined) return -1;
		const truncated = Math.trunc(num);
		if (truncated < -1) return -1;
		if (truncated > MAX_ENCODED_TAB_ID) return MAX_ENCODED_TAB_ID;
		return truncated;
	} catch {
		return -1;
	}
}

function stringToBytes(text: string): number[] {
	try {
		if (typeof TextEncoder !== "undefined") {
			return Array.from(new TextEncoder().encode(text));
		}
	} catch {
		// Fall through to the Latin-1-ish fallback below.
	}
	const bytes: number[] = [];
	for (let i = 0; i < text.length; i += 1) {
		bytes.push(text.charCodeAt(i) & 0xff);
	}
	return bytes;
}

function bytesToString(bytes: readonly number[]): string | null {
	try {
		if (typeof TextDecoder !== "undefined") {
			return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(bytes));
		}
	} catch {
		return null;
	}
	try {
		let out = "";
		for (const byte of bytes) out += String.fromCharCode(byte & 0xff);
		return out;
	} catch {
		return null;
	}
}

function encodeBytesToBase64Url(bytes: readonly number[]): string {
	try {
		let out = "";
		for (let i = 0; i < bytes.length; i += 3) {
			const b0 = bytes[i] ?? 0;
			const b1 = bytes[i + 1];
			const b2 = bytes[i + 2];
			out += BASE64URL_ALPHABET[b0 >> 2] ?? "";
			out += BASE64URL_ALPHABET[((b0 & 0x03) << 4) | ((b1 ?? 0) >> 4)] ?? "";
			if (b1 !== undefined) {
				out += BASE64URL_ALPHABET[((b1 & 0x0f) << 2) | ((b2 ?? 0) >> 6)] ?? "";
			}
			if (b2 !== undefined) {
				out += BASE64URL_ALPHABET[b2 & 0x3f] ?? "";
			}
		}
		return out;
	} catch {
		return "";
	}
}

function decodeBase64UrlToBytes(text: string): number[] | null {
	try {
		if (text.length % 4 === 1) return null;
		const bytes: number[] = [];
		let accumulator = 0;
		let bits = 0;
		for (const ch of text) {
			const value = BASE64URL_VALUES.get(ch);
			if (value === undefined) return null;
			accumulator = (accumulator << 6) | value;
			bits += 6;
			if (bits >= 8) {
				bits -= 8;
				bytes.push((accumulator >> bits) & 0xff);
			}
		}
		return bytes;
	} catch {
		return null;
	}
}

/** FNV-1a 32-bit over the UTF-8 bytes of `text`, as 8 lowercase hex chars. */
function fnv1aHex8(text: string): string {
	try {
		let hash = 0x811c9dc5;
		for (const byte of stringToBytes(text)) {
			hash ^= byte;
			hash = Math.imul(hash, 0x01000193) >>> 0;
		}
		return hash.toString(16).padStart(8, "0");
	} catch {
		return "00000000";
	}
}

/**
 * Checksum over `json + tabId + kind + exp` (plain concatenation, no
 * separators), where `json` is the exact JSON text carried in the id.
 */
function checksumFor(
	jsonText: string,
	tabId: number,
	kind: MediaStreamIdKind,
	exp: number
): string {
	return fnv1aHex8(jsonText + String(tabId) + kind + String(exp));
}

/**
 * Encodes a capture target as an opaque, tamper-evident, expiring id:
 * `sfmc1.<base64url(JSON)>.<fnv1a-hex8>`. The JSON is
 * `{tabId, kind, exp}` in that key order; `exp` is `now + ttlMs`
 * (default TTL 5 minutes). Screen targets always store tabId `-1`.
 * Deterministic for a given `now`. Never throws.
 */
export function encodeMediaStreamId(
	target: { tabId: number; kind: MediaStreamIdKind },
	now?: number,
	ttlMs?: number
): string {
	try {
		const record = isRecord(target as unknown) ? (target as unknown as Record<string, unknown>) : {};
		const kind = sanitizeKind(record.kind) ?? "tab";
		const tabId = sanitizeTabIdForEncode(record.tabId, kind);
		const effectiveNow = sanitizeNow(now);
		let exp = effectiveNow + sanitizeTtlMs(ttlMs);
		if (!Number.isFinite(exp)) exp = effectiveNow + DEFAULT_MEDIA_STREAM_ID_TTL_MS;
		exp = Math.trunc(exp);
		const payload: MediaStreamIdTarget = { tabId, kind, exp };
		let jsonText = "";
		try {
			jsonText = JSON.stringify(payload);
		} catch {
			jsonText = `{"tabId":${tabId},"kind":${JSON.stringify(kind)},"exp":${exp}}`;
		}
		const encoded = encodeBytesToBase64Url(stringToBytes(jsonText));
		return `${MEDIA_STREAM_ID_PREFIX}.${encoded}.${checksumFor(jsonText, tabId, kind, exp)}`;
	} catch {
		// Sanitized inputs above make this unreachable in practice; keep a
		// deterministic, well-formed fallback rather than throwing.
		try {
			const fallbackNow = sanitizeNow(now);
			const exp = Math.trunc(fallbackNow + DEFAULT_MEDIA_STREAM_ID_TTL_MS);
			const jsonText = `{"tabId":-1,"kind":"screen","exp":${exp}}`;
			return `${MEDIA_STREAM_ID_PREFIX}.${encodeBytesToBase64Url(stringToBytes(jsonText))}.${checksumFor(jsonText, -1, "screen", exp)}`;
		} catch {
			return `${MEDIA_STREAM_ID_PREFIX}..00000000`;
		}
	}
}

/**
 * Validates and decodes an id from {@link encodeMediaStreamId}. Returns
 * null (never throws) when the input is not a string of at most 512
 * chars, the prefix/base64url/JSON shape is wrong (tabId must be an
 * integer in `-1..2^31`, kind one of `"tab"|"window"|"screen"`, exp a
 * finite number), the payload is not the canonical base64url encoding of
 * its bytes, the checksum does not match, or `exp <= now`.
 */
export function decodeMediaStreamId(id: unknown, now?: number): MediaStreamIdTarget | null {
	try {
		if (typeof id !== "string" || id.length === 0 || id.length > MAX_MEDIA_STREAM_ID_LENGTH) {
			return null;
		}
		const effectiveNow = sanitizeNow(now);
		const parts = id.split(".");
		if (parts.length !== 3 || parts[0] !== MEDIA_STREAM_ID_PREFIX) return null;
		const payload = parts[1] ?? "";
		const checksum = parts[2] ?? "";
		if (!/^[0-9a-f]{8}$/.test(checksum)) return null;
		if (!/^[A-Za-z0-9_-]+$/.test(payload)) return null;
		const bytes = decodeBase64UrlToBytes(payload);
		if (bytes === null) return null;
		// Canonical-encoding check: rejects ids whose final character was
		// altered only in its unused padding bits.
		if (encodeBytesToBase64Url(bytes) !== payload) return null;
		const jsonText = bytesToString(bytes);
		if (jsonText === null) return null;
		let parsed: unknown;
		try {
			parsed = JSON.parse(jsonText);
		} catch {
			return null;
		}
		if (!isRecord(parsed)) return null;
		const tabId = parsed.tabId;
		const kind = sanitizeKind(parsed.kind);
		const exp = parsed.exp;
		if (
			typeof tabId !== "number" ||
			!Number.isInteger(tabId) ||
			tabId < -1 ||
			tabId > MAX_DECODED_TAB_ID
		) {
			return null;
		}
		if (kind === null) return null;
		if (typeof exp !== "number" || !Number.isFinite(exp)) return null;
		if (checksumFor(jsonText, tabId, kind, exp) !== checksum) return null;
		if (!(exp > effectiveNow)) return null;
		return { tabId, kind, exp };
	} catch {
		return null;
	}
}

/** Alias of {@link encodeMediaStreamId} (`chrome.desktopCapture` source ids). */
export const encodeSourceId: (
	target: { tabId: number; kind: MediaStreamIdKind },
	now?: number,
	ttlMs?: number
) => string = encodeMediaStreamId;

/** Alias of {@link decodeMediaStreamId}. */
export const decodeSourceId: (id: unknown, now?: number) => MediaStreamIdTarget | null =
	decodeMediaStreamId;

// ---------------------------------------------------------------------------
// Source enumeration
// ---------------------------------------------------------------------------

export type DesktopSourceType = "tab" | "window" | "screen";

export interface DesktopSourceInfo {
	id: string;
	title: string;
	type: DesktopSourceType;
	/** Owning tab for tab/window sources; omitted for the screen source. */
	tabId?: number;
}

export interface DesktopSourceTabInput {
	tabId: number;
	title?: string;
	url?: string;
	active?: boolean;
}

const MAX_TITLE_LENGTH = 256;
const ALL_SOURCE_TYPES: readonly DesktopSourceType[] = ["tab", "window", "screen"];

function sanitizeRequestedTypes(requested: unknown): Set<DesktopSourceType> {
	try {
		const out = new Set<DesktopSourceType>();
		if (Array.isArray(requested)) {
			for (const entry of requested as readonly unknown[]) {
				if (entry === "tab" || entry === "window" || entry === "screen") out.add(entry);
			}
		}
		// Empty (or all-unknown) requests mean "all sources", mirroring the
		// empty-match-pattern convention elsewhere in this package.
		if (out.size === 0) {
			for (const type of ALL_SOURCE_TYPES) out.add(type);
		}
		return out;
	} catch {
		return new Set(ALL_SOURCE_TYPES);
	}
}

/**
 * Sanitizes the tab list, de-duplicates by tabId (first entry wins), and
 * stably partitions active tabs first so the current tab is the most
 * prominent pick in each group.
 */
function orderedDesktopTabs(tabs: unknown): DesktopSourceTabInput[] {
	try {
		if (!Array.isArray(tabs)) return [];
		const seen = new Set<number>();
		const valid: DesktopSourceTabInput[] = [];
		for (const entry of tabs as readonly unknown[]) {
			if (!isRecord(entry)) continue;
			const tabId = entry.tabId;
			if (
				typeof tabId !== "number" ||
				!Number.isInteger(tabId) ||
				tabId < -1 ||
				tabId > MAX_ENCODED_TAB_ID ||
				seen.has(tabId)
			) {
				continue;
			}
			seen.add(tabId);
			const tab: DesktopSourceTabInput = { tabId };
			if (typeof entry.title === "string") tab.title = entry.title;
			if (typeof entry.url === "string") tab.url = entry.url;
			if (entry.active === true) tab.active = true;
			valid.push(tab);
		}
		return [
			...valid.filter((tab) => tab.active === true),
			...valid.filter((tab) => tab.active !== true)
		];
	} catch {
		return [];
	}
}

function hostnameFromUrl(url: unknown): string {
	try {
		if (typeof url !== "string" || url.trim().length === 0) return "";
		return new URL(url.trim()).hostname;
	} catch {
		return "";
	}
}

/**
 * Display title for a tab source: the tab title when it has non-whitespace
 * content, else the hostname parsed from its URL, else `Tab <tabId>`.
 * Always capped at 256 chars.
 */
function titleForDesktopTab(tab: DesktopSourceTabInput): string {
	try {
		if (typeof tab.title === "string" && tab.title.trim().length > 0) {
			return tab.title.slice(0, MAX_TITLE_LENGTH);
		}
		const hostname = hostnameFromUrl(tab.url);
		if (hostname.length > 0) return hostname.slice(0, MAX_TITLE_LENGTH);
		return `Tab ${tab.tabId}`.slice(0, MAX_TITLE_LENGTH);
	} catch {
		return "Tab";
	}
}

/**
 * Enumerates desktop-capture sources for `chrome.desktopCapture`.
 *
 * `requested` values among `"tab"`, `"window"`, `"screen"` are honored and
 * unknown values ignored; an empty (or all-unknown) request yields all
 * three kinds. Output order is canonical regardless of request order:
 * tab sources first, then window sources, then the single screen source
 * last. Within the tab and window groups the active tab comes first
 * (stable for ties).
 *
 * Superfission windows are virtual tabs: there are no separate window
 * objects, so each tab produces both a `"tab"` source (kind `"tab"`) and a
 * `"window"` source (kind `"window"`) with the same title and tabId but
 * distinct ids. The screen source is a single
 * `{ id: encode(screen, -1), title: "Entire screen", type: "screen" }`
 * with no `tabId`. Titles are capped at 256 chars. Never throws.
 */
export function listDesktopSources(
	tabs: Array<{ tabId: number; title?: string; url?: string; active?: boolean }>,
	requested: readonly string[],
	now?: number
): DesktopSourceInfo[] {
	try {
		const kinds = sanitizeRequestedTypes(requested as unknown);
		const effectiveNow = sanitizeNow(now);
		const ordered = orderedDesktopTabs(tabs as unknown);
		const out: DesktopSourceInfo[] = [];
		if (kinds.has("tab")) {
			for (const tab of ordered) {
				out.push({
					id: encodeMediaStreamId({ tabId: tab.tabId, kind: "tab" }, effectiveNow),
					title: titleForDesktopTab(tab),
					type: "tab",
					tabId: tab.tabId
				});
			}
		}
		if (kinds.has("window")) {
			for (const tab of ordered) {
				out.push({
					id: encodeMediaStreamId({ tabId: tab.tabId, kind: "window" }, effectiveNow),
					title: titleForDesktopTab(tab),
					type: "window",
					tabId: tab.tabId
				});
			}
		}
		if (kinds.has("screen")) {
			out.push({
				id: encodeMediaStreamId({ tabId: -1, kind: "screen" }, effectiveNow),
				title: "Entire screen",
				type: "screen"
			});
		}
		return out;
	} catch {
		return [];
	}
}

// ---------------------------------------------------------------------------
// Capture planning
// ---------------------------------------------------------------------------

export interface MediaElementLike {
	tagName?: unknown;
	captureStream?: unknown;
	videoWidth?: unknown;
	videoHeight?: unknown;
	paused?: unknown;
	muted?: unknown;
	currentSrc?: unknown;
	src?: unknown;
}

export type CaptureMode = "element" | "canvas" | "synthetic" | "display";

export interface CapturePlan {
	mode: CaptureMode;
	/**
	 * Index of the `<video>` element to capture in element mode, or `-1`
	 * when no video element is targeted.
	 */
	videoTargetIndex: number;
	/** Index of the `<canvas>` to capture in canvas mode, or `-1`. */
	canvasIndex: number;
	/**
	 * Whether to attach an audio track. True only when `options.audio` is
	 * strictly `true` — audio is opt-in, mirroring
	 * `chrome.tabCapture.capture({ audio })`.
	 *
	 * `"display"` is part of the mode union for callers that resolve a
	 * display source through `getDisplayMedia` outside this module;
	 * {@link planCapture} never selects it because its snapshot carries no
	 * display information.
	 */
	useAudio: boolean;
}

function sanitizeCount(value: unknown): number {
	try {
		const num = finiteNumber(value);
		if (num === undefined || num <= 0) return 0;
		return Math.trunc(num);
	} catch {
		return 0;
	}
}

/**
 * Plans a capture from element counts alone. Heuristics, in order:
 *
 * 1. Any `<video>` (`videoCount > 0`): `"element"` mode targeting the
 *    first video (index 0). The snapshot carries no dimensions, so
 *    "largest" cannot be known here — element selection by size, if the
 *    host wants it, happens in {@link assembleTabMediaStream}'s scan.
 * 2. Else any `<canvas>`: `"canvas"` mode targeting the first canvas.
 * 3. Else `"synthetic"`: a blank pumped canvas (see assembly). A page with
 *    only `<audio>` elements (`mediaCount > 0`, no video/canvas) also
 *    lands here — audio alone provides no video track.
 *
 * `mediaCount` never selects the mode by itself; it only documents that
 * audio may be available. Audio is included only when `options.audio` is
 * strictly `true`. Never throws.
 */
export function planCapture(
	snapshot: { videoCount: number; canvasCount: number; mediaCount: number },
	options?: { audio?: boolean }
): CapturePlan {
	try {
		const snap: Record<string, unknown> = isRecord(snapshot as unknown)
			? (snapshot as unknown as Record<string, unknown>)
			: {};
		const useAudio = isRecord(options as unknown)
			? (options as unknown as Record<string, unknown>).audio === true
			: false;
		if (sanitizeCount(snap.videoCount) > 0) {
			return { mode: "element", videoTargetIndex: 0, canvasIndex: -1, useAudio };
		}
		if (sanitizeCount(snap.canvasCount) > 0) {
			return { mode: "canvas", videoTargetIndex: -1, canvasIndex: 0, useAudio };
		}
		return { mode: "synthetic", videoTargetIndex: -1, canvasIndex: -1, useAudio };
	} catch {
		return { mode: "synthetic", videoTargetIndex: -1, canvasIndex: -1, useAudio: false };
	}
}

// ---------------------------------------------------------------------------
// Stream assembly (structural DOM)
// ---------------------------------------------------------------------------

export interface AssembleEnv {
	document: { querySelectorAll(sel: string): ArrayLike<unknown> };
	window: {
		AudioContext?: unknown;
		webkitAudioContext?: unknown;
		MediaStream?: unknown;
		setInterval?: (callback: () => void, ms?: number, ...args: unknown[]) => unknown;
		clearInterval?: (handle?: unknown) => void;
	};
	createCanvas?: () => {
		getContext(kind: string): unknown;
		captureStream(fps?: number): unknown;
		width: number;
		height: number;
	};
	drawSyntheticFrame?: (ctx: unknown, canvas: unknown) => void;
	onSyntheticError?: (e: unknown) => void;
}

const DEFAULT_CAPTURE_FPS = 30;
const NO_CAPTURABLE_MEDIA_MESSAGE = "No capturable media in tab";

interface CallResult {
	ok: boolean;
	value: unknown;
	error: unknown;
}

function tryCallMethod(obj: unknown, prop: string, args: readonly unknown[]): CallResult {
	try {
		const record = asRecord(obj);
		const fn = record?.[prop];
		if (typeof fn !== "function") return { ok: false, value: undefined, error: undefined };
		return { ok: true, value: Reflect.apply(fn, obj, [...args]), error: undefined };
	} catch (error) {
		return { ok: false, value: undefined, error };
	}
}

function tryCallFunction(fn: unknown, thisArg: unknown, args: readonly unknown[]): CallResult {
	try {
		if (typeof fn !== "function") return { ok: false, value: undefined, error: undefined };
		return { ok: true, value: Reflect.apply(fn, thisArg, [...args]), error: undefined };
	} catch (error) {
		return { ok: false, value: undefined, error };
	}
}

function arrayLikeToArray(value: unknown): unknown[] {
	try {
		if (Array.isArray(value)) return [...value];
		const record = asRecord(value);
		const length = finiteNumber(record?.length);
		if (length === undefined || length < 0) return [];
		const count = Math.min(Math.trunc(length), 10000);
		const out: unknown[] = [];
		for (let i = 0; i < count; i += 1) {
			try {
				out.push(record?.[String(i)]);
			} catch {
				out.push(undefined);
			}
		}
		return out;
	} catch {
		return [];
	}
}

function dedupeObjects(values: readonly unknown[]): unknown[] {
	try {
		const out: unknown[] = [];
		for (const value of values) {
			if (isUsableObject(value) && !out.includes(value)) out.push(value);
		}
		return out;
	} catch {
		return [];
	}
}

function collectTracks(stream: unknown): unknown[] {
	try {
		if (!isUsableObject(stream)) return [];
		const viaGetTracks = tryCallMethod(stream, "getTracks", []);
		if (viaGetTracks.ok) return dedupeObjects(arrayLikeToArray(viaGetTracks.value));
		const merged: unknown[] = [];
		for (const prop of ["getVideoTracks", "getAudioTracks"] as const) {
			const result = tryCallMethod(stream, prop, []);
			if (result.ok) merged.push(...arrayLikeToArray(result.value));
		}
		return dedupeObjects(merged);
	} catch {
		return [];
	}
}

function trackKind(track: unknown): string | undefined {
	try {
		const kind = asRecord(track)?.kind;
		return typeof kind === "string" ? kind.toLowerCase() : undefined;
	} catch {
		return undefined;
	}
}

/** Tracks presumed to carry picture: kind `"video"`, or no declared kind. */
function videoTracksOf(stream: unknown): unknown[] {
	try {
		return collectTracks(stream).filter((track) => {
			const kind = trackKind(track);
			return kind === undefined || kind === "video";
		});
	} catch {
		return [];
	}
}

function firstAudioTrackOf(stream: unknown): unknown | null {
	try {
		if (!isUsableObject(stream)) return null;
		const viaGetAudioTracks = tryCallMethod(stream, "getAudioTracks", []);
		if (viaGetAudioTracks.ok) {
			const tracks = arrayLikeToArray(viaGetAudioTracks.value);
			const first = tracks.find((track) => isUsableObject(track));
			if (first !== undefined) return first;
		}
		const found = collectTracks(stream).find((track) => trackKind(track) === "audio");
		return found !== undefined ? found : null;
	} catch {
		return null;
	}
}

function hasCaptureStream(el: unknown): boolean {
	try {
		return typeof asRecord(el)?.captureStream === "function";
	} catch {
		return false;
	}
}

/**
 * Calls `el.captureStream(fps)` when an fps is given, falling back to a
 * no-argument call when the fps form throws; with no fps only the
 * no-argument form is tried. Returns null when the element has no
 * `captureStream`, every call throws, or the result is not an object.
 */
function captureStreamFromElement(el: unknown, fps?: number): unknown | null {
	try {
		const record = asRecord(el);
		const fn = record?.captureStream;
		if (typeof fn !== "function") return null;
		if (fps !== undefined) {
			const withFps = tryCallFunction(fn, el, [fps]);
			if (withFps.ok && isUsableObject(withFps.value)) return withFps.value;
			const withoutFps = tryCallFunction(fn, el, []);
			return withoutFps.ok && isUsableObject(withoutFps.value) ? withoutFps.value : null;
		}
		const plain = tryCallFunction(fn, el, []);
		return plain.ok && isUsableObject(plain.value) ? plain.value : null;
	} catch {
		return null;
	}
}

function queryAll(documentRecord: Record<string, unknown> | null, selector: string): unknown[] {
	try {
		if (documentRecord === null) return [];
		const result = tryCallMethod(documentRecord, "querySelectorAll", [selector]);
		return result.ok ? arrayLikeToArray(result.value) : [];
	} catch {
		return [];
	}
}

function notifySyntheticError(envRecord: Record<string, unknown>, error: unknown): void {
	try {
		const fn = envRecord.onSyntheticError;
		if (typeof fn === "function") Reflect.apply(fn, envRecord, [error]);
	} catch {
		// A throwing error handler must not break the pump or assembly.
	}
}

function stopTrack(track: unknown): void {
	try {
		const result = tryCallMethod(track, "stop", []);
		void result;
	} catch {
		// Per-track failures are swallowed so every track is attempted.
	}
}

/** Stops every track of `stream` (`getTracks()` when available, else the video/audio getters). Never throws. */
export function stopMediaTracks(stream: unknown): void {
	try {
		for (const track of collectTracks(stream)) stopTrack(track);
	} catch {
		// Never throws on garbage input.
	}
}

interface WebAudioAttempt {
	ctx: unknown | null;
	track: unknown | null;
}

/**
 * Tries to route a media element through a fresh `AudioContext` into a
 * `MediaStreamDestination` and return its audio track. Dedicated
 * `<audio>` elements are tried before `<video>` elements; each failure
 * (including the `InvalidStateError` from an element already captured by
 * another context) skips to the next element. The created context is
 * returned either way so the caller can close it on stop.
 */
function attemptWebAudioTrack(
	windowRecord: Record<string, unknown>,
	candidates: readonly unknown[]
): WebAudioAttempt {
	const failure: WebAudioAttempt = { ctx: null, track: null };
	try {
		const ctor =
			typeof windowRecord.AudioContext === "function"
				? windowRecord.AudioContext
				: typeof windowRecord.webkitAudioContext === "function"
					? windowRecord.webkitAudioContext
					: null;
		if (ctor === null) return failure;
		let ctx: unknown;
		try {
			ctx = Reflect.construct(ctor as (...args: unknown[]) => unknown, []);
		} catch {
			return failure;
		}
		if (!isUsableObject(ctx)) return failure;
		const attempt: WebAudioAttempt = { ctx, track: null };
		const destinationResult = tryCallMethod(ctx, "createMediaStreamDestination", []);
		if (!destinationResult.ok || !isUsableObject(destinationResult.value)) return attempt;
		const destination = destinationResult.value;
		const createSource = asRecord(ctx)?.createMediaElementSource;
		if (typeof createSource !== "function") return attempt;
		for (const el of dedupeObjects(candidates)) {
			try {
				const sourceResult = tryCallFunction(createSource, ctx, [el]);
				if (!sourceResult.ok || !isUsableObject(sourceResult.value)) continue;
				const connectResult = tryCallMethod(sourceResult.value, "connect", [destination]);
				if (!connectResult.ok) continue;
				const destStream = asRecord(destination)?.stream;
				// A media-stream destination carries audio only, so its first
				// track is the audio track even when it declares no `kind`.
				let track = firstAudioTrackOf(destStream);
				if (track === null) {
					const destTracks = collectTracks(destStream);
					track = destTracks.length > 0 ? (destTracks[0] ?? null) : null;
				}
				attempt.track = track;
				return attempt;
			} catch {
				continue;
			}
		}
		return attempt;
	} catch {
		return failure;
	}
}

/**
 * Audio fallback when WebAudio produced no track: an audio track already
 * present on the captured stream wins; otherwise the chosen video
 * element, then the other videos, then the `<audio>` elements are asked
 * for a fresh `captureStream()` and mined for an audio track.
 */
function findElementAudioTrack(
	sourceStream: unknown,
	sourceElement: unknown,
	videos: readonly unknown[],
	audios: readonly unknown[]
): { track: unknown; alreadyInStream: boolean } | null {
	try {
		const existing = firstAudioTrackOf(sourceStream);
		if (existing !== null) return { track: existing, alreadyInStream: true };
		const candidates = dedupeObjects([sourceElement, ...videos, ...audios]);
		for (const el of candidates) {
			if (!hasCaptureStream(el)) continue;
			const captured = captureStreamFromElement(el, undefined);
			if (captured === null) continue;
			// An <audio> element's capture carries audio only, so its first
			// track counts even when it declares no `kind`.
			let track = firstAudioTrackOf(captured);
			if (track === null && audios.includes(el)) {
				const capturedTracks = collectTracks(captured);
				track = capturedTracks.length > 0 ? (capturedTracks[0] ?? null) : null;
			}
			if (track !== null) {
				return { track, alreadyInStream: captured === sourceStream };
			}
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Assembles a capturable stream for one tab from a structural env.
 *
 * Video track priority:
 * 1. the first `<video>` with a callable `captureStream` (called with
 *    `fps` when given, falling back to a no-argument call on throw; a
 *    video whose capture throws or yields a non-object is skipped);
 * 2. else the first `<canvas>` with a callable `captureStream` (same
 *    calling convention);
 * 3. else a synthetic stream: `env.createCanvas()` is required (its
 *    absence throws `"No capturable media in tab"`), its
 *    `captureStream(fps ?? 30)` is used, and `env.window.setInterval`
 *    (or the global timer) pumps `drawSyntheticFrame(ctx, canvas)` every
 *    `1000 / fps` ms. Draw errors are reported to `onSyntheticError` and
 *    never break the pump; with no draw callback the interval simply
 *    ticks (a blank stream is still a valid stream). The canvas factory
 *    owns the canvas size — this module does not resize it.
 *
 * Audio (only when `opts.audio === true`): a WebAudio route is tried
 * first (`AudioContext`/`webkitAudioContext` → media-element source →
 * media-stream destination, per-element failures skipped). If that
 * yields no track, the captured stream's own audio track is kept, else
 * element `captureStream()` audio is mined as a fallback. A separate
 * audio track is combined with the video tracks via
 * `new window.MediaStream(tracks)` when that constructor is present
 * (used as-is, per contract), else via `addTrack` on the source stream;
 * if neither works the video stream is returned without audio. When no
 * separate track is needed the source stream object itself is returned.
 *
 * The returned `stop()` is idempotent: it clears the synthetic pump,
 * closes the audio context, and stops only the tracks assembled here.
 * `captureStream()` tracks are independent of the page elements, so
 * stopping them does not stop element playback.
 *
 * Throws `Error("No capturable media in tab")` when no video, canvas, or
 * synthetic stream can be obtained.
 */
export async function assembleTabMediaStream(
	env: AssembleEnv,
	opts: { audio?: boolean; fps?: number }
): Promise<{ stream: unknown; stop: () => void }> {
	const envRecord: Record<string, unknown> = asRecord(env as unknown) ?? {};
	const documentRecord = asRecord(envRecord.document);
	const windowRecord: Record<string, unknown> = asRecord(envRecord.window) ?? {};
	const optsRecord = asRecord(opts as unknown);
	const wantAudio = optsRecord?.audio === true;
	const fpsValue = finiteNumber(optsRecord?.fps);
	const fps = fpsValue !== undefined && fpsValue > 0 ? fpsValue : undefined;
	const effectiveFps = fps ?? DEFAULT_CAPTURE_FPS;

	const videos = queryAll(documentRecord, "video");
	const canvases = queryAll(documentRecord, "canvas");
	const audios = queryAll(documentRecord, "audio");

	let sourceStream: unknown | null = null;
	let sourceElement: unknown | null = null;

	for (const video of videos) {
		if (!hasCaptureStream(video)) continue;
		const captured = captureStreamFromElement(video, fps);
		if (captured !== null) {
			sourceStream = captured;
			sourceElement = video;
			break;
		}
	}

	if (sourceStream === null) {
		for (const canvas of canvases) {
			if (!hasCaptureStream(canvas)) continue;
			const captured = captureStreamFromElement(canvas, fps);
			if (captured !== null) {
				sourceStream = captured;
				sourceElement = canvas;
				break;
			}
		}
	}

	let intervalHandle: unknown = undefined;
	let intervalActive = false;
	let syntheticCanvas: unknown = null;
	let syntheticCtx: unknown = null;

	if (sourceStream === null) {
		const createCanvas = envRecord.createCanvas;
		if (typeof createCanvas !== "function") {
			throw new Error(NO_CAPTURABLE_MEDIA_MESSAGE);
		}
		let canvas: unknown;
		try {
			canvas = Reflect.apply(createCanvas, envRecord, []);
		} catch {
			throw new Error(NO_CAPTURABLE_MEDIA_MESSAGE);
		}
		if (!isUsableObject(canvas)) throw new Error(NO_CAPTURABLE_MEDIA_MESSAGE);
		syntheticCanvas = canvas;
		sourceElement = canvas;

		const ctxResult = tryCallMethod(canvas, "getContext", ["2d"]);
		if (ctxResult.ok) {
			syntheticCtx = ctxResult.value;
		} else {
			notifySyntheticError(envRecord, ctxResult.error);
		}

		const captured = captureStreamFromElement(canvas, effectiveFps);
		if (captured === null) throw new Error(NO_CAPTURABLE_MEDIA_MESSAGE);
		sourceStream = captured;

		const intervalFn =
			typeof windowRecord.setInterval === "function"
				? windowRecord.setInterval
				: typeof (globalThis as Record<string, unknown>).setInterval === "function"
					? (globalThis as Record<string, unknown>).setInterval
					: null;
		if (intervalFn !== null && typeof intervalFn === "function") {
			const drawFrame = envRecord.drawSyntheticFrame;
			const pump = (): void => {
				try {
					if (typeof drawFrame === "function") {
						Reflect.apply(drawFrame, envRecord, [syntheticCtx, syntheticCanvas]);
					}
				} catch (error) {
					notifySyntheticError(envRecord, error);
				}
			};
			const started = tryCallFunction(intervalFn, windowRecord, [
				pump,
				1000 / effectiveFps
			]);
			if (started.ok) {
				intervalHandle = started.value;
				intervalActive = true;
			} else {
				notifySyntheticError(envRecord, started.error);
			}
		}
	}

	if (sourceStream === null) throw new Error(NO_CAPTURABLE_MEDIA_MESSAGE);

	// --- Audio -------------------------------------------------------------
	let audioCtx: unknown = null;
	let extraAudioTrack: unknown = null;
	if (wantAudio) {
		const webAudio = attemptWebAudioTrack(windowRecord, [...audios, ...videos]);
		audioCtx = webAudio.ctx;
		if (webAudio.track !== null) {
			extraAudioTrack = webAudio.track;
		} else {
			const fallback = findElementAudioTrack(sourceStream, sourceElement, videos, audios);
			if (fallback !== null && !fallback.alreadyInStream) {
				extraAudioTrack = fallback.track;
			}
		}
	}

	// --- Combine -----------------------------------------------------------
	let finalStream: unknown = sourceStream;
	if (
		extraAudioTrack !== null &&
		!collectTracks(sourceStream).includes(extraAudioTrack)
	) {
		const tracks = dedupeObjects([...videoTracksOf(sourceStream), extraAudioTrack]);
		let combined: unknown = null;
		const mediaStreamCtor = windowRecord.MediaStream;
		if (typeof mediaStreamCtor === "function") {
			try {
				const constructed = Reflect.construct(
					mediaStreamCtor as (...args: unknown[]) => unknown,
					[tracks]
				);
				if (isUsableObject(constructed)) combined = constructed;
			} catch {
				combined = null;
			}
		}
		if (combined === null) {
			const added = tryCallMethod(sourceStream, "addTrack", [extraAudioTrack]);
			combined = added.ok ? sourceStream : sourceStream;
		}
		finalStream = combined;
	}

	const ownedTracks = dedupeObjects([
		...collectTracks(sourceStream),
		...collectTracks(finalStream),
		...(extraAudioTrack !== null ? [extraAudioTrack] : [])
	]);

	let stopped = false;
	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		if (intervalActive) {
			intervalActive = false;
			try {
				const clearFn =
					typeof windowRecord.clearInterval === "function"
						? windowRecord.clearInterval
						: typeof (globalThis as Record<string, unknown>).clearInterval === "function"
							? (globalThis as Record<string, unknown>).clearInterval
							: null;
				if (clearFn !== null && typeof clearFn === "function") {
					Reflect.apply(clearFn, windowRecord, [intervalHandle]);
				}
			} catch {
				// Clearing the pump must not prevent track teardown.
			}
		}
		if (audioCtx !== null) {
			try {
				const closeResult = tryCallMethod(audioCtx, "close", []);
				const maybePromise = closeResult.value as { catch?: unknown } | null;
				if (maybePromise && typeof maybePromise.catch === "function") {
					Reflect.apply(maybePromise.catch, maybePromise, [() => undefined]);
				}
			} catch {
				// Closing the context must not prevent track teardown.
			}
		}
		for (const track of ownedTracks) stopTrack(track);
	};

	return { stream: finalStream, stop };
}
