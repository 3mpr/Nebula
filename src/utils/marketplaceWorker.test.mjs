import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const workerSource = await readFile(
	new URL('../../public/sw.js', import.meta.url),
	'utf8'
);

test('static worker imports its bundled scripts relative to the package directory', () => {
	assert.deepEqual(createWorker().imports, [
		'./scram-controller/controller.sw.js',
		'./dnr-sw.js',
		'./marketplace-config.js'
	]);
});

function createWorker(
	origin = 'https://nebulaproxy.io',
	answer = async () => ({
		status: 200,
		headers: [['content-type', 'text/css']],
		body: new TextEncoder().encode('body{}').buffer
	})
) {
	const handlers = {};
	const paths = [];
	const imports = [];
	class Channel {
		port1 = { onmessage: null, close() {} };
		port2 = {};
	}
	const client = {
		postMessage(message, ports) {
			paths.push(message.path);
			Promise.resolve(answer(message)).then(
				data => channel.port1.onmessage({ data }),
				e => channel.port1.onmessage({ data: { error: String(e) } })
			);
		}
	};
	let channel;
	class MessageChannel extends Channel {
		constructor() {
			super();
			channel = this;
		}
	}
	const self = {
		location: { origin: 'http://localhost:8080' },
		clients: { get: async () => client, claim: async () => {} },
		skipWaiting: async () => {},
		addEventListener(type, handler) {
			handlers[type] = handler;
		}
	};
	vm.runInNewContext(workerSource, {
		self,
		importScripts: (...scripts) => {
			imports.push(...scripts);
			self.__catalogOrigin = origin;
		},
		$scramjetController: { shouldRoute: () => false },
		Headers,
		MessageChannel,
		Request,
		Response,
		URL,
		setTimeout,
		clearTimeout
	});
	async function request(path, init = {}) {
		let response;
		const event = {
			request: new Request(`http://localhost:8080${path}`, init),
			clientId: 'tab1',
			respondWith(promise) {
				response = Promise.resolve(promise);
			}
		};
		handlers.fetch(event);
		return response;
	}
	return { request, paths, handlers, imports };
}

test('static worker routes package CSS via requesting client and preserves MIME/body', async () => {
	const worker = createWorker();
	const res = await worker.request(
		'/packages/com.nebula.gruvbox/theme.css?x=1'
	);
	assert.equal(res.status, 200);
	assert.equal(res.headers.get('content-type'), 'text/css');
	assert.equal(await res.text(), 'body{}');
	assert.deepEqual(worker.paths, [
		'/packages/com.nebula.gruvbox/theme.css?x=1'
	]);
});

test('worker preserves remote errors and does not intercept non-marketplace paths', async () => {
	const worker = createWorker('https://nebulaproxy.io', async () => ({
		status: 404,
		headers: [['content-type', 'application/json']],
		body: new TextEncoder().encode('{"error":"missing"}').buffer
	}));
	const res = await worker.request('/api/packages/com.nebula.oled');
	assert.equal(res.status, 404);
	assert.equal(await res.text(), '{"error":"missing"}');
	assert.equal(await worker.request('/en_US/'), undefined);
	assert.equal(worker.paths.length, 1);
});

test('server worker leaves marketplace requests to the server', async () => {
	assert.equal(
		await createWorker('').request('/api/packages/com.nebula.oled'),
		undefined
	);
});

