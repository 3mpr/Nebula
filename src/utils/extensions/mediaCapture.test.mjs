import assert from 'node:assert/strict';
import test from 'node:test';

const {
	encodeMediaStreamId,
	decodeMediaStreamId,
	encodeSourceId,
	decodeSourceId,
	listDesktopSources,
	planCapture,
	assembleTabMediaStream,
	stopMediaTracks
} = await import('./mediaCapture.ts');

const NOW = 1700000000000;

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

function fakeTrack(kind) {
	return {
		kind,
		stopCount: 0,
		stop() {
			this.stopCount += 1;
		}
	};
}

function fakeStream(tracks = []) {
	return {
		tracks: [...tracks],
		added: [],
		getTracks() {
			return [...this.tracks];
		},
		getVideoTracks() {
			return this.tracks.filter((track) => track.kind === 'video');
		},
		getAudioTracks() {
			return this.tracks.filter((track) => track.kind === 'audio');
		},
		addTrack(track) {
			this.added.push(track);
			this.tracks.push(track);
		}
	};
}

function mediaEl(tagName, stream, opts = {}) {
	const el = {
		tagName,
		calls: [],
		captureStream(...args) {
			this.calls.push(args);
			if (opts.throwAlways) throw new Error('capture unavailable');
			if (opts.throwWithArgs && args.length > 0) throw new Error('fps unsupported');
			return stream;
		}
	};
	return el;
}

function fakeEnv({ videos = [], canvases = [], audios = [], window = {}, ...rest } = {}) {
	return {
		document: {
			querySelectorAll(sel) {
				if (sel === 'video') return videos;
				if (sel === 'canvas') return canvases;
				if (sel === 'audio') return audios;
				return [];
			}
		},
		window,
		...rest
	};
}

class FakeMediaStream {
	constructor(tracks = []) {
		this.tracks = [...tracks];
	}

	getTracks() {
		return [...this.tracks];
	}

	getVideoTracks() {
		return this.tracks.filter((track) => track.kind === 'video');
	}

	getAudioTracks() {
		return this.tracks.filter((track) => track.kind === 'audio');
	}

	addTrack(track) {
		this.tracks.push(track);
	}
}

function fakeAudioContextClass(audioTrack) {
	return class FakeAudioContext {
		constructor() {
			this.destinationStream = fakeStream(audioTrack ? [audioTrack] : []);
			this.dest = { stream: this.destinationStream };
			this.sources = [];
			this.closed = 0;
			FakeAudioContext.instance = this;
		}

		createMediaStreamDestination() {
			return this.dest;
		}

		createMediaElementSource(el) {
			if (el && el.failWebAudio) throw new Error('InvalidStateError');
			const source = {
				el,
				connectedTo: null,
				connect(dest) {
					this.connectedTo = dest;
					return dest;
				}
			};
			this.sources.push(source);
			return source;
		}

		close() {
			this.closed += 1;
		}
	};
}

function syntheticHarness({ draw, fps } = {}) {
	const videoTrack = fakeTrack('video');
	const stream = fakeStream([videoTrack]);
	const ctx = { label: '2d-context' };
	const canvas = {
		width: 640,
		height: 360,
		fpsSeen: null,
		getContext(kind) {
			this.contextKind = kind;
			return ctx;
		},
		captureStream(requestedFps) {
			this.fpsSeen = requestedFps;
			return stream;
		}
	};
	const drawn = [];
	const errors = [];
	const handle = { id: 'synthetic-timer' };
	let pumpCallback = null;
	let pumpMs = null;
	let clearedWith = null;
	let clearCount = 0;
	const env = fakeEnv({
		window: {
			setInterval(callback, ms) {
				pumpCallback = callback;
				pumpMs = ms;
				return handle;
			},
			clearInterval(h) {
				clearCount += 1;
				clearedWith = h;
			}
		},
		createCanvas() {
			return canvas;
		},
		drawSyntheticFrame:
			draw ??
			((drawCtx, drawCanvas) => {
				drawn.push([drawCtx, drawCanvas]);
			}),
		onSyntheticError(e) {
			errors.push(e);
		}
	});
	return {
		env,
		canvas,
		ctx,
		stream,
		videoTrack,
		drawn,
		errors,
		handle,
		get pumpCallback() {
			return pumpCallback;
		},
		get pumpMs() {
			return pumpMs;
		},
		get clearedWith() {
			return clearedWith;
		},
		get clearCount() {
			return clearCount;
		},
		fps
	};
}

