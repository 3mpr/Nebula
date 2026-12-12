import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import {
	acquireIsolatedWorld,
	createIsolatedWorld,
	hasIsolatedWorld,
	releaseIsolatedWorldsForDocument
} from './isolatedWorld.ts';

// runScripts: 'outside-only' is required for genuine intrinsics
// isolation: jsdom then gives every window (including the helper
// iframe's) its own vm context. Without it, jsdom windows share the
// Node realm's intrinsics and the pollution test below cannot hold.
// In-page scripts are not executed, which is fine: the implementation
// drives the helper realm through the parent-side window.eval API.
function makeDom() {
	const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
		url: 'https://example.com/page',
		runScripts: 'outside-only'
	});
	return { dom, win: dom.window, doc: dom.window.document };
}

test('world globals persist across evals and stay invisible to the host window', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({ hostWindow: win, hostDocument: doc });

	await world.eval('window.__probe = 41');
	assert.equal(win.__probe, undefined);
	assert.equal(await world.eval('window.__probe'), 41);
	// The scripting.ts return-style convention works too (baked fallback).
	assert.equal(await world.eval('return window.__probe'), 41);

	await world.eval('globalThis.__probe2 = 7');
	assert.equal(win.__probe2, undefined);
	assert.equal(await world.eval('globalThis.__probe2'), 7);
	assert.equal(await world.eval('self.__probe'), 41);

	world.dispose();
	dom.window.close();
});

test('document is the host document while window is the facade', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({ hostWindow: win, hostDocument: doc });

	const appended = await world.eval(
		"document.createElement('div').id='iso'; document.body.appendChild(document.createElement('span')); 'ok'"
	);
	assert.equal(appended, 'ok');
	assert.ok(doc.querySelector('span'), 'span appended via world must be in the host document');
	assert.equal(await world.eval('window.document===document'), true);
	assert.equal(await world.eval('return window.document === globalThis.document'), true);

	world.dispose();
	dom.window.close();
});

test('host constructors are destructured for instanceof checks', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({ hostWindow: win, hostDocument: doc });

	assert.equal(await world.eval("document.createElement('div') instanceof HTMLElement"), true);
	assert.equal(await world.eval("document.createElement('div') instanceof Element"), true);
	assert.equal(await world.eval("new Event('x') instanceof Event"), true);
	assert.equal(await world.eval("typeof MutationObserver"), 'function');

	world.dispose();
	dom.window.close();
});

test('chrome option is visible inside the world only', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({
		hostWindow: win,
		hostDocument: doc,
		chrome: { runtime: { id: 'ext-1' } }
	});

	assert.equal(await world.eval('chrome.runtime.id'), 'ext-1');
	assert.equal(await world.eval('return chrome.runtime.id'), 'ext-1');
	assert.equal(win.chrome, undefined);

	world.dispose();
	dom.window.close();
});

test('helper realm intrinsics are isolated from the host', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({ hostWindow: win, hostDocument: doc });

	assert.equal(await world.eval("Object.__polluted = 1; 'done'"), 'done');
	assert.equal(await world.eval('Object.__polluted'), 1);
	assert.equal(win.Object.__polluted, undefined);
	assert.equal(Object.__polluted, undefined);
	// Bare `Object` above is the helper realm's intrinsic; through the
	// facade, `window.Object` resolves to the host's (bound) function
	// per the facade contract, so only its type is asserted here.
	assert.equal(await world.eval('typeof window.Object'), 'function');

	world.dispose();
	dom.window.close();
});

test('args are available as __sfArgs__', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({ hostWindow: win, hostDocument: doc });

	assert.equal(await world.eval('__sfArgs__[0] + __sfArgs__[1]', [20, 22]), 42);
	assert.equal(await world.eval('return __sfArgs__[0] + __sfArgs__[1]', [20, 22]), 42);

	world.dispose();
	dom.window.close();
});

test('errors propagate as rejections', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({ hostWindow: win, hostDocument: doc });

	await assert.rejects(world.eval("throw new Error('nope')"), /nope/);
	await assert.rejects(world.eval("return (() => { throw new Error('nope-2'); })()"), /nope-2/);

	world.dispose();
	dom.window.close();
});

test('slow evals reject with the timeout error', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({
		hostWindow: win,
		hostDocument: doc,
		timeoutMs: 50
	});

	await assert.rejects(world.eval('new Promise((r) => setTimeout(r, 500))'), /timeout/);
	await assert.rejects(world.eval('return new Promise((r) => setTimeout(r, 500))'), /timeout/);

	world.dispose();
	dom.window.close();
});

test('helper iframe is hidden, unsandboxed, and removed on dispose', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({ hostWindow: win, hostDocument: doc });

	const iframe = doc.querySelector('iframe');
	assert.ok(iframe, 'helper iframe must be appended to the host document');
	assert.equal(iframe.getAttribute('sandbox'), null, 'helper iframe must not be sandboxed');
	assert.equal(iframe.getAttribute('aria-hidden'), 'true');
	assert.equal(iframe.getAttribute('tabindex'), '-1');
	assert.equal(iframe.style.display, 'none');
	assert.ok((iframe.getAttribute('srcdoc') || iframe.srcdoc || '').includes('doctype html'));

	assert.equal(world.disposed, false);
	world.dispose();
	assert.equal(world.disposed, true);
	assert.equal(doc.querySelector('iframe'), null, 'dispose must remove the helper iframe');
	await assert.rejects(world.eval('1'), /disposed/);

	dom.window.close();
});

test('acquireIsolatedWorld shares one world per document+key', async () => {
	const { dom, win, doc } = makeDom();

	assert.equal(hasIsolatedWorld(doc, 'a'), false);
	const [w1, w2] = await Promise.all([
		acquireIsolatedWorld(doc, win, 'a', { chrome: { runtime: { id: 'ext-a' } } }),
		acquireIsolatedWorld(doc, win, 'a')
	]);
	assert.equal(w1, w2, 'concurrent acquires with the same key must share the world');
	assert.equal(w1.id, w2.id);
	assert.equal(hasIsolatedWorld(doc, 'a'), true);
	// chrome opts are only applied on creation.
	assert.equal(await w1.eval('chrome.runtime.id'), 'ext-a');

	const w3 = await acquireIsolatedWorld(doc, win, 'a');
	assert.equal(w3, w1, 'later acquires with the same key must return the same world');

	const other = await acquireIsolatedWorld(doc, win, 'b');
	assert.notEqual(other, w1, 'a different key must be a different world');
	assert.notEqual(other.id, w1.id);
	assert.equal(await other.eval('typeof chrome'), 'undefined');

	releaseIsolatedWorldsForDocument(doc);
	assert.equal(hasIsolatedWorld(doc, 'a'), false);
	assert.equal(w1.disposed, true);
	assert.equal(other.disposed, true);
	await assert.rejects(w1.eval('1'), /disposed/);
	assert.equal(doc.querySelectorAll('iframe').length, 0, 'release must remove helper iframes');

	// Releasing again (unknown doc state) is a no-op, not a throw.
	releaseIsolatedWorldsForDocument(doc);

	dom.window.close();
});

test('top-level await works through the baked fallback', async () => {
	const { dom, win, doc } = makeDom();
	const world = await createIsolatedWorld({ hostWindow: win, hostDocument: doc });

	assert.equal(await world.eval('return await Promise.resolve(9)'), 9);

	world.dispose();
	dom.window.close();
});
