import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import vm from 'node:vm';

const source = await readFile(
	new URL('../../public/sw.js', import.meta.url),
	'utf8'
);
const root = 'https://nebula.example/';
const packageRoot = 'https://cdn.jsdelivr.net/gh/TwiLabs/nebula@abc1234/';
const asset = '_astro/app.AbCd1234.js';

function cacheStorage() {
	const stores = new Map();
	return {
		stores,
		async keys() {
			return [...stores.keys()];
		},
		async delete(name) {
			return stores.delete(name);
		},
		async open(name) {
			if (!stores.has(name)) {
				const entries = new Map();
				stores.set(name, {
					entries,
					async match(request) {
						const entry = entries.get(request.url);
						if (!entry) return undefined;
						const vary = entry.response.headers.get('vary') || '';
						if (
							vary.split(',').some(header =>
								header && entry.request.headers.get(header.trim()) !==
									request.headers.get(header.trim())
							)
						)
							return undefined;
						return entry.response.clone();
					},
					async put(request, response) {
						entries.set(request.url, {
							request: request.clone(), response: response.clone()
						});
					},
					async keys() {
						return [...entries.values()].map(entry => entry.request.clone());
					},
					async delete(request) {
						return entries.delete(request.url);
					}
				});
			}
			return stores.get(name);
		}
	};
}

function createWorker({
	scope = root,
	storage = cacheStorage(),
	network = () => new Response('export const ready = true;', {
		headers: { 'content-type': 'application/javascript' }
	}),
	shouldRoute = () => false
} = {}) {
	const handlers = {};
	const fetched = [];
	let claims = 0;
	const self = {
		location: new URL('sw.js', scope),
		registration: { scope },
		clients: {
			claim: async () => { claims++; }
		},
		skipWaiting: async () => {},
		addEventListener(type, handler) {
			handlers[type] = handler;
		}
	};
	vm.runInNewContext(source, {
		self,
		caches: storage,
		setTimeout,
		clearTimeout,
		importScripts() {},
		$scramjetController: {
			shouldRoute,
			route: () => new Response('proxied')
		},
		URL,
		Headers,
		Request,
		Response,
		fetch: async request => {
			fetched.push(request);
			return network(request);
		}
	});
	function dispatch(type, request) {
		const lifetime = [];
		let response;
		handlers[type]({
			request,
			respondWith(value) {
				response = Promise.resolve(value);
			},
			waitUntil(value) {
				lifetime.push(Promise.resolve(value));
			}
		});
		return { response, done: () => Promise.all(lifetime) };
	}
	function request(path = asset, init) {
		return dispatch('fetch', path instanceof Request
			? path : new Request(new URL(path, scope), init));
	}
	async function load(path = asset, init) {
		const pending = request(path, init);
		const response = await pending.response;
		await pending.done();
		return response;
	}
	return {
		storage, fetched, request, load,
		activate: () => dispatch('activate'), claims: () => claims
	};
}

for (const scope of [root, packageRoot]) {
	test(`fingerprinted assets are reused without another fetch in ${scope}`, async () => {
		const worker = createWorker({ scope });
		const request = new Request(new URL(asset, scope));
		const first = await worker.load(request);
		assert.equal(first.status, 200);
		assert.equal(first.headers.get('content-type'), 'application/javascript');
		assert.equal(await first.text(), 'export const ready = true;');
		assert.equal(await (await worker.load()).text(), 'export const ready = true;');
		assert.equal(worker.fetched.length, 1);
		assert.equal(worker.fetched[0], request, 'network fetch preserves the original request');
		await worker.load('_astro/app.EfGh5678.js');
		assert.equal(worker.fetched.length, 2, 'a new content hash fetches new content');
	});
}

test('fingerprinted styles, fonts and images are cacheable', async () => {
	const worker = createWorker();
	for (const path of [
		'_astro/page.AbCd1234.css', '_astro/font.AbCd1234.woff2',
		'_astro/icons/logo.AbCd1234.svg'
	]) {
		await worker.load(path);
		await worker.load(path);
	}
	assert.equal(worker.fetched.length, 3);
});

test('stale hashed assets under @latest are remapped to the current build', async () => {
	const latestScope = 'https://cdn.jsdelivr.net/gh/3mpr/Superfission@latest/dist/';
	const worker = createWorker({
		scope: latestScope,
		network: (req) => {
			const url = typeof req === 'string' ? req : req.url;
			if (url.endsWith('/index.html')) {
				return new Response('<link href="./_astro/Layout.NewHash12.css"><script src="./_astro/app.NewHash12.js"></script>', {
					headers: { 'content-type': 'text/html; charset=utf-8' }
				});
			}
			if (url.includes('Layout.NewHash12.css')) {
				return new Response('body{color:red}', { headers: { 'content-type': 'text/plain' } });
			}
			return new Response('Couldn\'t find the requested file', {
				status: 404,
				headers: { 'content-type': 'text/plain; charset=utf-8' }
			});
		}
	});
	const response = await worker.load('_astro/Layout.OldHash12.css');
	assert.equal(response.status, 200, 'dead hashed asset is remapped instead of the CDN text/plain 404');
	assert.equal(response.headers.get('content-type'), 'text/css; charset=utf-8', 'stylesheet MIME is corrected');
	assert.equal(await response.text(), 'body{color:red}');
	const fetchedAfterRemap = worker.fetched.length;
	const cached = await worker.load('_astro/Layout.OldHash12.css');
	assert.equal(await cached.text(), 'body{color:red}');
	assert.equal(worker.fetched.length, fetchedAfterRemap, 'remapped asset is cached under the stale request URL');
});