// ---------------------------------------------------------------------------
// Stream/source id codec
// ---------------------------------------------------------------------------

test('codec round-trips and is deterministic for a given now', () => {
	const id = encodeMediaStreamId({ tabId: 42, kind: 'tab' }, NOW);
	assert.match(id, /^sfmc1\.[A-Za-z0-9_-]+\.[0-9a-f]{8}$/);
	assert.equal(encodeMediaStreamId({ tabId: 42, kind: 'tab' }, NOW), id);
	assert.deepEqual(decodeMediaStreamId(id, NOW), { tabId: 42, kind: 'tab', exp: NOW + 300000 });
	// Custom TTL.
	const short = encodeMediaStreamId({ tabId: 7, kind: 'window' }, NOW, 1000);
	assert.deepEqual(decodeMediaStreamId(short, NOW + 999), {
		tabId: 7,
		kind: 'window',
		exp: NOW + 1000
	});
});

test('codec rejects expired ids (exp must be strictly in the future)', () => {
	const id = encodeMediaStreamId({ tabId: 1, kind: 'tab' }, NOW, 1000);
	assert.equal(decodeMediaStreamId(id, NOW + 1000), null);
	assert.equal(decodeMediaStreamId(id, NOW + 1001), null);
	assert.ok(decodeMediaStreamId(id, NOW + 999));
});

test('codec rejects tampered payload and checksum characters', () => {
	const id = encodeMediaStreamId({ tabId: 42, kind: 'tab' }, NOW);
	const [prefix, payload, checksum] = id.split('.');
	// Flip a payload character.
	const flippedPayload = (payload[0] === 'A' ? 'B' : 'A') + payload.slice(1);
	assert.notEqual(flippedPayload, payload);
	assert.equal(decodeMediaStreamId(`${prefix}.${flippedPayload}.${checksum}`, NOW), null);
	// Flip a checksum character.
	const flippedChecksum = checksum.slice(0, -1) + (checksum.endsWith('0') ? '1' : '0');
	assert.equal(decodeMediaStreamId(`${prefix}.${payload}.${flippedChecksum}`, NOW), null);
	// Truncations and extensions.
	assert.equal(decodeMediaStreamId(id.slice(0, -1), NOW), null);
	assert.equal(decodeMediaStreamId(`${id}x`, NOW), null);
	assert.equal(decodeMediaStreamId(id.replace('sfmc1', 'sfmc2'), NOW), null);
});

test('codec rejects garbage without throwing', () => {
	for (const junk of [
		null,
		undefined,
		42,
		{},
		[],
		'',
		'nope',
		'sfmc1',
		'sfmc1..00000000',
		'sfmc1.!!!.0123abcd',
		'x'.repeat(513),
		Symbol('id')
	]) {
		assert.equal(decodeMediaStreamId(junk, NOW), null, String(junk));
	}
});

test('codec encodes screens with tabId -1 regardless of the supplied tabId', () => {
	const id = encodeMediaStreamId({ tabId: 99, kind: 'screen' }, NOW);
	assert.deepEqual(decodeMediaStreamId(id, NOW), { tabId: -1, kind: 'screen', exp: NOW + 300000 });
});

test('encodeSourceId/decodeSourceId alias the stream-id codec', () => {
	const a = encodeSourceId({ tabId: 5, kind: 'window' }, NOW, 60000);
	const b = encodeMediaStreamId({ tabId: 5, kind: 'window' }, NOW, 60000);
	assert.equal(a, b);
	assert.deepEqual(decodeSourceId(a, NOW), { tabId: 5, kind: 'window', exp: NOW + 60000 });
	assert.equal(decodeSourceId('garbage', NOW), null);
});

// ---------------------------------------------------------------------------
// Source enumeration
// ---------------------------------------------------------------------------

const SOURCE_TABS = [
	{ tabId: 2, title: 'Second', url: 'https://two.example/' },
	{ tabId: 1, title: 'Active One', url: 'https://one.example/', active: true },
	{ tabId: 3, url: 'https://three.example/some/page?x=1' },
	{ tabId: 4 }
];

