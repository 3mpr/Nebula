import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';
import {
	attachControllerWorkerSync,
	ensureControllerWorkerRouteReady,
} from './proxyContext-ready.ts';

const swSource = await readFile(new URL('../../public/sw.js', import.meta.url), 'utf8');

function createSwHarness({ scope = 'https://cdn.jsdelivr.net/gh/3mpr/Superfission/dist/', routeHeaders = {} } = {}) {
	const listeners = new Map();
	const activePrefixes = new Set();
	const clientMessages = [];
	const client = {
		postMessage(message) {
			clientMessages.push(message);
		},
	};
	const self = {
		location: new URL('sw.js', scope),
		registration: { scope },
		clients: {
			claim: async () => {},
			matchAll: async () => [client],
		},
		skipWaiting: async () => {},
		addEventListener(type, handler) {
			if (!listeners.has(type)) listeners.set(type, []);
			listeners.get(type).push(handler);
		},
	};
	const $scramjetController = {
		shouldRoute(event) {
			const pathname = new URL(event.request.url).pathname;
			for (const prefix of activePrefixes) {
				if (pathname.startsWith(prefix)) return true;
			}
			return false;
		},
		route(event) {
			return new Response(`proxied:${new URL(event.request.url).pathname}`, { status: 200, headers: routeHeaders });
		},
	};
	// Simulate controller.sw.js's earlier message listener registering prefixes.
	self.addEventListener('message', (event) => {
		if (event.data?.$controller$init?.prefix) {
			activePrefixes.add(event.data.$controller$init.prefix);
		}
	});
	vm.runInNewContext(swSource, {
		self,
		importScripts() {},
		$scramjetController,
		URL,
		Headers,
		Request,
		Response,
		setTimeout,
		clearTimeout,
	});
	const waits = [];
	return {
		activePrefixes,
		clientMessages,
		waits,
		dispatchFetch(url, init = {}) {
			let response;
			const request = new Request(url, init.method ? { method: init.method } : undefined);
			try { if (init.mode) Object.defineProperty(request, 'mode', { value: init.mode }); } catch {}
			try { if (init.destination) Object.defineProperty(request, 'destination', { value: init.destination }); } catch {}
			const event = {
				request,
				respondWith(promise) {
					response = Promise.resolve(promise);
				},
				waitUntil(promise) {
					waits.push(Promise.resolve(promise).catch(() => {}));
				},
			};
			for (const fn of listeners.get('fetch') ?? []) fn(event);
			return response;
		},
		dispatchMessage(data, ports = []) {
			for (const fn of listeners.get('message') ?? []) fn({ data, ports });
		},
	};
}

test('sw.js intercepts /study/science/<cid>/<fid>/<payload>, revives the controller, and routes without hitting jsDelivr', async () => {
	const sw = createSwHarness();
	const targetUrl =
		'https://cdn.jsdelivr.net/gh/3mpr/Superfission/dist/study/science/5b0qewku/7opnxx28/NB2HI4DTHIXS653XO4XGO33PM5WGKLTDN5WS6';
	const pending = sw.dispatchFetch(targetUrl);
	assert.ok(pending, 'proxied frame request must be intercepted even before controller revival');

	// Wait a microtask for matchAll + postMessage revive broadcast.
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(sw.clientMessages.length, 1);
	assert.equal(sw.clientMessages[0].superfissionRevive, true);
	assert.ok(sw.clientMessages[0].$controller$swrevive);

	// Client responds with $controller$init -> sw.js immediately routes the waiting fetch.
	sw.dispatchMessage({
		$controller$init: {
			id: '5b0qewku',
			prefix: '/gh/3mpr/Superfission/dist/study/science/5b0qewku/',
		},
	});
	const response = await pending;
	assert.equal(response.status, 200);
	assert.equal(
		await response.text(),
		'proxied:/gh/3mpr/Superfission/dist/study/science/5b0qewku/7opnxx28/NB2HI4DTHIXS653XO4XGO33PM5WGKLTDN5WS6',
	);
});