test('package HTML is rehosted with HTML MIME without intercepting proxy or ranged traffic', async () => {
	const handlers = {};
	const scope = 'https://cdn.jsdelivr.net/gh/TwiLabs/nebula@candidate/';
	const fetched = [];
	const self = {
		location: new URL(scope + 'sw.js'),
		registration: { scope },
		addEventListener(type, handler) {
			handlers[type] = handler;
		}
	};
	vm.runInNewContext(workerSource, {
		self,
		importScripts() {},
		Headers,
		Request,
		Response,
		URL,
		$scramjetController: { shouldRoute: () => false },
		fetch: async request => {
			fetched.push(request.url);
			return new Response('<html><body>Loading</body></html>', {
				headers: { 'content-type': 'text/plain' }
			});
		}
	});
	async function request(url, init = {}) {
		let result;
		handlers.fetch({
			request: new Request(url, init),
			respondWith(promise) {
				result = Promise.resolve(promise);
			}
		});
		return result;
	}
	const response = await request(scope + 'loading/index.html');
	assert.ok(response, 'worker handles package loading HTML');
	assert.equal(
		response.headers.get('content-type'),
		'text/html; charset=utf-8'
	);
	assert.match(await response.text(), /<body>Loading<\/body>/);
	assert.equal(
		await request(scope + 'study/science/frame/index.html'),
		undefined
	);
	assert.equal(
		await request(scope + 'loading/index.html', {
			headers: { range: 'bytes=0-3' }
		}),
		undefined
	);
	assert.equal(
		await request('https://cdn.jsdelivr.net/loading/index.html'),
		undefined
	);
	assert.equal(fetched.length, 1);
});

test('static worker evaluates synced DNR rules and bridged webRequest decisions for proxied subresources', async () => {
	const dnrSource = await readFile(
		new URL('../../public/dnr-sw.js', import.meta.url),
		'utf8'
	);
	const handlers = {};
	const bridged = [];
	const client = {
		postMessage(message, ports) {
			bridged.push(message);
			const port = ports?.[0];
			if (port) {
				queueMicrotask(() => {
					try { port.postMessage({ decision: { cancel: true } }); } catch {}
				});
			}
		}
	};
	const self = {
		location: { origin: 'https://nebula.example' },
		clients: {
			get: async () => client,
			claim: async () => {},
			matchAll: async () => [client]
		},
		skipWaiting: async () => {},
		addEventListener(type, handler) {
			handlers[type] = handler;
		}
	};
	const context = {
		self,
		$scramjetController: {
			shouldRoute: () => true,
			route: async () =>
				new Response('proxied-body', {
					status: 200,
					headers: { 'x-a': '1', 'content-type': 'text/plain' }
				})
		},
		Headers,
		MessageChannel,
		Request,
		Response,
		URL,
		console,
		setTimeout,
		clearTimeout
	};
	context.importScripts = (...scripts) => {
		for (const script of scripts) {
			if (script.includes('dnr-sw')) vm.runInContext(dnrSource, context);
		}
	};
	vm.createContext(context);
	vm.runInContext(workerSource, context);

	const proxied = real =>
		`https://nebula.example/study/science/ctrl1/frame1/${encodeURIComponent(real)}`;
	async function fetchProxied(real) {
		let result;
		handlers.fetch({
			request: new Request(proxied(real)),
			clientId: 'tab1',
			respondWith(promise) {
				result = Promise.resolve(promise);
			},
			waitUntil() {}
		});
		return result;
	}

	// No rules synced yet: requests pass through to the proxy route.
	assert.equal((await fetchProxied('https://ads.example/banner.js')).status, 200);

	handlers.message({
		data: {
			type: 'superfission:dnr-sync',
			snapshot: {
				version: 1,
				rules: [
					{
						extId: 'ext1',
						kind: 'dynamic',
						rule: {
							id: 1,
							action: { type: 'block' },
							condition: { urlFilter: '*ads.example*' }
						}
					},
					{
						extId: 'ext1',
						kind: 'dynamic',
						rule: {
							id: 2,
							action: {
								type: 'modifyHeaders',
								responseHeaders: [
									{ header: 'x-test', operation: 'set', value: 'yes' }
								]
							},
							condition: { urlFilter: '*example.com/ok*' }
						}
					}
				]
			}
		}
	});

	const blocked = await fetchProxied('https://ads.example/banner.js');
	assert.equal(blocked.status, 403, 'DNR block rule applies in the worker');

	// Production URLs use Nebula's Base32 codec (Loader.astro), not
	// encodeURIComponent: the same block must fire for a Base32 segment.
	{
		let base32Result;
		handlers.fetch({
			request: new Request(
				'https://nebula.example/study/science/ctrl1/frame1/NB2HI4DTHIXS6YLEOMXGK6DBNVYGYZJPMJQW43TFOIXGU4Y'
			),
			clientId: 'tab1',
			respondWith(promise) {
				base32Result = Promise.resolve(promise);
			},
			waitUntil() {}
		});
		assert.equal((await base32Result).status, 403, 'DNR block applies to Base32-codec proxied URLs');
	}

	const modified = await fetchProxied('https://example.com/ok');
	assert.equal(modified.status, 200);
	assert.equal(modified.headers.get('x-test'), 'yes', 'DNR response header op applies');
	assert.equal(await modified.text(), 'proxied-body');

	// Live webRequest: the SW bridges to the client and honors cancel.
	handlers.message({
		data: {
			type: 'superfission:webrequest-sync',
			armedEvents: ['onBeforeRequest'],
			prefilterHosts: ['*']
		}
	});
	const bridgedBlock = await fetchProxied('https://www.example.com/anything.js');
	assert.equal(bridgedBlock.status, 403, 'webRequest cancel from the client blocks');
	assert.ok(
		bridged.some(m => m.type === 'superfission:webrequest-query' && m.event === 'onBeforeRequest'),
		'worker bridged an onBeforeRequest query to the client'
	);
});