test('listDesktopSources with empty request lists tabs, windows, then screen; active first', () => {
	const sources = listDesktopSources(SOURCE_TABS, [], NOW);
	assert.deepEqual(
		sources.map((s) => s.type),
		['tab', 'tab', 'tab', 'tab', 'window', 'window', 'window', 'window', 'screen']
	);
	// Active tab first within each group; stable otherwise.
	assert.deepEqual(
		sources.filter((s) => s.type === 'tab').map((s) => s.tabId),
		[1, 2, 3, 4]
	);
	assert.deepEqual(
		sources.filter((s) => s.type === 'window').map((s) => s.tabId),
		[1, 2, 3, 4]
	);
	// Titles: explicit title, hostname fallback, then `Tab <id>` fallback.
	assert.deepEqual(
		sources.filter((s) => s.type === 'tab').map((s) => s.title),
		['Active One', 'Second', 'three.example', 'Tab 4']
	);
	// Window sources mirror tabs (Superfission windows are virtual tabs).
	const tabSource = sources.find((s) => s.type === 'tab' && s.tabId === 1);
	const windowSource = sources.find((s) => s.type === 'window' && s.tabId === 1);
	assert.equal(windowSource.title, tabSource.title);
	assert.notEqual(windowSource.id, tabSource.id);
	assert.deepEqual(decodeSourceId(tabSource.id, NOW), {
		tabId: 1,
		kind: 'tab',
		exp: NOW + 300000
	});
	assert.deepEqual(decodeSourceId(windowSource.id, NOW), {
		tabId: 1,
		kind: 'window',
		exp: NOW + 300000
	});
	// Screen last, single, no tabId field.
	const screen = sources.at(-1);
	assert.equal(screen.type, 'screen');
	assert.equal(screen.title, 'Entire screen');
	assert.equal('tabId' in screen, false);
	assert.deepEqual(decodeSourceId(screen.id, NOW), {
		tabId: -1,
		kind: 'screen',
		exp: NOW + 300000
	});
});

test('listDesktopSources filters by requested types and ignores unknowns', () => {
	assert.deepEqual(
		listDesktopSources(SOURCE_TABS, ['screen'], NOW).map((s) => s.type),
		['screen']
	);
	const windows = listDesktopSources(SOURCE_TABS, ['window', 'bogus'], NOW);
	assert.deepEqual(
		windows.map((s) => s.tabId),
		[1, 2, 3, 4]
	);
	assert.ok(windows.every((s) => s.type === 'window'));
	// Canonical order regardless of request order: tabs before screen.
	assert.deepEqual(
		listDesktopSources(SOURCE_TABS, ['screen', 'tab'], NOW).map((s) => s.type),
		['tab', 'tab', 'tab', 'tab', 'screen']
	);
	// All-unknown request behaves like an empty request: all sources.
	assert.equal(listDesktopSources(SOURCE_TABS, ['bogus'], NOW).length, 9);
});

test('listDesktopSources caps titles at 256 chars and skips garbage tabs', () => {
	const sources = listDesktopSources(
		[
			{ tabId: 8, title: 'x'.repeat(300) },
			null,
			{ tabId: 'nope' },
			{ tabId: 8, title: 'duplicate' },
			{ tabId: 9, title: '   ', url: 'https://blank-title.example/' }
		],
		['tab'],
		NOW
	);
	assert.deepEqual(
		sources.map((s) => s.tabId),
		[8, 9]
	);
	assert.equal(sources[0].title.length, 256);
	assert.equal(sources[1].title, 'blank-title.example');
});

// ---------------------------------------------------------------------------
// Capture planning
// ---------------------------------------------------------------------------

test('planCapture prefers element, then canvas, then synthetic', () => {
	assert.deepEqual(planCapture({ videoCount: 2, canvasCount: 3, mediaCount: 1 }), {
		mode: 'element',
		videoTargetIndex: 0,
		canvasIndex: -1,
		useAudio: false
	});
	assert.deepEqual(planCapture({ videoCount: 0, canvasCount: 2, mediaCount: 1 }, { audio: true }), {
		mode: 'canvas',
		videoTargetIndex: -1,
		canvasIndex: 0,
		useAudio: true
	});
	assert.deepEqual(planCapture({ videoCount: 0, canvasCount: 0, mediaCount: 2 }, { audio: true }), {
		mode: 'synthetic',
		videoTargetIndex: -1,
		canvasIndex: -1,
		useAudio: true
	});
	assert.deepEqual(planCapture({ videoCount: 0, canvasCount: 0, mediaCount: 0 }), {
		mode: 'synthetic',
		videoTargetIndex: -1,
		canvasIndex: -1,
		useAudio: false
	});
});

