import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import {
	executeScriptInDocument,
	insertCssIntoDocument,
	removeCssFromDocument,
	serializeArgs
} from './scripting.ts';

function makeDom(runScripts = 'dangerously') {
	const dom = new JSDOM('<!DOCTYPE html><html><head></head><body></body></html>', {
		url: 'https://example.com/page',
		runScripts
	});
	return { dom, win: dom.window, doc: dom.window.document };
}

test('executeScriptInDocument resolves per-script values (legacy doc/win/args form)', async () => {
	const { doc, win } = makeDom();
	const values = await executeScriptInDocument(
		doc,
		win,
		[
			{ code: 'return window.__sfExtArgs__[0] + window.__sfExtArgs__[1];' },
			{ code: 'return "second";' }
		],
		[40, 2]
	);
	assert.deepEqual(values, [42, 'second']);
});

test('executeScriptInDocument resolves values with the (doc, scripts) form and per-script args', async () => {
	const { doc } = makeDom();
	const single = await executeScriptInDocument(doc, [{ code: 'return 7;' }]);
	assert.deepEqual(single, [7]);

	const withArgs = await executeScriptInDocument(doc, [
		{ code: 'return window.__sfExtArgs__.join("-");', args: ['a', 'b'] },
		{ code: 'return window.__sfExtArgs__[0];', args: [{ nested: [1, 2] }] }
	]);
	assert.equal(withArgs[0], 'a-b');
	// Objects come back from the jsdom realm, so compare by value via JSON.
	assert.deepEqual(JSON.parse(JSON.stringify(withArgs[1])), { nested: [1, 2] });
});

test('executeScriptInDocument rejects on a script throw after attempting every script', async () => {
	const { doc, win } = makeDom();
	await assert.rejects(
		executeScriptInDocument(doc, win, [
			{ code: "throw new Error('boom-one');" },
			{ code: "window.__secondAttempted = true; return 'second';" }
		]),
		/boom-one/
	);
	assert.equal(win.__secondAttempted, true);
});

test('executeScriptInDocument rejects when the sentinel never appears (CSP-blocked)', async () => {
	// With runScripts: 'outside-only' jsdom does not execute in-page
	// scripts, so the appended script never sets its sentinel: that is
	// the same observable outcome as a CSP-blocked inline script.
	const { doc, win } = makeDom('outside-only');
	await assert.rejects(
		executeScriptInDocument(doc, win, [{ code: 'return 1;' }]),
		/blocked \(possibly CSP\)/
	);
});

test('executeScriptInDocument rejects for a document with no appendable parent', async () => {
	const fakeDoc = { head: null, body: null, documentElement: null };
	await assert.rejects(
		executeScriptInDocument(fakeDoc, {}, [{ code: 'return 1;' }]),
		/no head\/body\/documentElement/
	);
});

test('serializeArgs rejects circular structures and BigInt values', () => {
	const circular = { name: 'loop' };
	circular.self = circular;
	assert.throws(() => serializeArgs(circular), /circular/);
	const circularList = [];
	circularList.push(circularList);
	assert.throws(() => serializeArgs([circularList]), /circular/);

	assert.throws(() => serializeArgs(10n), /bigint/);
	assert.throws(() => serializeArgs([1, 2n]), /bigint/);
	assert.throws(() => serializeArgs({ when: 10n }), /bigint/);

	assert.throws(() => serializeArgs(() => {}), /function/);
	assert.throws(() => serializeArgs(Symbol('s')), /symbol/);
	assert.throws(() => serializeArgs([undefined]), /undefined/);
});

test('serializeArgs serializes JSON values and escapes script terminators', () => {
	assert.equal(serializeArgs(undefined), 'undefined');
	assert.equal(serializeArgs([1, 'a', null, true]), '[1,"a",null,true]');
	assert.equal(serializeArgs({ a: [1, 2] }), '{"a":[1,2]}');
	const escaped = serializeArgs({ html: '</script><b>&</b>' });
	assert.ok(!escaped.includes('</script>'));
	assert.ok(escaped.includes('\\u003c/script\\u003e'));
	// The escapes are valid JSON string escapes, so the value round-trips.
	assert.deepEqual(JSON.parse(escaped), { html: '</script><b>&</b>' });
});

test('insertCssIntoDocument dedupes by content and removeCssFromDocument counts removals', async () => {
	const { doc } = makeDom();
	const cssA = 'body { color: red; }';
	const cssB = 'p { margin: 0; }';

	assert.equal(await insertCssIntoDocument(doc, [cssA, cssB, cssA]), 2);
	assert.equal(doc.querySelectorAll('style[data-sf-ext-css]').length, 2);

	// Already-present CSS is not added again.
	assert.equal(await insertCssIntoDocument(doc, [cssA]), 0);
	assert.equal(doc.querySelectorAll('style[data-sf-ext-css]').length, 2);

	// Removal counts the elements actually removed.
	assert.equal(await removeCssFromDocument(doc, [cssA, cssA]), 1);
	assert.equal(await removeCssFromDocument(doc, [cssA]), 0);
	assert.equal(doc.querySelectorAll('style[data-sf-ext-css]').length, 1);
	assert.ok(doc.querySelector('style')?.textContent.includes('margin: 0'));

	assert.equal(await removeCssFromDocument(doc, [cssB]), 1);
	assert.equal(doc.querySelectorAll('style[data-sf-ext-css]').length, 0);
});