test('package entry documents are revalidated passthroughs', async () => {
	const worker = createWorker({
		network: () => new Response('<svg>app</svg>', { headers: { 'content-type': 'application/xml' } })
	});
	const response = await worker.load('index.xml');
	assert.equal(response.status, 200);
	assert.equal(await response.text(), '<svg>app</svg>');
	assert.equal(worker.fetched.length, 1);
});

test('mutable, queried, cross-origin and out-of-scope assets are untouched', async () => {
	const worker = createWorker({ scope: packageRoot });
	for (const path of [
		'_astro/app.js', '_astro/app.short.js', '_astro/app.AbCd1234.js.map',
		'scram/scramjet.js', 'scram/scramjet.wasm', 'scram-controller/controller.api.js',
		'sw.js', 'marketplace-config.js', 'nebula.css', 'icon-512.png',
		'study/science/_astro/app.AbCd1234.js', 'api/packages', 'packages/theme/style.css',
		`${asset}?v=1`, `https://elsewhere.example/${asset}`,
		new URL(`../sibling/${asset}`, packageRoot).href,
		new URL(`/_astro/app.AbCd1234.js`, packageRoot).href
	]) {
		assert.equal(worker.request(path).response, undefined, path);
	}
	assert.equal(worker.fetched.length, 0);
	assert.equal(worker.storage.stores.size, 0);
});

test('explicit request cache policies, ranges, validators and authorization bypass caching', async () => {
	const worker = createWorker();
	await worker.load();
	for (const init of [
		{ method: 'HEAD' }, { method: 'POST', body: 'data' },
		...['no-store', 'reload', 'no-cache'].map(cache => ({ cache })),
		...[['range', 'bytes=0-3'], ['authorization', 'Bearer token'],
			['cache-control', 'no-cache'], ['pragma', 'no-cache'],
			['if-none-match', 'etag'], ['if-modified-since', 'Mon, 01 Jan 2024 00:00:00 GMT'],
			['if-match', 'etag'], ['if-unmodified-since', 'Mon, 01 Jan 2024 00:00:00 GMT']]
			.map(([name, value]) => ({ headers: { [name]: value } }))
	]) {
		assert.equal(worker.request(asset, init).response, undefined, JSON.stringify(init));
	}
	const navigation = new Request(new URL(asset, root));
	Object.defineProperty(navigation, 'mode', { value: 'navigate' });
	assert.equal(worker.request(navigation).response, undefined);
	assert.equal(worker.fetched.length, 1, 'bypass requests do not use the warm worker cache');
});

test('proxy routing takes precedence over even fingerprinted assets', async () => {
	const worker = createWorker({ shouldRoute: () => true });
	assert.equal(await (await worker.load()).text(), 'proxied');
	assert.equal(worker.fetched.length, 0);
	assert.equal(worker.storage.stores.size, 0);
});

for (const [label, init] of [
	['404', { status: 404 }], ['500', { status: 500 }], ['partial content', { status: 206 }],
	['HTML fallback', { headers: { 'content-type': 'text/html; charset=utf-8' } }],
	['XHTML fallback', { headers: { 'content-type': 'application/xhtml+xml' } }],
	['no-store', { headers: { 'cache-control': 'public, no-store' } }],
	['private', { headers: { 'cache-control': 'private="Set-Cookie"' } }],
	['no-cache', { headers: { 'cache-control': 'public, no-cache' } }],
	['wildcard Vary', { headers: { vary: '*' } }]
]) {
	test(`${label} responses are returned intact but never cached`, async () => {
		const worker = createWorker({ network: () => new Response('network body', init) });
		for (let count = 0; count < 2; count++) {
			const response = await worker.load();
			assert.equal(response.status, init.status || 200);
			assert.equal(await response.text(), 'network body');
		}
		assert.equal(worker.fetched.length, 2);
	});
}

test('redirected 200 responses are not cached under the original URL', async () => {
	const worker = createWorker({ network: () => {
		const response = new Response('redirect target');
		Object.defineProperty(response, 'redirected', { value: true });
		return response;
	} });
	await worker.load();
	await worker.load();
	assert.equal(worker.fetched.length, 2);
});