test('planCapture never throws on garbage and requires strict audio true', () => {
	assert.deepEqual(planCapture(null), {
		mode: 'synthetic',
		videoTargetIndex: -1,
		canvasIndex: -1,
		useAudio: false
	});
	assert.equal(
		planCapture({ videoCount: 1, canvasCount: 0, mediaCount: 0 }, { audio: 1 }).useAudio,
		false
	);
	assert.equal(planCapture({ videoCount: 'x', canvasCount: -1, mediaCount: NaN }).mode, 'synthetic');
});

// ---------------------------------------------------------------------------
// Stream assembly: video / canvas / synthetic
// ---------------------------------------------------------------------------

test('assemble picks the first capturable video and passes fps through', async () => {
	const track1 = fakeTrack('video');
	const track2 = fakeTrack('video');
	const stream1 = fakeStream([track1]);
	const stream2 = fakeStream([track2]);
	const noCapture = { tagName: 'VIDEO' };
	const first = mediaEl('VIDEO', stream1);
	const second = mediaEl('VIDEO', stream2);
	const env = fakeEnv({ videos: [noCapture, first, second] });

	const { stream, stop } = await assembleTabMediaStream(env, { fps: 30 });
	assert.equal(stream, stream1);
	assert.deepEqual(first.calls, [[30]]);
	assert.deepEqual(second.calls, []);

	stop();
	assert.equal(track1.stopCount, 1);
	assert.equal(track2.stopCount, 0);
	// Idempotent stop.
	stop();
	assert.equal(track1.stopCount, 1);
});

test('assemble falls back to a no-argument captureStream call when fps throws', async () => {
	const stream = fakeStream([fakeTrack('video')]);
	const el = mediaEl('VIDEO', stream, { throwWithArgs: true });
	const { stream: got } = await assembleTabMediaStream(fakeEnv({ videos: [el] }), { fps: 24 });
	assert.equal(got, stream);
	assert.deepEqual(el.calls, [[24], []]);
});

test('assemble skips videos without captureStream and uses the first capturable canvas', async () => {
	const canvasTrack = fakeTrack('video');
	const canvasStream = fakeStream([canvasTrack]);
	const canvasEl = mediaEl('CANVAS', canvasStream);
	const env = fakeEnv({ videos: [{ tagName: 'VIDEO' }], canvases: [canvasEl] });

	const { stream, stop } = await assembleTabMediaStream(env, {});
	assert.equal(stream, canvasStream);
	assert.deepEqual(canvasEl.calls, [[]]);
	stop();
	assert.equal(canvasTrack.stopCount, 1);
});

test('assemble skips a video whose captureStream throws to the next capturable video', async () => {
	const goodStream = fakeStream([fakeTrack('video')]);
	const bad = mediaEl('VIDEO', null, { throwAlways: true });
	const good = mediaEl('VIDEO', goodStream);
	const env = fakeEnv({ videos: [bad, good] });
	const { stream } = await assembleTabMediaStream(env, {});
	assert.equal(stream, goodStream);
});

test('assemble synthetic fallback pumps frames via injected timers and stop clears', async () => {
	const harness = syntheticHarness();
	const { stream, stop } = await assembleTabMediaStream(harness.env, {});

	assert.equal(stream, harness.stream);
	assert.equal(harness.canvas.contextKind, '2d');
	assert.equal(harness.canvas.fpsSeen, 30);
	assert.equal(harness.pumpMs, 1000 / 30);
	assert.equal(typeof harness.pumpCallback, 'function');
	// No frame is drawn until the first pump tick.
	assert.equal(harness.drawn.length, 0);
	harness.pumpCallback();
	harness.pumpCallback();
	assert.equal(harness.drawn.length, 2);
	assert.equal(harness.drawn[0][0], harness.ctx);
	assert.equal(harness.drawn[0][1], harness.canvas);

	stop();
	assert.equal(harness.clearedWith, harness.handle);
	assert.equal(harness.clearCount, 1);
	assert.equal(harness.videoTrack.stopCount, 1);
	stop();
	assert.equal(harness.clearCount, 1);
	assert.equal(harness.videoTrack.stopCount, 1);
});

test('assemble synthetic honours a custom fps for stream and pump interval', async () => {
	const harness = syntheticHarness();
	await assembleTabMediaStream(harness.env, { fps: 10 });
	assert.equal(harness.canvas.fpsSeen, 10);
	assert.equal(harness.pumpMs, 100);
});

