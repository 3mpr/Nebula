/**
 * Pure host-side `chrome.runtime.connectNative` emulation core: a native
 * host registry, the native-messaging wire framing helpers, two injectable
 * transports (a WebSocket daemon bridge and a WebAssembly worker bridge),
 * and the `Port` session machine that ties a transport to extension
 * listeners. The host wires a real `WebSocket` / `Worker` (or fakes, in
 * tests) into the transport factories; this module owns no sockets,
 * workers, or extension state of its own.
 *
 * Wire format (both transports, and the real Chrome native messaging
 * protocol): a `uint32` little-endian byte length followed by that many
 * UTF-8 bytes of JSON. See {@link encodeNativeFrame} /
 * {@link decodeNativeFrames}.
 *
 * WebAssembly ABI, honestly: a WASM native host must be a WASI *command*
 * (`_start`) speaking length-prefixed JSON on stdin/stdout. The worker
 * bridge ({@link buildWasmWorkerSource}) implements a browser subset of
 * `wasi_snapshot_preview1` only — stdio fds 0/1/2, zero args/environment,
 * no filesystem or directory preopens (`fd_prestat_*` returns `EBADF`),
 * and a generated `0`-returning stub for any other import. There is no
 * filesystem, network, or clock beyond `Date.now()` available to the
 * guest. Stdin is delivered by the parent posting
 * `{ type: "stdin", data }` frames that the worker copies into a
 * `SharedArrayBuffer` ring; that copy happens when the worker's event
 * loop is free (before/during module fetch and between commands), so a
 * guest blocked in `fd_read` waiting for *future* input depends on input
 * already copied into the ring — one-shot or preload-then-run hosts are
 * the supported shape, and interactive hosts should not block in
 * `fd_read` for a later message within a single command.
 *
 * Session state: a {@link NativePortSession} starts `"connecting"` and
 * becomes `"open"` when its transport signals `onOpen`, or — for
 * transports with no open signal — on the microtask after the factory
 * returns a transport (Chrome fires `onConnect` for the port at that
 * point; a still-connecting WebSocket or worker queues internally).
 * `connect()` therefore returns while the session may still read
 * `"connecting"`. Messages posted while connecting are queued (cap 100)
 * and flushed in order on open.
 *
 * Every registry/framing entry point sanitizes unknown input and never
 * throws on garbage, matching `webRequest.ts`. The session/transport
 * surface throws only where documented (`postMessage` after close, and
 * `TypeError` for non-JSON-serializable values, like Chrome).
 */

export interface NativeHostRegistration {
	application: string;
	wsUrl?: string;
	wasmUrl?: string;
}

