import assert from 'node:assert/strict';
import test from 'node:test';

const {
	NATIVE_MESSAGE_MAX_INBOUND,
	NATIVE_MESSAGE_MAX_OUTBOUND,
	NativeHostRuntime,
	NativePortSession,
	buildWasmWorkerSource,
	createWasmTransport,
	createWebSocketTransport,
	decodeNativeFrames,
	encodeNativeFrame,
	parseNativeHostRegistry,
	serializeNativeHostRegistry
} = await import('./nativeMessaging.ts');

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function concatBytes(...parts) {
	const total = parts.reduce((sum, part) => sum + part.length, 0);
	const out = new Uint8Array(total);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

function toArrayBuffer(bytes) {
	return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
}

function frameArrayBuffer(text) {
	return toArrayBuffer(encodeNativeFrame(text));
}

class FakeSocket {
	constructor(url) {
		this.url = url;
		this.sent = [];
		this.closed = false;
		this.onopen = null;
		this.onmessage = null;
		this.onerror = null;
		this.onclose = null;
	}

	send(data) {
		this.sent.push(data);
	}

	close() {
		this.closed = true;
	}

	open() {
		this.onopen?.();
	}

	message(data) {
		this.onmessage?.({ data });
	}

	fail() {
		this.onerror?.(new Error('socket boom'));
	}

	serverClose() {
		this.onclose?.({});
	}
}

function makeWsTransport(url = 'http://example.com:1234/native?x=1', application = 'com.example.host') {
	const sockets = [];
	const factory = createWebSocketTransport((socketUrl) => {
		const socket = new FakeSocket(socketUrl);
		sockets.push(socket);
		return socket;
	});
	const messages = [];
	const closes = [];
	const transport = factory(
		{ application, wsUrl: url },
		{
			onMessage: (text) => messages.push(text),
			onClose: (error) => closes.push(error)
		}
	);
	return { factory, sockets, socket: sockets[0], messages, closes, transport };
}

class FakeWorker {
	constructor(source) {
		this.source = source;
		this.messages = [];
		this.terminateCount = 0;
		this.onmessage = null;
		this.onerror = null;
	}

	postMessage(message) {
		this.messages.push(message);
	}

	terminate() {
		this.terminateCount += 1;
	}

	emit(data) {
		this.onmessage?.({ data });
	}
}

function fakeSessionFactory(captured = {}) {
	return (reg, handlers) => {
		const transport = {
			sent: [],
			closeCount: 0,
			send(text) {
				this.sent.push(text);
			},
			close() {
				this.closeCount += 1;
			}
		};
		captured.reg = reg;
		captured.handlers = handlers;
		captured.transport = transport;
		return transport;
	};
}

test('registry: trims application and keeps exactly-one valid URL per entry', () => {
	const regs = parseNativeHostRegistry([
		{ application: '  com.example.ws ', wsUrl: '  https://example.com:8443/host  ' },
		{ application: 'com.example.wasm', wasmUrl: 'wss://example.com/host.wasm' },
		{ application: 'com.example.http', wsUrl: 'http://localhost:9000/native' }
	]);
	assert.deepEqual(regs, [
		{ application: 'com.example.ws', wsUrl: 'https://example.com:8443/host' },
		{ application: 'com.example.wasm', wasmUrl: 'wss://example.com/host.wasm' },
		{ application: 'com.example.http', wsUrl: 'http://localhost:9000/native' }
	]);
});

test('registry: rejects bad application names, both/neither URLs, credentials, bad schemes', () => {
	const longName = 'a'.repeat(129);
	const regs = parseNativeHostRegistry([
		{ application: '', wsUrl: 'https://example.com/' },
		{ application: '   ', wsUrl: 'https://example.com/' },
		{ application: '-leading-dash', wsUrl: 'https://example.com/' },
		{ application: '_leading_underscore', wsUrl: 'https://example.com/' },
		{ application: 'has space', wsUrl: 'https://example.com/' },
		{ application: 'has/slash', wsUrl: 'https://example.com/' },
		{ application: longName, wsUrl: 'https://example.com/' },
		{ application: 42, wsUrl: 'https://example.com/' },
		{ application: 'com.example.both', wsUrl: 'https://example.com/', wasmUrl: 'https://example.com/h.wasm' },
		{ application: 'com.example.neither' },
		{ application: 'com.example.empty', wsUrl: '   ' },
		{ application: 'com.example.ftp', wsUrl: 'ftp://example.com/' },
		{ application: 'com.example.js', wsUrl: 'javascript:alert(1)' },
		{ application: 'com.example.creds', wsUrl: 'https://user:pass@example.com/' },
		{ application: 'com.example.user', wsUrl: 'https://user@example.com/' },
		{ application: 'com.example.long', wsUrl: `https://example.com/${'a'.repeat(2048)}` },
		{ application: 'com.example.badurl', wsUrl: 'not a url' },
		null,
		42,
		'com.example.string',
		{ application: 'com.example.ok', wasmUrl: 'https://example.com/ok.wasm' }
	]);
	assert.deepEqual(regs, [{ application: 'com.example.ok', wasmUrl: 'https://example.com/ok.wasm' }]);
});

test('registry: empty-string URL field counts as absent, 128-char name passes', () => {
	const name128 = `a${'b'.repeat(127)}`;
	const regs = parseNativeHostRegistry([
		{ application: name128, wsUrl: '', wasmUrl: 'https://example.com/h.wasm' }
	]);
	assert.deepEqual(regs, [{ application: name128, wasmUrl: 'https://example.com/h.wasm' }]);
});

test('registry: dedupes by application (first accepted wins) and caps at 50', () => {
	const raw = [
		{ application: 'com.example.dup', wsUrl: 'https://first.example.com/' },
		{ application: 'com.example.dup', wsUrl: 'https://second.example.com/' },
		{ application: 'com.example.retry', wsUrl: 'ftp://bad.example.com/' },
		{ application: 'com.example.retry', wsUrl: 'https://good.example.com/' }
	];
	for (let i = 0; i < 60; i += 1) {
		raw.push({ application: `com.example.host${i}`, wsUrl: `https://example.com/${i}` });
	}
	const regs = parseNativeHostRegistry(raw);
	assert.equal(regs.length, 50);
	assert.deepEqual(regs[0], { application: 'com.example.dup', wsUrl: 'https://first.example.com/' });
	assert.deepEqual(regs[1], { application: 'com.example.retry', wsUrl: 'https://good.example.com/' });
});

test('registry: garbage never throws; serialize round-trips the sanitized registry', () => {
	for (const junk of [null, undefined, 42, 'nope', {}, Symbol('junk')]) {
		assert.deepEqual(parseNativeHostRegistry(junk), []);
	}
	assert.equal(serializeNativeHostRegistry('junk'), '[]');
	const serialized = serializeNativeHostRegistry([
		{ application: ' com.example.a ', wsUrl: 'https://example.com/' },
		{ application: 'bad name', wsUrl: 'https://example.com/' },
		{ application: 'com.example.b', wsUrl: 'https://user:pass@example.com/' }
	]);
	assert.deepEqual(JSON.parse(serialized), [
		{ application: 'com.example.a', wsUrl: 'https://example.com/' }
	]);
});

test('framing: encode/decode round-trips ASCII, unicode, and empty text with LE header', () => {
	for (const text of ['hello', '{"a":[1,2,3]}', 'héllo 🌍', '']) {
		const frame = encodeNativeFrame(text);
		const bodyLength = new TextEncoder().encode(text).length;
		assert.equal(frame.length, 4 + bodyLength);
		assert.equal(new DataView(frame.buffer).getUint32(0, true), bodyLength);
		const decoded = decodeNativeFrames(frame);
		assert.deepEqual(decoded.messages, [text]);
		assert.equal(decoded.rest.length, 0);
		assert.equal(decoded.error, undefined);
	}
});

test('framing: multiple frames in one chunk decode in order', () => {
	const chunk = concatBytes(
		encodeNativeFrame('one'),
		encodeNativeFrame('two'),
		encodeNativeFrame('three')
	);
	const decoded = decodeNativeFrames(chunk);
	assert.deepEqual(decoded.messages, ['one', 'two', 'three']);
	assert.equal(decoded.rest.length, 0);
});

test('framing: partial header and partial body are preserved in rest', () => {
	const frame = encodeNativeFrame('split-me-please');
	let decoded = decodeNativeFrames(frame.subarray(0, 2));
	assert.deepEqual(decoded.messages, []);
	assert.deepEqual([...decoded.rest], [...frame.subarray(0, 2)]);

	decoded = decodeNativeFrames(concatBytes(decoded.rest, frame.subarray(2, 9)));
	assert.deepEqual(decoded.messages, []);
	assert.deepEqual([...decoded.rest], [...frame.subarray(0, 9)]);

	decoded = decodeNativeFrames(concatBytes(decoded.rest, frame.subarray(9)));
	assert.deepEqual(decoded.messages, ['split-me-please']);
	assert.equal(decoded.rest.length, 0);
});

test('framing: byte-at-a-time feeding eventually yields the message', () => {
	const frame = encodeNativeFrame('{"byte":"at-a-time"}');
	let rest = new Uint8Array(0);
	const messages = [];
	for (const byte of frame) {
		const decoded = decodeNativeFrames(concatBytes(rest, Uint8Array.from([byte])));
		rest = decoded.rest;
		messages.push(...decoded.messages);
	}
	assert.deepEqual(messages, ['{"byte":"at-a-time"}']);
	assert.equal(rest.length, 0);
});

test('framing: declared length over 64 MiB errors exactly, invalid UTF-8 errors, never throws', () => {
	const oversize = new Uint8Array(4);
	new DataView(oversize.buffer).setUint32(0, 64 * 1024 * 1024 + 1, true);
	const tooBig = decodeNativeFrames(oversize);
	assert.equal(tooBig.error, 'Native message too large');
	assert.deepEqual(tooBig.messages, []);

	const invalidUtf8 = concatBytes(Uint8Array.from([1, 0, 0, 0]), Uint8Array.from([0xff]));
	const invalid = decodeNativeFrames(invalidUtf8);
	assert.equal(invalid.error, 'Invalid native message encoding');
	assert.deepEqual(invalid.messages, []);

	for (const junk of [null, undefined, 42, 'junk', {}]) {
		assert.doesNotThrow(() => decodeNativeFrames(junk));
	}
});

test('ws transport: normalizes scheme and sets application query param for routing', () => {
	const cases = [
		['http://example.com:1234/native?x=1', 'ws:'],
		['https://example.com/native', 'wss:'],
		['ws://example.com/native?application=stale', 'ws:'],
		['wss://example.com/native', 'wss:']
	];
	for (const [raw, protocol] of cases) {
		const { socket } = makeWsTransport(raw);
		const url = new URL(socket.url);
		assert.equal(url.protocol, protocol, raw);
		assert.deepEqual(url.searchParams.getAll('application'), ['com.example.host'], raw);
	}
	const { socket } = makeWsTransport('http://example.com:1234/native?x=1');
	const url = new URL(socket.url);
	assert.equal(url.hostname, 'example.com');
	assert.equal(url.port, '1234');
	assert.equal(url.searchParams.get('x'), '1');
});

test('ws transport: queues sends before open and flushes in order', () => {
	const { socket, transport } = makeWsTransport();
	transport.send('first');
	transport.send('second');
	assert.deepEqual(socket.sent, []);
	socket.open();
	assert.deepEqual(socket.sent, ['first', 'second']);
	transport.send('third');
	assert.deepEqual(socket.sent, ['first', 'second', 'third']);
});

test('ws transport: text inbound passes through; binary frames decode across chunks', () => {
	const { socket, messages } = makeWsTransport();
	socket.message('{"plain":true}');
	assert.deepEqual(messages, ['{"plain":true}']);

	const two = concatBytes(encodeNativeFrame('{"a":1}'), encodeNativeFrame('{"b":2}'));
	socket.message(toArrayBuffer(two));
	assert.deepEqual(messages, ['{"plain":true}', '{"a":1}', '{"b":2}']);

	const frame = encodeNativeFrame('{"split":true}');
	socket.message(toArrayBuffer(frame.subarray(0, 6)));
	assert.deepEqual(messages, ['{"plain":true}', '{"a":1}', '{"b":2}']);
	socket.message(frame.subarray(6));
	assert.deepEqual(messages.at(-1), '{"split":true}');
});

test('ws transport: binary decode error closes with the frame error, once', () => {
	const { socket, messages, closes } = makeWsTransport();
	const oversize = new Uint8Array(8);
	new DataView(oversize.buffer).setUint32(0, 64 * 1024 * 1024 + 1, true);
	socket.message(oversize.buffer);
	assert.deepEqual(closes, ['Native message too large']);
	socket.message('ignored');
	assert.deepEqual(messages, []);
	assert.equal(closes.length, 1);
});

test('ws transport: onerror/onclose close with the standard message, exactly once', () => {
	const a = makeWsTransport();
	a.socket.fail();
	a.socket.serverClose();
	assert.deepEqual(a.closes, ['Native host connection closed']);

	const b = makeWsTransport();
	b.socket.serverClose();
	assert.deepEqual(b.closes, ['Native host connection closed']);

	const c = makeWsTransport();
	c.transport.close();
	assert.equal(c.socket.closed, true);
	assert.deepEqual(c.closes, ['Native host connection closed']);
	c.transport.close();
	assert.equal(c.closes.length, 1);
});

test('ws transport: missing wsUrl closes asynchronously, never throws', async () => {
	const closes = [];
	const factory = createWebSocketTransport(() => {
		throw new Error('must not be called');
	});
	const transport = factory(
		{ application: 'com.example.wasm', wasmUrl: 'https://example.com/h.wasm' },
		{ onMessage: () => {}, onClose: (error) => closes.push(error) }
	);
	assert.equal(typeof transport.send, 'function');
	await tick();
	assert.deepEqual(closes, ['Native host connection closed']);
});

test('session: queues while connecting and flushes in order on connect/open', async () => {
	const captured = {};
	const session = new NativePortSession(
		{ application: 'com.example.host', wsUrl: 'ws://example.com/' },
		fakeSessionFactory(captured)
	);
	assert.equal(session.state, 'connecting');
	assert.equal(session.application, 'com.example.host');
	session.postMessage({ n: 1 });
	session.postMessage('two');
	assert.equal(captured.transport, undefined);
	session.connect();
	assert.equal(session.state, 'connecting');
	assert.deepEqual(captured.transport.sent, []);
	await tick();
	assert.equal(session.state, 'open');
	assert.deepEqual(captured.transport.sent, ['{"n":1}', '"two"']);
	session.postMessage({ n: 3 });
	assert.deepEqual(captured.transport.sent, ['{"n":1}', '"two"', '{"n":3}']);
	session.connect();
	assert.equal(captured.transport.sent.length, 3);
});

test('session: valid inbound JSON delivers parsed values (incl. null) to listeners', async () => {
	const captured = {};
	const session = new NativePortSession(
		{ application: 'com.example.host', wsUrl: 'ws://example.com/' },
		fakeSessionFactory(captured)
	);
	const received = [];
	session.onMessage(() => {
		throw new Error('noisy listener');
	});
	session.onMessage((data) => received.push(data));
	session.connect();
	captured.handlers.onMessage('{"x":[1,2]}');
	captured.handlers.onMessage('"hello"');
	captured.handlers.onMessage('null');
	assert.deepEqual(received, [{ x: [1, 2] }, 'hello', null]);
	await tick();
	assert.equal(session.state, 'open');
});

test('session: invalid inbound JSON disconnects once with the exact error, transport closed', () => {
	const captured = {};
	const session = new NativePortSession(
		{ application: 'com.example.host', wsUrl: 'ws://example.com/' },
		fakeSessionFactory(captured)
	);
	const disconnects = [];
	session.onDisconnect((error) => disconnects.push(error));
	session.connect();
	captured.handlers.onMessage('not json');
	assert.equal(session.state, 'closed');
	assert.deepEqual(disconnects, ['Invalid native message']);
	assert.equal(captured.transport.closeCount, 1);
	captured.handlers.onMessage('{"late":true}');
	session.disconnect();
	assert.equal(disconnects.length, 1);
	assert.equal(captured.transport.closeCount, 1);
});

test('session: oversized inbound disconnects; transport onClose error propagates once', () => {
	const captured = {};
	const session = new NativePortSession(
		{ application: 'com.example.host', wsUrl: 'ws://example.com/' },
		fakeSessionFactory(captured)
	);
	const disconnects = [];
	session.onDisconnect((error) => disconnects.push(error));
	session.connect();
	captured.handlers.onMessage('x'.repeat(NATIVE_MESSAGE_MAX_INBOUND + 1));
	assert.equal(session.state, 'closed');
	assert.deepEqual(disconnects, ['Native host message too large']);

	const captured2 = {};
	const session2 = new NativePortSession(
		{ application: 'com.example.host', wsUrl: 'ws://example.com/' },
		fakeSessionFactory(captured2)
	);
	const disconnects2 = [];
	session2.onDisconnect((error) => disconnects2.push(error));
	session2.connect();
	captured2.handlers.onClose('boom');
	captured2.handlers.onClose('boom again');
	assert.deepEqual(disconnects2, ['boom']);
	assert.equal(captured2.transport.closeCount, 1);
});

test('session: postMessage after close throws; non-serializable values throw TypeError', async () => {
	const captured = {};
	const session = new NativePortSession(
		{ application: 'com.example.host', wsUrl: 'ws://example.com/' },
		fakeSessionFactory(captured)
	);
	session.connect();
	const circular = {};
	circular.self = circular;
	for (const bad of [undefined, () => {}, Symbol('x'), 10n, circular]) {
		assert.throws(() => session.postMessage(bad), TypeError);
	}
	await tick();
	assert.equal(session.state, 'open');
	session.postMessage({ ok: true });
	assert.deepEqual(captured.transport.sent, ['{"ok":true}']);
	session.disconnect();
	assert.throws(() => session.postMessage({ nope: 1 }), /^Error: Port disconnected$/);
});

test('session: queue overflow while connecting disconnects', () => {
	const captured = {};
	const session = new NativePortSession(
		{ application: 'com.example.host', wsUrl: 'ws://example.com/' },
		fakeSessionFactory(captured)
	);
	const disconnects = [];
	session.onDisconnect((error) => disconnects.push(error));
	for (let i = 0; i < 100; i += 1) session.postMessage(i);
	assert.equal(session.state, 'connecting');
	session.postMessage(100);
	assert.equal(session.state, 'closed');
	assert.deepEqual(disconnects, ['Native host message queue overflow']);
	assert.equal(captured.transport, undefined);
	session.connect();
	assert.equal(session.state, 'closed');
	assert.equal(captured.transport, undefined);
});

test('session: oversized outbound disconnects and is not sent', () => {
	const captured = {};
	const session = new NativePortSession(
		{ application: 'com.example.host', wsUrl: 'ws://example.com/' },
		fakeSessionFactory(captured)
	);
	const disconnects = [];
	session.onDisconnect((error) => disconnects.push(error));
	session.connect();
	session.postMessage('x'.repeat(NATIVE_MESSAGE_MAX_OUTBOUND + 1));
	assert.equal(session.state, 'closed');
	assert.deepEqual(disconnects, ['Native host message too large']);
	assert.deepEqual(captured.transport.sent, []);
});

test('runtime: known ws host auto-connects, routes messages, tracks and disconnects all', async () => {
	const sockets = [];
	const runtime = new NativeHostRuntime({
		registry: [
			{ application: 'com.example.one', wsUrl: 'http://localhost:9001/one' },
			{ application: 'com.example.two', wsUrl: 'https://localhost:9002/two' }
		],
		wsFactory: (url) => {
			const socket = new FakeSocket(url);
			sockets.push(socket);
			return socket;
		}
	});
	const one = runtime.connect('com.example.one');
	const two = runtime.connect('com.example.two');
	assert.equal(runtime.activeCount(), 2);
	assert.equal(new URL(sockets[0].url).searchParams.get('application'), 'com.example.one');
	assert.equal(new URL(sockets[1].url).protocol, 'wss:');

	const received = [];
	one.onMessage((data) => received.push(data));
	one.postMessage({ ping: 1 });
	assert.deepEqual(sockets[0].sent, []);
	sockets[0].open();
	assert.deepEqual(sockets[0].sent, ['{"ping":1}']);
	sockets[0].message('{"pong":2}');
	assert.deepEqual(received, [{ pong: 2 }]);

	runtime.disconnectAll();
	assert.equal(one.state, 'closed');
	assert.equal(two.state, 'closed');
	assert.equal(sockets[0].closed, true);
	assert.equal(sockets[1].closed, true);
	assert.equal(runtime.activeCount(), 0);
	await tick();
	assert.equal(runtime.activeCount(), 0);
});

test('runtime: unknown application disconnects asynchronously with the exact message', async () => {
	const runtime = new NativeHostRuntime({
		registry: [{ application: 'com.example.known', wsUrl: 'ws://example.com/' }],
		wsFactory: (url) => new FakeSocket(url)
	});
	const session = runtime.connect('com.example.missing');
	const disconnects = [];
	session.onDisconnect((error) => disconnects.push(error));
	assert.deepEqual(disconnects, []);
	assert.equal(session.state, 'connecting');
	await tick();
	assert.deepEqual(disconnects, ['Specified native messaging host not found: com.example.missing']);
	assert.equal(session.state, 'closed');
	assert.equal(runtime.activeCount(), 0);
});

test('runtime: registry-as-function is re-read on every connect (live lookup)', async () => {
	const sockets = [];
	let current = [{ application: 'com.example.first', wsUrl: 'ws://example.com/first' }];
	const runtime = new NativeHostRuntime({
		registry: () => current,
		wsFactory: (url) => {
			const socket = new FakeSocket(url);
			sockets.push(socket);
			return socket;
		}
	});
	const first = runtime.connect('com.example.first');
	assert.equal(first.state, 'connecting');
	assert.equal(sockets.length, 1);
	await tick();
	assert.equal(first.state, 'open');

	const disconnects = [];
	current = [{ application: 'com.example.second', wsUrl: 'ws://example.com/second' }];
	const second = runtime.connect('com.example.second');
	assert.equal(second.state, 'connecting');
	assert.equal(sockets.length, 2);

	const gone = runtime.connect('com.example.first');
	gone.onDisconnect((error) => disconnects.push(error));
	await tick();
	assert.deepEqual(disconnects, ['Specified native messaging host not found: com.example.first']);
	runtime.disconnectAll();
	assert.equal(runtime.activeCount(), 0);
});

test('wasm worker source: contains the WASI subset surface (string asserts only)', () => {
	const source = buildWasmWorkerSource();
	for (const needle of [
		'wasi_snapshot_preview1',
		'fd_read',
		'fd_write',
		'fd_close',
		'fd_seek',
		'fd_fdstat_get',
		'fd_prestat_get',
		'fd_prestat_dir_name',
		'args_sizes_get',
		'args_get',
		'environ_sizes_get',
		'environ_get',
		'proc_exit',
		'clock_time_get',
		'random_get',
		'sched_yield',
		'Atomics.wait',
		'Atomics.notify',
		'fetch(',
		'type: "frame"',
		'type: "ready"',
		'type: "error"',
		'"stdin"'
	]) {
		assert.ok(source.includes(needle), `worker source should include ${needle}`);
	}
});

test('wasm transport: start handshake carries wasmUrl+sab, stdin is framed, frames route to onMessage', async () => {
	let worker = null;
	const fetched = [];
	const factory = createWasmTransport({
		fetchArrayBuffer: async (url) => {
			fetched.push(url);
			return Uint8Array.from([1, 2, 3, 4]).buffer;
		},
		createWorker: (source) => {
			worker = new FakeWorker(source);
			return worker;
		},
		sharedBufferBytes: 4096
	});
	const messages = [];
	const closes = [];
	const transport = factory(
		{ application: 'com.example.wasm', wasmUrl: 'https://example.com/host.wasm' },
		{
			onMessage: (text) => messages.push(text),
			onClose: (error) => closes.push(error)
		}
	);

	assert.ok(worker !== null);
	assert.equal(worker.source, buildWasmWorkerSource());
	const start = worker.messages.find((message) => message.type === 'start');
	assert.ok(start !== undefined);
	assert.equal(start.wasmUrl, 'https://example.com/host.wasm');
	assert.ok(start.sab instanceof SharedArrayBuffer);
	assert.equal(start.sab.byteLength, 4096);
	assert.deepEqual(fetched, ['https://example.com/host.wasm']);
	await tick();
	assert.ok(worker.messages.some((message) => message.type === 'wasmBytes'));

	transport.send('{"hello":"world"}');
	const stdin = worker.messages.find((message) => message.type === 'stdin');
	assert.ok(stdin !== undefined);
	assert.ok(stdin.data instanceof ArrayBuffer);
	assert.deepEqual(decodeNativeFrames(new Uint8Array(stdin.data)).messages, ['{"hello":"world"}']);

	worker.emit({ type: 'ready' });
	assert.deepEqual(closes, []);

	worker.emit({ type: 'frame', data: frameArrayBuffer('{"reply":1}') });
	assert.deepEqual(messages, ['{"reply":1}']);

	const split = encodeNativeFrame('{"reply":2}');
	worker.emit({ type: 'frame', data: toArrayBuffer(split.subarray(0, 5)) });
	assert.deepEqual(messages, ['{"reply":1}']);
	worker.emit({ type: 'frame', data: toArrayBuffer(split.subarray(5)) });
	assert.deepEqual(messages, ['{"reply":1}', '{"reply":2}']);

	worker.emit({ type: 'error', message: 'wasm boom' });
	assert.deepEqual(closes, ['wasm boom']);
});

test('wasm transport: close sets EOF, terminates once, and notifies once (even after error)', () => {
	let worker = null;
	const factory = createWasmTransport({
		createWorker: (source) => {
			worker = new FakeWorker(source);
			return worker;
		}
	});
	const closes = [];
	const transport = factory(
		{ application: 'com.example.wasm', wasmUrl: 'https://example.com/host.wasm' },
		{ onMessage: () => {}, onClose: (error) => closes.push(error) }
	);
	const start = worker.messages.find((message) => message.type === 'start');
	worker.emit({ type: 'error', message: 'bad module' });
	assert.deepEqual(closes, ['bad module']);
	transport.close();
	assert.equal(worker.terminateCount, 1);
	assert.equal(new Int32Array(start.sab)[2], 1);
	transport.close();
	assert.equal(worker.terminateCount, 1);
	assert.equal(closes.length, 1);
	transport.send('{"late":true}');
	assert.equal(worker.messages.filter((message) => message.type === 'stdin').length, 0);

	let worker2 = null;
	const factory2 = createWasmTransport({
		createWorker: (source) => {
			worker2 = new FakeWorker(source);
			return worker2;
		}
	});
	const closes2 = [];
	const transport2 = factory2(
		{ application: 'com.example.wasm', wasmUrl: 'https://example.com/host.wasm' },
		{ onMessage: () => {}, onClose: (error) => closes2.push(error) }
	);
	transport2.close();
	assert.equal(worker2.terminateCount, 1);
	assert.deepEqual(closes2, ['Native host connection closed']);
});

test('runtime: wasm registration selects the wasm transport factory', async () => {
	let worker = null;
	const runtime = new NativeHostRuntime({
		registry: [{ application: 'com.example.wasm', wasmUrl: 'https://example.com/host.wasm' }],
		wasmDeps: {
			createWorker: (source) => {
				worker = new FakeWorker(source);
				return worker;
			}
		}
	});
	const session = runtime.connect('com.example.wasm');
	assert.equal(session.state, 'connecting');
	await tick();
	assert.equal(session.state, 'open');
	assert.ok(worker !== null);
	const start = worker.messages.find((message) => message.type === 'start');
	assert.equal(start.wasmUrl, 'https://example.com/host.wasm');
	assert.ok(start.sab instanceof SharedArrayBuffer);
	session.postMessage({ via: 'wasm' });
	const stdin = worker.messages.find((message) => message.type === 'stdin');
	assert.deepEqual(decodeNativeFrames(new Uint8Array(stdin.data)).messages, ['{"via":"wasm"}']);
	runtime.disconnectAll();
	assert.equal(worker.terminateCount, 1);
	assert.equal(runtime.activeCount(), 0);
});