test('assemble synthetic reports draw errors to onSyntheticError and keeps pumping', async () => {
	const boom = new Error('draw boom');
	let draws = 0;
	const harness = syntheticHarness({
		draw() {
			draws += 1;
			if (draws === 1) throw boom;
		}
	});
	const { stop } = await assembleTabMediaStream(harness.env, {});
	assert.doesNotThrow(() => harness.pumpCallback());
	assert.deepEqual(harness.errors, [boom]);
	assert.doesNotThrow(() => harness.pumpCallback());
	assert.equal(draws, 2);
	stop();
});

test('assemble throws when nothing is capturable and no canvas factory exists', async () => {
	await assert.rejects(
		assembleTabMediaStream(fakeEnv({}), {}),
		/No capturable media in tab/
	);
	await assert.rejects(
		assembleTabMediaStream(
			fakeEnv({ videos: [{ tagName: 'VIDEO' }], canvases: [{ tagName: 'CANVAS' }] }),
			{}
		),
		/No capturable media in tab/
	);
});

// ---------------------------------------------------------------------------
// Stream assembly: audio
// ---------------------------------------------------------------------------

test('assemble does not create an AudioContext when audio is not requested', async () => {
	const FakeAudioContext = fakeAudioContextClass(fakeTrack('audio'));
	const stream = fakeStream([fakeTrack('video')]);
	const env = fakeEnv({
		videos: [mediaEl('VIDEO', stream)],
		window: { AudioContext: FakeAudioContext, MediaStream: FakeMediaStream }
	});
	const { stream: got } = await assembleTabMediaStream(env, {});
	assert.equal(got, stream);
	assert.equal(FakeAudioContext.instance, undefined);
});

test('assemble routes element audio through a fake AudioContext and combines tracks', async () => {
	const videoTrack = fakeTrack('video');
	const audioTrack = fakeTrack('audio');
	const videoStream = fakeStream([videoTrack]);
	const videoEl = mediaEl('VIDEO', videoStream);
	const audioEl = { tagName: 'AUDIO' };
	const FakeAudioContext = fakeAudioContextClass(audioTrack);
	const env = fakeEnv({
		videos: [videoEl],
		audios: [audioEl],
		window: { AudioContext: FakeAudioContext, MediaStream: FakeMediaStream }
	});

	const { stream, stop } = await assembleTabMediaStream(env, { audio: true });
	const ctx = FakeAudioContext.instance;
	assert.ok(ctx, 'AudioContext constructed');
	// Dedicated <audio> element is routed first.
	assert.equal(ctx.sources.length, 1);
	assert.equal(ctx.sources[0].el, audioEl);
	assert.equal(ctx.sources[0].connectedTo, ctx.dest);
	// Combined into a new MediaStream: video track + routed audio track.
	assert.ok(stream instanceof FakeMediaStream);
	assert.deepEqual(stream.getTracks(), [videoTrack, audioTrack]);

	stop();
	assert.equal(videoTrack.stopCount, 1);
	assert.equal(audioTrack.stopCount, 1);
	assert.equal(ctx.closed, 1);
	stop();
	assert.equal(ctx.closed, 1);
	assert.equal(audioTrack.stopCount, 1);
});

test('assemble skips media elements the AudioContext rejects (InvalidStateError path)', async () => {
	const videoTrack = fakeTrack('video');
	const audioTrack = fakeTrack('audio');
	const videoStream = fakeStream([videoTrack]);
	const badAudioEl = { tagName: 'AUDIO', failWebAudio: true };
	const goodAudioEl = { tagName: 'AUDIO' };
	const FakeAudioContext = fakeAudioContextClass(audioTrack);
	const env = fakeEnv({
		videos: [mediaEl('VIDEO', videoStream)],
		audios: [badAudioEl, goodAudioEl],
		window: { AudioContext: FakeAudioContext, MediaStream: FakeMediaStream }
	});
	const { stream } = await assembleTabMediaStream(env, { audio: true });
	assert.deepEqual(stream.getTracks(), [videoTrack, audioTrack]);
	assert.equal(FakeAudioContext.instance.sources.at(-1).el, goodAudioEl);
});