test('Scramjet controller keeps its encoded navigation prefix beneath the package root', async () => {
	const loader = await readFile(
		new URL('../components/settings/Loader.astro', import.meta.url),
		'utf8'
	);
	const { staticAssetLocation } = await import('./staticAssetLocation.ts');
	const expression = loader.match(/^\s*prefix:\s*(.+),\s*$/m)?.[1];
	assert.ok(expression, 'controller config supplies a prefix');
	const resolvePrefix = new Function(
		'staticAssetLocation',
		'location',
		`return (${expression});`
	);
	const page =
		'https://cdn.jsdelivr.net/gh/TwiLabs/n4x8p1kd@0b8b6fb/en_US/games/index.svg';
	assert.equal(
		resolvePrefix(staticAssetLocation, { href: page }),
		'/gh/TwiLabs/n4x8p1kd@0b8b6fb/study/science/'
	);
	assert.equal(
		resolvePrefix(staticAssetLocation, {
			href: 'https://nebula.example/en_US/'
		}),
		'/study/science/'
	);
});

test('static worker answers 502 (not a rejected fetch) when the transport route fails', async () => {
	const handlers = {};
	const self = {
		location: { origin: 'https://nebula.example' },
		clients: {
			get: async () => null,
			claim: async () => {},
			matchAll: async () => []
		},
		skipWaiting: async () => {},
		addEventListener(type, handler) {
			handlers[type] = handler;
		}
	};
	const context = {
		self,
		$scramjetController: {
			shouldRoute: () => true,
			route: async () => {
				throw new Error('Request failed with error code 35: SSL connect error');
			}
		},
		Headers,
		MessageChannel,
		Request,
		Response,
		URL,
		console: { error() {}, log() {}, warn() {} },
		setTimeout,
		clearTimeout
	};
	context.importScripts = () => {};
	vm.createContext(context);
	vm.runInContext(workerSource, context);

	let result;
	handlers.fetch({
		request: new Request(
			`https://nebula.example/study/science/ctrl1/frame1/${encodeURIComponent('https://chromewebstore.google.com/')}`
		),
		clientId: 'tab1',
		respondWith(promise) {
			result = Promise.resolve(promise);
		},
		waitUntil() {}
	});
	const response = await result;
	assert.equal(response.status, 502);
	assert.match(await response.text(), /could not fetch that resource/);
});