const MAX_REGISTRY_ENTRIES = 50;
const MAX_REGISTRY_URL_LENGTH = 2048;
const APPLICATION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const ALLOWED_REGISTRY_PROTOCOLS: ReadonlySet<string> = new Set([
	"http:",
	"https:",
	"ws:",
	"wss:"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlChars(value: string): boolean {
	return /[\u0000-\u001f\u007f]/.test(value);
}

/**
 * Sanitizes one registry URL: a string of at most 2048 chars, free of
 * whitespace/control characters, parseable as `http:`/`https:`/`ws:`/
 * `wss:` with a non-empty host and no username/password. Returns the
 * trimmed URL, or `undefined` when invalid.
 */
function sanitizeNativeUrl(value: unknown): string | undefined {
	try {
		if (typeof value !== "string") return undefined;
		const url = value.trim();
		if (url.length === 0 || url.length > MAX_REGISTRY_URL_LENGTH) return undefined;
		if (/\s/.test(url) || hasControlChars(url)) return undefined;
		const parsed = new URL(url);
		if (!ALLOWED_REGISTRY_PROTOCOLS.has(parsed.protocol)) return undefined;
		if (parsed.username.length > 0 || parsed.password.length > 0) return undefined;
		if (parsed.hostname.length === 0) return undefined;
		return url;
	} catch {
		return undefined;
	}
}

/**
 * Sanitizes unknown input into native host registrations. An entry is
 * kept only when `application` (trimmed) matches
 * `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/`, exactly one of `wsUrl` /
 * `wasmUrl` is a non-empty string (both or neither skips the entry), and
 * that URL passes {@link sanitizeNativeUrl}. Duplicates by application
 * keep the first *accepted* entry; at most 50 entries survive, in input
 * order. Non-array input yields `[]`. Never throws.
 */
export function parseNativeHostRegistry(raw: unknown): NativeHostRegistration[] {
	const out: NativeHostRegistration[] = [];
	try {
		if (!Array.isArray(raw)) return out;
		const seen = new Set<string>();
		for (const entry of raw as readonly unknown[]) {
			if (out.length >= MAX_REGISTRY_ENTRIES) break;
			if (!isRecord(entry)) continue;
			if (typeof entry.application !== "string") continue;
			const application = entry.application.trim();
			if (!APPLICATION_PATTERN.test(application) || seen.has(application)) continue;
			const hasWsUrl = typeof entry.wsUrl === "string" && entry.wsUrl.trim().length > 0;
			const hasWasmUrl =
				typeof entry.wasmUrl === "string" && entry.wasmUrl.trim().length > 0;
			if (hasWsUrl === hasWasmUrl) continue;
			const url = sanitizeNativeUrl(hasWsUrl ? entry.wsUrl : entry.wasmUrl);
			if (url === undefined) continue;
			seen.add(application);
			out.push(hasWsUrl ? { application, wsUrl: url } : { application, wasmUrl: url });
		}
		return out;
	} catch {
		return out;
	}
}

/**
 * Serializes registrations for storage: the sanitized registry (see
 * {@link parseNativeHostRegistry}) as JSON. Never throws; garbage input
 * serializes to `"[]"`.
 */
export function serializeNativeHostRegistry(regs: unknown): string {
	try {
		return JSON.stringify(parseNativeHostRegistry(regs));
	} catch {
		return "[]";
	}
}

const MAX_NATIVE_FRAME_BYTES = 64 * 1024 * 1024;

type TextEncoderCtor = new () => { encode(input: string): Uint8Array };
type TextDecoderCtor = new (
	encoding?: string,
	options?: { fatal?: boolean }
) => { decode(input: Uint8Array): string };

function textEncoderCtor(): TextEncoderCtor | undefined {
	try {
		const ctor = (globalThis as { TextEncoder?: unknown }).TextEncoder;
		return typeof ctor === "function" ? (ctor as TextEncoderCtor) : undefined;
	} catch {
		return undefined;
	}
}

function textDecoderCtor(): TextDecoderCtor | undefined {
	try {
		const ctor = (globalThis as { TextDecoder?: unknown }).TextDecoder;
		return typeof ctor === "function" ? (ctor as TextDecoderCtor) : undefined;
	} catch {
		return undefined;
	}
}

function encodeUtf8(text: string): Uint8Array {
	const ctor = textEncoderCtor();
	if (ctor !== undefined) return new ctor().encode(text);
	const percent = encodeURIComponent(text);
	const bytes: number[] = [];
	for (let i = 0; i < percent.length; i += 1) {
		if (percent.charAt(i) === "%") {
			bytes.push(Number.parseInt(percent.slice(i + 1, i + 3), 16));
			i += 2;
		} else {
			bytes.push(percent.charCodeAt(i));
		}
	}
	return Uint8Array.from(bytes);
}

function decodeUtf8(bytes: Uint8Array): string {
	const ctor = textDecoderCtor();
	if (ctor !== undefined) return new ctor("utf-8", { fatal: true }).decode(bytes);
	let percent = "";
	for (const byte of bytes) {
		percent += `%${byte.toString(16).padStart(2, "0")}`;
	}
	return decodeURIComponent(percent);
}

function utf8ByteLength(text: string): number {
	try {
		const ctor = textEncoderCtor();
		if (ctor !== undefined) return new ctor().encode(text).length;
	} catch {
		// Fall through to the estimate below.
	}
	return text.length * 2;
}

/**
 * Encodes one native messaging frame: `uint32` little-endian UTF-8 byte
 * length + the UTF-8 bytes of `text`. A non-string runtime value is
 * coerced (`null`/`undefined` become `""`). Never throws.
 */
export function encodeNativeFrame(text: string): Uint8Array {
	try {
		const str = typeof text === "string" ? text : String(text ?? "");
		const body = encodeUtf8(str);
		const out = new Uint8Array(4 + body.length);
		new DataView(out.buffer).setUint32(0, body.length, true);
		out.set(body, 4);
		return out;
	} catch {
		return new Uint8Array(4);
	}
}

/**
 * Decodes every complete native messaging frame in `bytes`, returning the
 * decoded texts and the unconsumed tail as `rest` (a partial header or
 * body is preserved verbatim in `rest` for the next chunk). A declared
 * length over 64 MiB yields `error: "Native message too large"`; invalid
 * UTF-8 yields `error: "Invalid native message encoding"`. On error the
 * messages decoded before the failure are kept and `rest` is empty (the
 * stream cannot be resynchronized). Never throws.
 */
export function decodeNativeFrames(bytes: Uint8Array): {
	messages: string[];
	rest: Uint8Array;
	error?: string;
} {
	const messages: string[] = [];
	try {
		const input: unknown = bytes;
		let buf: Uint8Array;
		if (input instanceof Uint8Array) {
			buf = input;
		} else if (input instanceof ArrayBuffer) {
			buf = new Uint8Array(input);
		} else if (ArrayBuffer.isView(input)) {
			buf = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
		} else {
			return { messages, rest: new Uint8Array(0), error: "Invalid native message frame" };
		}
		let offset = 0;
		while (buf.length - offset >= 4) {
			const length = new DataView(
				buf.buffer,
				buf.byteOffset + offset,
				4
			).getUint32(0, true);
			if (length > MAX_NATIVE_FRAME_BYTES) {
				return { messages, rest: new Uint8Array(0), error: "Native message too large" };
			}
			if (buf.length - offset < 4 + length) break;
			const body = buf.subarray(offset + 4, offset + 4 + length);
			try {
				messages.push(decodeUtf8(body));
			} catch {
				return {
					messages,
					rest: new Uint8Array(0),
					error: "Invalid native message encoding"
				};
			}
			offset += 4 + length;
		}
		return { messages, rest: buf.slice(offset) };
	} catch {
		return { messages, rest: new Uint8Array(0), error: "Invalid native message frame" };
	}
}

/** Structural `WebSocket` surface the WebSocket transport needs. */
export interface NativeSocketLike {
	send(data: string | ArrayBuffer | Uint8Array): void;
	close(): void;
	onopen: null | (() => void);
	onmessage: null | ((e: { data: unknown }) => void);
	onerror: null | ((e: unknown) => void);
	onclose: null | ((e: unknown) => void);
}

/** Structural `Worker` surface the WASM transport needs. */
export interface NativeWorkerLike {
	postMessage(msg: unknown): void;
	terminate?(): void;
	onmessage: null | ((e: { data: unknown }) => void);
	onerror: null | ((e: unknown) => void);
}

export interface NativeTransportHandlers {
	/** Optional: fired when the underlying socket opens / the worker is ready. */
	onOpen?: () => void;
	onMessage(text: string): void;
	onClose(error?: string): void;
}

export interface NativeTransport {
	send(text: string): void;
	close(): void;
}

export type NativeTransportFactory = (
	reg: NativeHostRegistration,
	handlers: NativeTransportHandlers
) => NativeTransport;

function errorMessage(error: unknown, fallback: string): string {
	return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

function queueMicrotaskSafe(callback: () => void): void {
	try {
		if (typeof queueMicrotask === "function") {
			queueMicrotask(callback);
			return;
		}
	} catch {
		// Fall through to a promise tick.
	}
	try {
		void Promise.resolve().then(callback);
	} catch {
		try {
			callback();
		} catch {
			// Never throws.
		}
	}
}

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
	if (left.length === 0) return right.slice();
	if (right.length === 0) return left.slice();
	const out = new Uint8Array(left.length + right.length);
	out.set(left, 0);
	out.set(right, left.length);
	return out;
}

function bytesFromUnknown(data: unknown): Uint8Array | null {
	try {
		if (data instanceof Uint8Array) return data.slice();
		if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
		if (ArrayBuffer.isView(data)) {
			const buffer = data.buffer.slice(
				data.byteOffset,
				data.byteOffset + data.byteLength
			) as ArrayBuffer;
			return new Uint8Array(buffer);
		}
	} catch {
		return null;
	}
	return null;
}

const NATIVE_HOST_CLOSED = "Native host connection closed";

function defaultSocketFactory(url: string): NativeSocketLike {
	const ctor = (
		globalThis as { WebSocket?: unknown }
	).WebSocket as (new (url: string) => NativeSocketLike) | undefined;
	if (typeof ctor !== "function") throw new Error("WebSocket is not available");
	return new ctor(url);
}

/**
 * Normalizes a registry WebSocket URL for the daemon bridge: `https:` to
 * `wss:`, `http:` to `ws:`, and sets the `application` query parameter
 * (via `URLSearchParams.set`, so an existing value is replaced) for
 * daemon-side routing to the named native host.
 */
function normalizeNativeWsUrl(raw: string, application: string): string | null {
	try {
		const url = new URL(raw.trim());
		if (url.protocol === "https:") url.protocol = "wss:";
		else if (url.protocol === "http:") url.protocol = "ws:";
		else if (url.protocol !== "ws:" && url.protocol !== "wss:") return null;
		url.searchParams.set("application", application);
		return url.toString();
	} catch {
		return null;
	}
}

/**
 * WebSocket-daemon transport factory. `socketFactory` defaults to the
 * global `WebSocket`; tests inject a fake. Outbound strings sent before
 * the socket opens are queued by the transport and flushed in order on
 * `onopen` (a real `WebSocket` throws on `send` while CONNECTING).
 * Inbound strings go straight to `handlers.onMessage`; inbound
 * `ArrayBuffer`/views/`Blob`s are treated as length-prefixed frames,
 * accumulated across chunks (`rest` preserved) and each decoded message
 * delivered in order — a decode error closes with that error. Socket
 * error/close closes with `"Native host connection closed"`. `close()`
 * is idempotent, closes the socket, and reports the close exactly once.
 */
export function createWebSocketTransport(
	socketFactory?: (url: string) => NativeSocketLike
): NativeTransportFactory {
	return (reg, handlers) => {
		let socket: NativeSocketLike | null = null;
		let opened = false;
		let notified = false;
		let locallyClosed = false;
		let rest: Uint8Array = new Uint8Array(0);
		const queue: string[] = [];

		const isDone = (): boolean => notified || locallyClosed;
		const notifyClose = (error?: string): void => {
			if (isDone()) return;
			notified = true;
			queue.length = 0;
			handlers.onClose(error);
		};
		const failAsync = (): void => {
			queueMicrotaskSafe(() => notifyClose(NATIVE_HOST_CLOSED));
		};

		const transport: NativeTransport = {
			send(text: string): void {
				if (isDone()) return;
				if (socket === null || !opened) {
					queue.push(text);
					return;
				}
				try {
					socket.send(text);
				} catch {
					notifyClose(NATIVE_HOST_CLOSED);
				}
			},
			close(): void {
				if (locallyClosed) return;
				locallyClosed = true;
				queue.length = 0;
				try {
					socket?.close();
				} catch {
					// Closing is best-effort.
				}
				if (!notified) {
					notified = true;
					handlers.onClose(NATIVE_HOST_CLOSED);
				}
			}
		};

		const rawUrl = isRecord(reg as unknown) ? reg.wsUrl : undefined;
		if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
			failAsync();
			return transport;
		}
		const url = normalizeNativeWsUrl(rawUrl, reg.application);
		if (url === null) {
			failAsync();
			return transport;
		}
		try {
			socket = socketFactory !== undefined ? socketFactory(url) : defaultSocketFactory(url);
		} catch {
			failAsync();
			return transport;
		}
		if (
			socket === null ||
			typeof socket.send !== "function" ||
			typeof socket.close !== "function"
		) {
			failAsync();
			return transport;
		}
		try {
			(socket as unknown as Record<string, unknown>).binaryType = "arraybuffer";
		} catch {
			// Binary framing still works via Blob handling below.
		}

		const handleData = (data: unknown): void => {
			if (isDone()) return;
			if (typeof data === "string") {
				handlers.onMessage(data);
				return;
			}
			const chunk = bytesFromUnknown(data);
			if (chunk !== null) {
				const decoded = decodeNativeFrames(concatBytes(rest, chunk));
				rest = decoded.rest;
				if (decoded.error !== undefined) {
					notifyClose(decoded.error);
					return;
				}
				for (const message of decoded.messages) {
					if (isDone()) return;
					handlers.onMessage(message);
				}
				return;
			}
			if (
				data !== null &&
				typeof data === "object" &&
				typeof (data as { arrayBuffer?: unknown }).arrayBuffer === "function"
			) {
				try {
					const promise = (data as { arrayBuffer: () => Promise<unknown> }).arrayBuffer();
					void Promise.resolve(promise).then(
						(buffer) => handleData(buffer),
						() => notifyClose(NATIVE_HOST_CLOSED)
					);
				} catch {
					notifyClose(NATIVE_HOST_CLOSED);
				}
			}
		};

		socket.onopen = (): void => {
			if (isDone() || opened) return;
			opened = true;
			try {
				handlers.onOpen?.();
			} catch {
				// A throwing onOpen must not strand the queued sends.
			}
			while (queue.length > 0 && socket !== null && !isDone()) {
				const text = queue.shift() as string;
				try {
					socket.send(text);
				} catch {
					notifyClose(NATIVE_HOST_CLOSED);
					break;
				}
			}
		};
		socket.onmessage = (event: { data: unknown }): void => {
			handleData(event?.data);
		};
		socket.onerror = (): void => {
			notifyClose(NATIVE_HOST_CLOSED);
		};
		socket.onclose = (): void => {
			notifyClose(NATIVE_HOST_CLOSED);
		};
		return transport;
	};
}

/**
 * The WASM worker script for {@link createWasmTransport}, as a plain JS
 * string (no imports, no template literals). Protocol with the parent:
 * in `{type:"start", wasmUrl, sab}`, `{type:"stdin", data:ArrayBuffer}`,
 * `{type:"eof"}`, `{type:"wasmBytes", data:ArrayBuffer}` (optional
 * parent prefetch, preferred when it lands before instantiation);
 * out `{type:"ready"}`, `{type:"frame", data:ArrayBuffer}` (complete
 * length-prefixed frames from guest stdout), `{type:"stderr", data}`,
 * `{type:"exit", code}`, `{type:"error", message}`.
 *
 * The stdin ring is the passed `SharedArrayBuffer`: a 16-byte `Int32Array`
 * header `[writePos, readPos, eof, 0]` followed by ring bytes.
 * `fd_read` blocks on `Atomics.wait(header, 0, writePos)` while the ring
 * is empty and EOF is unset (see the module header for the scheduling
 * caveat). Guest modules without a `SharedArrayBuffer` still work with a
 * private `ArrayBuffer` ring when `Atomics.wait` is unavailable: reads
 * then return what is buffered instead of blocking.
 */
export function buildWasmWorkerSource(): string {
	return `
"use strict";
var HEADER_BYTES = 16;
var header = null;
var ring = null;
var capacity = 0;
var eofFlag = false;
var memory = null;
var pendingWasmBytes = null;
var outBytes = new Uint8Array(0);
function setupRing(buffer) {
	var sab = null;
	try {
		if (buffer && buffer.byteLength >= HEADER_BYTES) sab = buffer;
	} catch (e) { sab = null; }
	if (!sab) sab = new ArrayBuffer(HEADER_BYTES + 65536);
	header = new Int32Array(sab, 0, 4);
	ring = new Uint8Array(sab, HEADER_BYTES);
	capacity = ring.length;
}
function copyToRing(bytes) {
	if (!header || !ring || capacity === 0) return;
	var writePos = Atomics.load(header, 0);
	var readPos = Atomics.load(header, 1);
	for (var i = 0; i < bytes.length; i++) {
		if (writePos - readPos >= capacity) readPos += 1;
		ring[writePos % capacity] = bytes[i];
		writePos += 1;
	}
	Atomics.store(header, 0, writePos);
	Atomics.store(header, 1, readPos);
	try { Atomics.notify(header, 0); } catch (e) {}
}
function flushFrames() {
	while (outBytes.length >= 4) {
		var len = new DataView(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength).getUint32(0, true);
		if (len > 67108864) {
			self.postMessage({ type: "error", message: "Native message too large" });
			outBytes = new Uint8Array(0);
			return;
		}
		if (outBytes.length < 4 + len) return;
		var frame = outBytes.slice(0, 4 + len);
		outBytes = outBytes.slice(4 + len);
		self.postMessage({ type: "frame", data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) });
	}
}
function appendOut(bytes) {
	var next = new Uint8Array(outBytes.length + bytes.length);
	next.set(outBytes, 0);
	next.set(bytes, outBytes.length);
	outBytes = next;
	flushFrames();
}
function memU8(ptr, len) { return new Uint8Array(memory.buffer, ptr, len); }
function writeU32(ptr, val) { new DataView(memory.buffer).setUint32(ptr, val >>> 0, true); }
function writeU64(ptr, val) { new DataView(memory.buffer).setBigUint64(ptr, BigInt(val), true); }
function readIovs(iovs, iovsLen) {
	var parts = [];
	var total = 0;
	for (var i = 0; i < iovsLen; i++) {
		var view = new DataView(memory.buffer);
		var base = view.getUint32(iovs + i * 8, true);
		var len = view.getUint32(iovs + i * 8 + 4, true);
		parts.push({ base: base, len: len });
		total += len;
	}
	return { parts: parts, total: total };
}
function fd_read(fd, iovs, iovsLen, nreadPtr) {
	if (fd !== 0) return 8;
	if (!memory) return 8;
	var gathered = readIovs(iovs, iovsLen);
	var total = 0;
	var eofSeen = false;
	for (var p = 0; p < gathered.parts.length && !eofSeen; p++) {
		var part = gathered.parts[p];
		var offset = 0;
		while (offset < part.len) {
			var readPos = header ? Atomics.load(header, 1) : 0;
			var writePos = header ? Atomics.load(header, 0) : 0;
			var isEof = header ? Atomics.load(header, 2) !== 0 : eofFlag;
			if (readPos < writePos && capacity > 0) {
				var n = Math.min(part.len - offset, writePos - readPos);
				var dest = memU8(part.base + offset, n);
				for (var j = 0; j < n; j++) dest[j] = ring[(readPos + j) % capacity];
				Atomics.store(header, 1, readPos + n);
				total += n;
				offset += n;
			} else if (isEof) {
				eofSeen = true;
				break;
			} else {
				try {
					Atomics.wait(header, 0, writePos);
				} catch (e) {
					eofSeen = true;
					break;
				}
			}
		}
		if (eofSeen && offset < part.len) break;
	}
	writeU32(nreadPtr, total);
	return 0;
}
function fd_write(fd, iovs, iovsLen, nwrittenPtr) {
	if (fd !== 1 && fd !== 2) return 8;
	if (!memory) return 8;
	var gathered = readIovs(iovs, iovsLen);
	var all = new Uint8Array(gathered.total);
	var offset = 0;
	for (var p = 0; p < gathered.parts.length; p++) {
		var part = gathered.parts[p];
		all.set(memU8(part.base, part.len).slice(), offset);
		offset += part.len;
	}
	if (fd === 1) {
		appendOut(all);
	} else if (all.length > 0) {
		self.postMessage({ type: "stderr", data: all.buffer.slice(all.byteOffset, all.byteOffset + all.byteLength) });
	}
	writeU32(nwrittenPtr, gathered.total);
	return 0;
}
function clock_time_get(clockId, precision, resultPtr) {
	if (!memory) return 8;
	try {
		new DataView(memory.buffer).setBigUint64(resultPtr, BigInt(Date.now()) * 1000000n, true);
	} catch (e) { return 8; }
	return 0;
}
function random_get(bufPtr, len) {
	if (!memory) return 8;
	if (len > 0) crypto.getRandomValues(memU8(bufPtr, len));
	return 0;
}
function fd_fdstat_get(fd, bufPtr) {
	if (fd > 2) return 8;
	if (memory) memU8(bufPtr, 24).fill(0);
	return 0;
}
function proc_exit(code) {
	self.postMessage({ type: "exit", code: code });
	var err = new Error("WASI proc_exit " + code);
	err.code = code;
	err.wasiExit = true;
	throw err;
}
function zeroSizes(aPtr, bPtr) {
	if (memory) { writeU32(aPtr, 0); writeU32(bPtr, 0); }
	return 0;
}
var wasi = {
	fd_read: fd_read,
	fd_write: fd_write,
	fd_close: function (fd) { return fd === 0 || fd === 1 || fd === 2 ? 0 : 8; },
	fd_seek: function (fd, offset, whence, newOffsetPtr) {
		if (fd > 2) return 8;
		if (memory) writeU64(newOffsetPtr, 0n);
		return 0;
	},
	fd_fdstat_get: fd_fdstat_get,
	fd_prestat_get: function (fd, bufPtr) { return 8; },
	fd_prestat_dir_name: function (fd, pathPtr, len) { return 8; },
	args_sizes_get: function (argcPtr, argvBufSizePtr) { return zeroSizes(argcPtr, argvBufSizePtr); },
	args_get: function (argvPtr, argvBufPtr) { return 0; },
	environ_sizes_get: function (countPtr, sizePtr) { return zeroSizes(countPtr, sizePtr); },
	environ_get: function (environPtr, environBufPtr) { return 0; },
	proc_exit: proc_exit,
	clock_time_get: clock_time_get,
	random_get: random_get,
	sched_yield: function () { return 0; }
};
var wasiProxy = new Proxy(wasi, {
	get: function (target, prop) {
		if (prop in target) return target[prop];
		if (typeof prop === "string") return function () { return 0; };
		return undefined;
	}
});
async function startWasm(msg) {
	try {
		var bytes = pendingWasmBytes;
		if (!bytes) {
			var res = await fetch(msg.wasmUrl);
			if (!res.ok) throw new Error("Failed to fetch native host WebAssembly (" + res.status + ")");
			bytes = await res.arrayBuffer();
			if (pendingWasmBytes) bytes = pendingWasmBytes;
		}
		var result = await WebAssembly.instantiate(bytes, { wasi_snapshot_preview1: wasiProxy });
		var instance = result.instance || result;
		memory = instance.exports.memory || memory;
		self.postMessage({ type: "ready" });
		if (typeof instance.exports._start === "function") {
			instance.exports._start();
		} else if (typeof instance.exports._initialize === "function") {
			instance.exports._initialize();
		}
	} catch (err) {
		if (err && err.wasiExit) return;
		self.postMessage({ type: "error", message: err && err.message ? String(err.message) : String(err) });
	}
}
setupRing(null);
self.onmessage = function (e) {
	var msg = (e && e.data) || {};
	if (msg.type === "start") {
		setupRing(msg.sab);
		startWasm(msg);
	} else if (msg.type === "stdin") {
		if (msg.data) {
			try { copyToRing(new Uint8Array(msg.data)); } catch (err) {}
		}
	} else if (msg.type === "wasmBytes") {
		if (msg.data) {
			try { pendingWasmBytes = msg.data instanceof ArrayBuffer ? msg.data : new Uint8Array(msg.data).buffer; } catch (err) {}
		}
	} else if (msg.type === "eof") {
		eofFlag = true;
		if (header) {
			Atomics.store(header, 2, 1);
			try { Atomics.notify(header, 0); } catch (err) {}
		}
	}
};
`;
}

export interface NativeWasmTransportDeps {
	/**
	 * Optional parent-side prefetch of the module: when supplied, the
	 * parent fetches `wasmUrl` alongside the start handshake and forwards
	 * the bytes as `{type:"wasmBytes"}` (best-effort — the worker still
	 * fetches `wasmUrl` itself when no bytes have landed). When omitted
	 * the worker fetches directly.
	 */
	fetchArrayBuffer?: (url: string) => Promise<ArrayBuffer>;
	createWorker: (source: string) => NativeWorkerLike;
	/**
	 * Total `SharedArrayBuffer` size in bytes (16-byte header included),
	 * rounded up to a multiple of 8 and clamped to [1024, 16 MiB];
	 * default 65536.
	 */
	sharedBufferBytes?: number;
}

const WASM_RING_HEADER_BYTES = 16;
const WASM_RING_DEFAULT_BYTES = 65536;
const WASM_RING_MIN_BYTES = 1024;
const WASM_RING_MAX_BYTES = 16 * 1024 * 1024;

function normalizeSharedBufferBytes(input: unknown): number {
	if (typeof input !== "number" || !Number.isFinite(input) || input <= 0) {
		return WASM_RING_DEFAULT_BYTES;
	}
	let size = Math.ceil(input / 8) * 8;
	if (size < WASM_RING_MIN_BYTES) size = WASM_RING_MIN_BYTES;
	if (size > WASM_RING_MAX_BYTES) size = WASM_RING_MAX_BYTES;
	return size;
}

function createSharedRingBuffer(totalBytes: number): ArrayBufferLike {
	const ctor = (
		globalThis as {
			SharedArrayBuffer?: new (byteLength: number) => SharedArrayBuffer;
		}
	).SharedArrayBuffer;
	if (typeof ctor === "function") {
		try {
			return new ctor(totalBytes);
		} catch {
			// Fall through to a private buffer.
		}
	}
	return new ArrayBuffer(totalBytes);
}

interface DedicatedWorkerLike {
	postMessage(message: unknown): void;
	terminate(): void;
	onmessage: ((event: { data: unknown }) => void) | null;
	onerror: ((event: unknown) => void) | null;
}

function defaultCreateWorker(source: string): NativeWorkerLike {
	const ctor = (
		globalThis as unknown as { Worker?: new (url: string) => DedicatedWorkerLike }
	).Worker;
	if (typeof ctor !== "function") throw new Error("Worker is not available");
	const blob = new Blob([source], { type: "text/javascript" });
	const url = URL.createObjectURL(blob);
	let revoked = false;
	const revoke = (): void => {
		if (revoked) return;
		revoked = true;
		try {
			URL.revokeObjectURL(url);
		} catch {
			// Best-effort.
		}
	};
	const worker = new ctor(url);
	const wrapped: NativeWorkerLike = {
		postMessage(message: unknown): void {
			worker.postMessage(message);
		},
		terminate(): void {
			try {
				worker.terminate();
			} finally {
				revoke();
			}
		},
		onmessage: null,
		onerror: null
	};
	worker.onmessage = (event: { data: unknown }): void => {
		wrapped.onmessage?.({ data: event.data });
	};
	worker.onerror = (event: unknown): void => {
		wrapped.onerror?.(event);
	};
	return wrapped;
}

/**
 * WebAssembly-worker transport factory. Creates the shared stdin ring,
 * builds a worker from {@link buildWasmWorkerSource} via
 * `deps.createWorker`, and immediately posts
 * `{type:"start", wasmUrl, sab}`. `send(text)` length-prefixes the text
 * and posts `{type:"stdin", data}` for the worker to copy into the ring.
 * Inbound `{type:"frame"}` messages are frame-decoded (accumulated
 * across messages) and delivered to `handlers.onMessage`;
 * `{type:"error"}` closes with the worker's message, `{type:"exit"}`
 * and worker errors close with `"Native host connection closed"`, and
 * `{type:"ready"}` fires the optional `onOpen`. `close()` sets the ring
 * EOF flag, terminates the worker, and reports the close exactly once.
 */
export function createWasmTransport(deps: NativeWasmTransportDeps): NativeTransportFactory {
	const safeDeps: NativeWasmTransportDeps = isRecord(deps as unknown)
		? (deps as NativeWasmTransportDeps)
		: { createWorker: defaultCreateWorker };
	return (reg, handlers) => {
		let worker: NativeWorkerLike | null = null;
		let terminated = false;
		let notified = false;
		let locallyClosed = false;
		let rest: Uint8Array = new Uint8Array(0);
		const sab = createSharedRingBuffer(
			normalizeSharedBufferBytes(safeDeps.sharedBufferBytes)
		);

		const isDone = (): boolean => notified || locallyClosed;
		const notifyClose = (error?: string): void => {
			if (isDone()) return;
			notified = true;
			handlers.onClose(error);
		};
		const failAsync = (error?: string): void => {
			queueMicrotaskSafe(() => notifyClose(error ?? "Native host WebAssembly error"));
		};
		const terminateWorker = (): void => {
			if (terminated) return;
			terminated = true;
			try {
				worker?.terminate?.();
			} catch {
				// Terminating is best-effort.
			}
		};

		const transport: NativeTransport = {
			send(text: string): void {
				if (isDone() || worker === null) return;
				try {
					const frame = encodeNativeFrame(text);
					worker.postMessage({
						type: "stdin",
						data: frame.buffer.slice(
							frame.byteOffset,
							frame.byteOffset + frame.byteLength
						) as ArrayBuffer
					});
				} catch (error) {
					notifyClose(errorMessage(error, "Native host WebAssembly error"));
				}
			},
			close(): void {
				if (locallyClosed) return;
				locallyClosed = true;
				try {
					const header = new Int32Array(sab, 0, 4);
					Atomics.store(header, 2, 1);
					try {
						Atomics.notify(header, 0);
					} catch {
						// Non-shared fallback buffer: nothing to wake.
					}
				} catch {
					// Ring signalling is best-effort.
				}
				terminateWorker();
				if (!notified) {
					notified = true;
					handlers.onClose(NATIVE_HOST_CLOSED);
				}
			}
		};

		if (typeof safeDeps.createWorker !== "function") {
			failAsync("Native host WebAssembly error");
			return transport;
		}
		try {
			worker = safeDeps.createWorker(buildWasmWorkerSource());
		} catch (error) {
			failAsync(errorMessage(error, "Native host WebAssembly error"));
			return transport;
		}
		if (worker === null || typeof worker.postMessage !== "function") {
			failAsync("Native host WebAssembly error");
			return transport;
		}

		try {
			worker.onmessage = (event: { data: unknown }): void => {
				if (isDone()) return;
				const message = event?.data;
				if (!isRecord(message)) return;
				if (message.type === "frame") {
					const chunk = bytesFromUnknown(message.data);
					if (chunk === null) return;
					const decoded = decodeNativeFrames(concatBytes(rest, chunk));
					rest = decoded.rest;
					if (decoded.error !== undefined) {
						notifyClose(decoded.error);
						return;
					}
					for (const text of decoded.messages) {
						if (isDone()) return;
						handlers.onMessage(text);
					}
				} else if (message.type === "error") {
					notifyClose(
						typeof message.message === "string" && message.message.length > 0
							? message.message
							: "Native host WebAssembly error"
					);
				} else if (message.type === "exit") {
					notifyClose(NATIVE_HOST_CLOSED);
				} else if (message.type === "ready") {
					try {
						handlers.onOpen?.();
					} catch {
						// The session surface never throws into the transport.
					}
				}
			};
			worker.onerror = (): void => {
				notifyClose(NATIVE_HOST_CLOSED);
			};
			worker.postMessage({
				type: "start",
				wasmUrl: isRecord(reg as unknown) ? reg.wasmUrl : undefined,
				sab
			});
		} catch (error) {
			failAsync(errorMessage(error, "Native host WebAssembly error"));
			return transport;
		}

		if (
			typeof safeDeps.fetchArrayBuffer === "function" &&
			isRecord(reg as unknown) &&
			typeof reg.wasmUrl === "string" &&
			reg.wasmUrl.length > 0
		) {
			try {
				const fetched: unknown = safeDeps.fetchArrayBuffer(reg.wasmUrl);
				void Promise.resolve(fetched as Promise<ArrayBuffer>).then(
					(bytes) => {
						if (isDone() || worker === null) return;
						if (bytes instanceof ArrayBuffer && bytes.byteLength > 0) {
							try {
								worker.postMessage({ type: "wasmBytes", data: bytes });
							} catch {
								// The worker fetches wasmUrl itself as a fallback.
							}
						}
					},
					() => {
						// The worker fetches wasmUrl itself as a fallback.
					}
				);
			} catch {
				// The worker fetches wasmUrl itself as a fallback.
			}
		}
		return transport;
	};
}

/** Maximum inbound native message size (chars of JSON text): 1 MiB. */
export const NATIVE_MESSAGE_MAX_INBOUND = 1024 * 1024;
/** Maximum outbound native message size (UTF-8 bytes of JSON): 64 MiB. */
export const NATIVE_MESSAGE_MAX_OUTBOUND = 64 * 1024 * 1024;

const MAX_QUEUED_PORT_MESSAGES = 100;

/**
 * One `chrome.runtime.Port` to a native host: the session machine over a
 * {@link NativeTransport}. Starts `"connecting"`; {@link connect} starts
 * the transport, and the session becomes `"open"` on the transport's
 * `onOpen` signal or, failing that, on the microtask after the factory
 * returns (queued messages flush in order then). Exactly one disconnect
 * fires the `onDisconnect` listeners, with the error that caused it.
 *
 * Inbound texts longer than {@link NATIVE_MESSAGE_MAX_INBOUND} chars
 * disconnect with `"Native host message too large"`; unparseable JSON
 * disconnects with `"Invalid native message"`. Listener exceptions are
 * swallowed so one bad listener cannot break the port or other listeners.
 */
export class NativePortSession {
	readonly application: string;
	state: "connecting" | "open" | "closed";

	private readonly registration: NativeHostRegistration;
	private readonly factory: NativeTransportFactory;
	private transport: NativeTransport | null = null;
	private connectStarted = false;
	private queue: string[] = [];
	private messageListeners: Array<(data: unknown) => void> = [];
	private disconnectListeners: Array<(error?: string) => void> = [];
	private lastError: string | undefined;

	constructor(reg: NativeHostRegistration, factory: NativeTransportFactory) {
		this.registration = isRecord(reg as unknown) ? { ...reg } : { application: "" };
		this.application =
			typeof this.registration.application === "string"
				? this.registration.application
				: "";
		this.factory = factory;
		this.state = "connecting";
	}

	/** Registers a message listener (no-op for non-functions / when closed). */
	onMessage(cb: (data: unknown) => void): void {
		try {
			if (typeof cb !== "function" || this.state === "closed") return;
			this.messageListeners.push(cb);
		} catch {
			// Never throws.
		}
	}

	/**
	 * Registers a disconnect listener, fired exactly once when the port
	 * closes. Registering after close is a no-op (no replay) — register
	 * before {@link NativeHostRuntime.connect} would disconnect, which for
	 * unknown hosts is at least a microtask later.
	 */
	onDisconnect(cb: (error?: string) => void): void {
		try {
			if (typeof cb !== "function" || this.state === "closed") return;
			this.disconnectListeners.push(cb);
		} catch {
			// Never throws.
		}
	}

	/**
	 * Starts the transport (idempotent; a no-op once started or closed).
	 * Handlers are configured before the factory runs, so a factory that
	 * synchronously reports a message/close is handled — a synchronously
	 * returned transport for an already-closed session is closed at once.
	 * Returns while the session is still `"connecting"`; it opens on the
	 * transport's `onOpen`, or on the next microtask if the transport
	 * never signals open (queued messages flush in order at that point).
	 * The microtask fallback is queued after any microtask the factory
	 * itself queued, so a factory-scheduled close (see the runtime's
	 * unknown-host path) always wins the race to disconnect.
	 */
	connect(): void {
		if (this.connectStarted || this.state === "closed") return;
		this.connectStarted = true;
		const handlers: NativeTransportHandlers = {
			onOpen: (): void => {
				this.handleTransportOpen();
			},
			onMessage: (text: string): void => {
				this.handleTransportMessage(text);
			},
			onClose: (error?: string): void => {
				this.disconnectInternal(error);
			}
		};
		let transport: NativeTransport;
		try {
			if (typeof this.factory !== "function") {
				throw new Error(NATIVE_HOST_CLOSED);
			}
			transport = this.factory({ ...this.registration }, handlers);
		} catch (error) {
			this.disconnectInternal(errorMessage(error, NATIVE_HOST_CLOSED));
			return;
		}
		if (this.isClosed()) {
			try {
				transport?.close();
			} catch {
				// Best-effort.
			}
			return;
		}
		if (
			transport === null ||
			transport === undefined ||
			typeof transport.send !== "function" ||
			typeof transport.close !== "function"
		) {
			this.disconnectInternal(NATIVE_HOST_CLOSED);
			return;
		}
		this.transport = transport;
		if (this.state === "connecting") {
			queueMicrotaskSafe(() => {
				if (this.state === "connecting" && this.transport !== null) {
					this.state = "open";
					this.flushQueue();
				}
			});
		}
	}

	/**
	 * Sends one message. Throws `Error("Port disconnected")` when closed,
	 * and `TypeError` for values JSON cannot serialize (`undefined`,
	 * functions, symbols, BigInt, circular structures — like Chrome).
	 * While connecting, messages queue (cap 100; overflow disconnects
	 * with `"Native host message queue overflow"`). A message whose
	 * UTF-8 JSON byte length exceeds {@link NATIVE_MESSAGE_MAX_OUTBOUND}
	 * disconnects with `"Native host message too large"` and is not sent.
	 */
	postMessage(data: unknown): void {
		if (this.state === "closed") throw new Error("Port disconnected");
		let serialized: string | undefined;
		try {
			serialized = JSON.stringify(data);
		} catch (error) {
			if (error instanceof TypeError) throw error;
			throw new TypeError("Native message is not JSON-serializable");
		}
		if (serialized === undefined) {
			throw new TypeError("Native message is not JSON-serializable");
		}
		if (utf8ByteLength(serialized) > NATIVE_MESSAGE_MAX_OUTBOUND) {
			this.disconnectInternal("Native host message too large");
			return;
		}
		if (this.state === "connecting" || this.transport === null) {
			if (this.queue.length >= MAX_QUEUED_PORT_MESSAGES) {
				this.disconnectInternal("Native host message queue overflow");
				return;
			}
			this.queue.push(serialized);
			return;
		}
		try {
			this.transport.send(serialized);
		} catch (error) {
			this.disconnectInternal(errorMessage(error, NATIVE_HOST_CLOSED));
		}
	}

	/** Idempotently closes the port, firing `onDisconnect` once. */
	disconnect(): void {
		this.disconnectInternal(this.lastError);
	}

	private isClosed(): boolean {
		return this.state === "closed";
	}

	private handleTransportOpen(): void {
		if (this.state !== "connecting" || this.transport === null) return;
		this.state = "open";
		this.flushQueue();
	}

	private handleTransportMessage(text: string): void {
		if (this.state === "closed") return;
		if (typeof text !== "string") {
			this.disconnectInternal("Invalid native message");
			return;
		}
		if (text.length > NATIVE_MESSAGE_MAX_INBOUND) {
			this.disconnectInternal("Native host message too large");
			return;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			this.disconnectInternal("Invalid native message");
			return;
		}
		for (const cb of [...this.messageListeners]) {
			if (this.isClosed()) break;
			try {
				cb(parsed);
			} catch {
				// One listener cannot break the port or other listeners.
			}
		}
	}

	private flushQueue(): void {
		while (this.state === "open" && this.transport !== null && this.queue.length > 0) {
			const text = this.queue.shift() as string;
			try {
				this.transport.send(text);
			} catch (error) {
				this.disconnectInternal(errorMessage(error, NATIVE_HOST_CLOSED));
				break;
			}
		}
	}

	private disconnectInternal(error?: string): void {
		if (this.state === "closed") return;
		this.state = "closed";
		this.lastError = error;
		this.queue.length = 0;
		const transport = this.transport;
		this.transport = null;
		try {
			transport?.close();
		} catch {
			// Best-effort.
		}
		const listeners = [...this.disconnectListeners];
		this.messageListeners = [];
		this.disconnectListeners = [];
		for (const cb of listeners) {
			try {
				cb(error);
			} catch {
				// One listener cannot break disconnect for the others.
			}
		}
	}
}

export interface NativeHostRuntimeOptions {
	registry: NativeHostRegistration[] | (() => NativeHostRegistration[]);
	/** Socket factory forwarded to {@link createWebSocketTransport}. */
	wsFactory?: (url: string) => NativeSocketLike;
	/** Worker deps forwarded to {@link createWasmTransport} for WASM hosts. */
	wasmDeps?: NativeWasmTransportDeps;
}

/**
 * Registry-backed `connectNative` runtime. {@link connect} looks the
 * application up in the (sanitized) registry — a function registry is
 * re-invoked on every connect, so live settings changes apply — then
 * returns a session that is already auto-connecting: the transport for
 * the registration's kind (WebSocket for `wsUrl`, WASM worker for
 * `wasmUrl`) is started synchronously and the session still reads
 * `"connecting"` on return, though the underlying socket / worker may
 * still be establishing (transports queue internally) and the session
 * opens on the transport's open signal or the following microtask.
 *
 * An unknown application returns a session that disconnects
 * asynchronously (a queued microtask) with
 * ``Specified native messaging host not found: <application>`` on its
 * `onDisconnect` listeners, so a listener registered synchronously right
 * after `connect()` still receives it.
 */
export class NativeHostRuntime {
	private readonly registryInput:
		| NativeHostRegistration[]
		| (() => NativeHostRegistration[])
		| undefined;
	private readonly wasmDeps: NativeWasmTransportDeps | undefined;
	private readonly wsTransportFactory: NativeTransportFactory;
	private wasmTransportFactory: NativeTransportFactory | null = null;
	private readonly sessions = new Set<NativePortSession>();

	constructor(opts: NativeHostRuntimeOptions) {
		const raw: NativeHostRuntimeOptions = isRecord(opts as unknown)
			? (opts as NativeHostRuntimeOptions)
			: { registry: [] };
		this.registryInput = raw.registry;
		this.wasmDeps = isRecord(raw.wasmDeps as unknown)
			? (raw.wasmDeps as NativeWasmTransportDeps)
			: undefined;
		const socketFactory =
			typeof raw.wsFactory === "function" ? raw.wsFactory : undefined;
		this.wsTransportFactory = createWebSocketTransport(socketFactory);
	}

	/** Connects to `application`; see the class docs for unknown-host behavior. */
	connect(application: string): NativePortSession {
		const app = typeof application === "string" ? application.trim() : "";
		const registration = this.resolveRegistry().find((reg) => reg.application === app);
		let session: NativePortSession;
		if (registration !== undefined) {
			const factory = registration.wsUrl !== undefined
				? this.wsTransportFactory
				: this.getWasmTransportFactory();
			session = new NativePortSession(registration, factory);
		} else {
			const display =
				typeof application === "string" ? application : String(application ?? "");
			const message = `Specified native messaging host not found: ${display}`;
			session = new NativePortSession({ application: app }, (_reg, handlers) => {
				queueMicrotaskSafe(() => {
					try {
						handlers.onClose(message);
					} catch {
						// The session surface swallows listener errors itself.
					}
				});
				return {
					send(): void {
						// Never started: the port disconnects on the microtask.
					},
					close(): void {
						// Never started: the port disconnects on the microtask.
					}
				};
			});
		}
		session.connect();
		if (session.state !== "closed") {
			this.sessions.add(session);
			session.onDisconnect(() => {
				this.sessions.delete(session);
			});
		}
		return session;
	}

	/** Number of sessions not yet closed. */
	activeCount(): number {
		for (const session of [...this.sessions]) {
			if (session.state === "closed") this.sessions.delete(session);
		}
		return this.sessions.size;
	}

	/** Disconnects every tracked session. */
	disconnectAll(): void {
		const sessions = [...this.sessions];
		this.sessions.clear();
		for (const session of sessions) {
			try {
				session.disconnect();
			} catch {
				// Session disconnect never throws; stay defensive anyway.
			}
		}
	}

	private resolveRegistry(): NativeHostRegistration[] {
		try {
			const raw: unknown =
				typeof this.registryInput === "function"
					? (this.registryInput as () => unknown)()
					: this.registryInput;
			return parseNativeHostRegistry(raw);
		} catch {
			return [];
		}
	}

	private getWasmTransportFactory(): NativeTransportFactory {
		if (this.wasmTransportFactory === null) {
			this.wasmTransportFactory = createWasmTransport(
				this.wasmDeps ?? { createWorker: defaultCreateWorker }
			);
		}
		return this.wasmTransportFactory;
	}
}

export default NativeHostRuntime;