test('assemble falls back to the element audio track already on the captured stream', async () => {
	const videoTrack = fakeTrack('video');
	const audioTrack = fakeTrack('audio');
	const stream = fakeStream([videoTrack, audioTrack]);
	const env = fakeEnv({ videos: [mediaEl('VIDEO', stream)] });

	const { stream: got, stop } = await assembleTabMediaStream(env, { audio: true });
	// Already combined on the source stream: returned as-is, no duplicate.
	assert.equal(got, stream);
	assert.deepEqual(got.getTracks(), [videoTrack, audioTrack]);
	stop();
	assert.equal(videoTrack.stopCount, 1);
	assert.equal(audioTrack.stopCount, 1);
});

test('assemble falls back to captureStream audio from a media element (addTrack path)', async () => {
	const videoTrack = fakeTrack('video');
	const audioTrack = fakeTrack('audio');
	const videoStream = fakeStream([videoTrack]);
	const audioStream = fakeStream([audioTrack]);
	const videoEl = mediaEl('VIDEO', videoStream);
	const audioEl = mediaEl('AUDIO', audioStream);
	// No MediaStream constructor: combine via addTrack on the source stream.
	const env = fakeEnv({ videos: [videoEl], audios: [audioEl] });

	const { stream, stop } = await assembleTabMediaStream(env, { audio: true });
	assert.equal(stream, videoStream);
	assert.deepEqual(videoStream.added, [audioTrack]);
	assert.deepEqual(stream.getTracks(), [videoTrack, audioTrack]);
	stop();
	assert.equal(videoTrack.stopCount, 1);
	assert.equal(audioTrack.stopCount, 1);
});

test('assemble returns the video stream when no audio source exists', async () => {
	const videoTrack = fakeTrack('video');
	const stream = fakeStream([videoTrack]);
	const env = fakeEnv({ videos: [mediaEl('VIDEO', stream)] });
	const { stream: got } = await assembleTabMediaStream(env, { audio: true });
	assert.equal(got, stream);
	assert.deepEqual(got.getTracks(), [videoTrack]);
});

test('assemble accepts a kind-less track from the audio-only destination stream', async () => {
	const videoTrack = fakeTrack('video');
	const bareAudioTrack = {
		stopCount: 0,
		stop() {
			this.stopCount += 1;
		}
	};
	const videoStream = fakeStream([videoTrack]);
	const FakeAudioContext = fakeAudioContextClass(bareAudioTrack);
	const env = fakeEnv({
		videos: [mediaEl('VIDEO', videoStream)],
		window: { AudioContext: FakeAudioContext, MediaStream: FakeMediaStream }
	});
	const { stream } = await assembleTabMediaStream(env, { audio: true });
	assert.deepEqual(stream.getTracks(), [videoTrack, bareAudioTrack]);
});

test('assemble synthetic reports getContext errors and still returns the blank stream', async () => {
	const boom = new Error('no 2d context');
	const stream = fakeStream([fakeTrack('video')]);
	const errors = [];
	let pumpCallback = null;
	const env = fakeEnv({
		window: {
			setInterval(callback) {
				pumpCallback = callback;
				return 1;
			},
			clearInterval() {}
		},
		createCanvas() {
			return {
				width: 320,
				height: 180,
				getContext() {
					throw boom;
				},
				captureStream() {
					return stream;
				}
			};
		},
		drawSyntheticFrame() {},
		onSyntheticError(e) {
			errors.push(e);
		}
	});
	const { stream: got, stop } = await assembleTabMediaStream(env, {});
	assert.equal(got, stream);
	assert.deepEqual(errors, [boom]);
	assert.equal(typeof pumpCallback, 'function');
	stop();
});

// ---------------------------------------------------------------------------
// stopMediaTracks
// ---------------------------------------------------------------------------

test('stopMediaTracks stops every track once and never throws on garbage', () => {
	const a = fakeTrack('video');
	const b = fakeTrack('audio');
	stopMediaTracks(fakeStream([a, b]));
	assert.equal(a.stopCount, 1);
	assert.equal(b.stopCount, 1);

	const throwing = { getTracks() { throw new Error('nope'); } };
	for (const junk of [null, undefined, 42, {}, throwing, { getTracks: () => 'nope' }]) {
		assert.doesNotThrow(() => stopMediaTracks(junk));
	}
	// Tracks whose stop() throws do not prevent stopping the rest.
	const bad = {
		kind: 'video',
		stop() {
			throw new Error('stop boom');
		}
	};
	const good = fakeTrack('video');
	assert.doesNotThrow(() => stopMediaTracks(fakeStream([bad, good])));
	assert.equal(good.stopCount, 1);
});