test('cache matching preserves Vary request headers', async () => {
	const worker = createWorker({ network: request => new Response(request.headers.get('accept-language'), {
		headers: { vary: 'Accept-Language' }
	}) });
	for (const language of ['en', 'en', 'jp', 'jp']) {
		assert.equal(await (await worker.load(asset, { headers: { 'accept-language': language } })).text(), language);
	}
	assert.equal(worker.fetched.length, 2);
});

test('cache writes run in the event lifetime without delaying the response', async () => {
	const storage = cacheStorage();
	const cache = await storage.open(`nebula-static:${root}:v1`);
	const put = cache.put;
	let release;
	const gate = new Promise(resolve => { release = resolve; });
	cache.put = async (...args) => { await gate; return put(...args); };
	const worker = createWorker({ storage });
	const pending = worker.request();
	try {
		assert.equal(await (await pending.response).text(), 'export const ready = true;');
		let completed = false;
		const done = pending.done().then(() => { completed = true; });
		await Promise.resolve();
		assert.equal(completed, false);
		release();
		await done;
		await worker.load();
		assert.equal(worker.fetched.length, 1);
	} finally {
		release();
		await pending.done();
	}
});

test('cached assets remain available if a later network request would fail', async () => {
	let offline = false;
	const worker = createWorker({ network: () => {
		if (offline) throw new Error('offline');
		return new Response('cached');
	} });
	await worker.load();
	offline = true;
	assert.equal(await (await worker.load()).text(), 'cached');
	assert.equal(worker.fetched.length, 1);
	const pending = worker.request('_astro/new.EfGh5678.js');
	await assert.rejects(pending.response, /offline/);
	await pending.done();
});

for (const failure of ['open', 'match', 'put', 'keys', 'delete']) {
	test(`cache ${failure} failures do not fail or refetch the network response`, async () => {
		const storage = cacheStorage();
		const cache = await storage.open(`nebula-static:${root}:v1`);
		if (failure === 'delete') {
			for (let index = 0; index < 129; index++) {
				await cache.put(new Request(new URL(`_astro/seed${index}.AbCd1234.js`, root)), new Response('seed'));
			}
		}
		(failure === 'open' ? storage : cache)[failure] = async () => { throw new Error('storage unavailable'); };
		const worker = createWorker({ storage });
		assert.equal(await (await worker.load()).text(), 'export const ready = true;');
		assert.equal(worker.fetched.length, 1);
	});
}

test('missing CacheStorage leaves static assets to normal browser fetching', async () => {
	const worker = createWorker({ storage: null });
	// A missing global is represented by undefined, not an open() failure.
	const handlers = {};
	vm.runInNewContext(source, {
		self: { registration: { scope: root }, addEventListener(type, handler) { handlers[type] = handler; } },
		importScripts() {}, URL, $scramjetController: { shouldRoute: () => false }
	});
	let intercepted = false;
	handlers.fetch({ request: new Request(new URL(asset, root)), respondWith() { intercepted = true; } });
	assert.equal(intercepted, false);
	assert.equal(await (await worker.load()).text(), 'export const ready = true;', 'unusable storage also falls back');
});

test('cache growth is bounded by evicting the oldest entries', async () => {
	const worker = createWorker();
	for (let index = 0; index < 130; index++) await worker.load(`_astro/chunk${index}.AbCd1234.js`);
	const cache = [...worker.storage.stores.values()][0];
	assert.equal(cache.entries.size, 128);
	assert.equal(cache.entries.has(new URL('_astro/chunk0.AbCd1234.js', root).href), false);
	assert.equal(cache.entries.has(new URL('_astro/chunk1.AbCd1234.js', root).href), false);
	assert.equal(cache.entries.has(new URL('_astro/chunk2.AbCd1234.js', root).href), true);
});

test('activation cleans only obsolete cache versions owned by the exact scope', async () => {
	const storage = cacheStorage();
	const current = `nebula-static:${root}:v1`;
	const old = `nebula-static:${root}:v0`;
	const nested = `nebula-static:${root}nested/:v0`;
	for (const name of [current, old, nested, 'unrelated-cache']) await storage.open(name);
	const worker = createWorker({ storage });
	await worker.activate().done();
	assert.equal(worker.claims(), 1);
	assert.deepEqual(await storage.keys(), [current, nested, 'unrelated-cache']);
});

test('different package scopes never share a static cache', async () => {
	const storage = cacheStorage();
	const first = createWorker({ storage, scope: packageRoot });
	const second = createWorker({ storage, scope: packageRoot.replace('abc1234', 'def5678') });
	await first.load();
	await second.load();
	assert.equal(storage.stores.size, 2);
	assert.equal(first.fetched.length, 1);
	assert.equal(second.fetched.length, 1);
});

for (const failure of ['keys', 'delete']) {
	test(`activation tolerates cache cleanup ${failure} failures`, async () => {
		const storage = cacheStorage();
		await storage.open(`nebula-static:${root}:v0`);
		storage[failure] = async () => { throw new Error('storage unavailable'); };
		const worker = createWorker({ storage });
		await worker.activate().done();
		assert.equal(worker.claims(), 1);
	});
}