test('sw.js coalesces concurrent revive broadcasts into one wake-up', async () => {
	const sw = createSwHarness();
	const base =
		'https://cdn.jsdelivr.net/gh/3mpr/Superfission/dist/study/science/5b0qewku/7opnxx28/';
	const pending = [
		sw.dispatchFetch(`${base}AAAA`),
		sw.dispatchFetch(`${base}BBBB`),
		sw.dispatchFetch(`${base}CCCC`),
	];
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(sw.clientMessages.length, 1, 'one revive broadcast per burst, not one per fetch');

	sw.dispatchMessage({
		$controller$init: {
			id: '5b0qewku',
			prefix: '/gh/3mpr/Superfission/dist/study/science/5b0qewku/',
		},
	});
	const responses = await Promise.all(pending);
	assert.deepEqual(responses.map((r) => r.status), [200, 200, 200]);
});

test('sw.js broadcasts attachment downloads from proxied navigations only', async () => {
	const url =
		'https://cdn.jsdelivr.net/gh/3mpr/Superfission/dist/study/science/5b0qewku/7opnxx28/NB2HI4DTHIXS653XO4XGO33PM5WGKLTDN5WS6';
	const init = {
		$controller$init: {
			id: '5b0qewku',
			prefix: '/gh/3mpr/Superfission/dist/study/science/5b0qewku/',
		},
	};
	const sw = createSwHarness({
		routeHeaders: { 'content-disposition': `attachment; filename*=UTF-8''%E2%82%AC%20rates.pdf; filename="fallback.pdf"` },
	});
	sw.dispatchMessage(init);
	const response = await sw.dispatchFetch(url, { mode: 'navigate' });
	assert.equal(response.status, 200);
	assert.match(await response.text(), /proxied:/, 'response body is untouched by the tap');
	await Promise.all(sw.waits);
	const downloads = sw.clientMessages.filter((m) => m.type === 'superfission-download');
	assert.equal(downloads.length, 1);
	assert.equal(downloads[0].filename, '€ rates.pdf', 'RFC 5987 filename wins over plain fallback');
	assert.equal(downloads[0].proxiedUrl, url);

	const corsSw = createSwHarness({
		routeHeaders: { 'content-disposition': 'attachment; filename="x.pdf"' },
	});
	corsSw.dispatchMessage(init);
	await corsSw.dispatchFetch(url, { mode: 'cors' });
	await Promise.all(corsSw.waits);
	assert.equal(
		corsSw.clientMessages.filter((m) => m.type === 'superfission-download').length,
		0,
		'fetch/subresource responses are not recorded as downloads',
	);
});

test('sw.js responds to superfission:sw-ping with whether the controller prefix is registered', () => {
	const sw = createSwHarness();
	const prefix = '/gh/3mpr/Superfission/dist/study/science/5b0qewku/';
	const replies = [];
	const port = { postMessage: (msg) => replies.push(msg) };

	sw.dispatchMessage({ type: 'superfission:sw-ping', prefix }, [port]);
	assert.deepEqual({ ...replies[0] }, { ok: true, hasPrefix: false });

	sw.dispatchMessage({ $controller$init: { id: '5b0qewku', prefix } });
	sw.dispatchMessage({ type: 'superfission:sw-ping', prefix }, [port]);
	assert.deepEqual({ ...replies[1] }, { ok: true, hasPrefix: true });
});

test('attachControllerWorkerSync rebinds on controllerchange and bypasses guardServiceWorkerRevive on revive messages', () => {
	const swTarget = new EventTarget();
	const oldWorker = { state: 'activated', postMessage() {} };
	const newWorker = { state: 'activated', postMessage() {} };
	swTarget.controller = oldWorker;
	const win = { navigator: { serviceWorker: swTarget }, setTimeout, clearTimeout };

	let portSetups = 0;
	const controller = {
		prefix: '/gh/3mpr/Superfission/dist/study/science/5b0qewku/',
		serviceWorkerController: oldWorker,
		guardServiceWorkerRevive: true,
		setupMessagePort() {
			portSetups++;
		},
	};

	const dispose = attachControllerWorkerSync(controller, win);
	try {
		assert.equal(portSetups, 0);

		// Simulate SW asking to revive during the initial 5-second guard window.
		const reviveEvent = new Event('message');
		reviveEvent.data = { $controller$swrevive: {}, superfissionRevive: true };
		reviveEvent.source = newWorker;
		swTarget.dispatchEvent(reviveEvent);

		assert.equal(controller.serviceWorkerController, newWorker);
		assert.equal(controller.guardServiceWorkerRevive, false);
		assert.equal(portSetups, 1);

		// Simulate a subsequent SW update firing controllerchange.
		const thirdWorker = { state: 'activated', postMessage() {} };
		swTarget.controller = thirdWorker;
		swTarget.dispatchEvent(new Event('controllerchange'));

		assert.equal(controller.serviceWorkerController, thirdWorker);
		assert.equal(portSetups, 2);
	} finally {
		dispose();
	}
});

test('ensureControllerWorkerRouteReady detects an unpopulated woken SW, rebinds, and confirms prefix registration', async () => {
	const swTarget = new EventTarget();
	let registeredPrefix = false;
	const worker = {
		state: 'activated',
		postMessage(msg, ports = []) {
			if (msg?.type === 'superfission:sw-ping' && ports[0]) {
				ports[0].postMessage({ ok: true, hasPrefix: registeredPrefix });
			}
		},
	};
	swTarget.controller = worker;

	class FakePort {
		onmessage = null;
		onmessageerror = null;
		peer = null;
		postMessage(data) {
			queueMicrotask(() => this.peer?.onmessage?.({ data }));
		}
		close() {}
	}
	class FakeMessageChannel {
		constructor() {
			this.port1 = new FakePort();
			this.port2 = new FakePort();
			this.port1.peer = this.port2;
			this.port2.peer = this.port1;
		}
	}

	let setups = 0;
	const controller = {
		prefix: '/gh/3mpr/Superfission/dist/study/science/5b0qewku/',
		serviceWorkerController: worker,
		guardServiceWorkerRevive: true,
		setupMessagePort() {
			setups++;
			registeredPrefix = true;
		},
	};

	const win = {
		navigator: { serviceWorker: swTarget },
		MessageChannel: FakeMessageChannel,
		setTimeout,
		clearTimeout,
	};

	const ready = await ensureControllerWorkerRouteReady(controller, win, { timeoutMs: 500 });
	assert.equal(ready, true);
	assert.equal(setups, 1, 'should re-establish the MessagePort when ping reports hasPrefix=false');
	assert.equal(controller.guardServiceWorkerRevive, false);
});

test('credits page lists 3mpr and the Superfission GitHub repository first and notes it is a heavily modified fork of Nebula', async () => {
	const credits = await readFile(
		new URL('../pages/[lang]/settings/credits.astro', import.meta.url),
		'utf8',
	);
	const repoIdx = credits.indexOf('https://github.com/3mpr/Superfission');
	const authorIdx = credits.indexOf('https://github.com/3mpr"');
	const riftingIdx = credits.indexOf('Rifting');
	assert.ok(repoIdx >= 0, 'credits must link to https://github.com/3mpr/Superfission');
	assert.ok(authorIdx >= 0, 'credits must link to https://github.com/3mpr');
	assert.ok(riftingIdx > repoIdx && riftingIdx > authorIdx, '3mpr / Superfission repo must appear before original Nebula credits');
	assert.match(credits, /fork of Nebula/i, 'credits must state that Superfission is a fork of Nebula');
	assert.match(credits, /heavily modified/i, 'credits must state that Superfission is heavily modified');
});
