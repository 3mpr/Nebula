import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Load the plain-JS SW evaluator the way importScripts would: run the file
// in a fresh context whose globalThis is a plain object, then read SF_DNR.
const code = readFileSync(new URL('../../../public/dnr-sw.js', import.meta.url), 'utf8');
const context = { globalThis: {}, console };
vm.createContext(context);
vm.runInContext(code, context, { filename: 'dnr-sw.js' });
const SF_DNR = context.globalThis.SF_DNR;
assert.ok(SF_DNR, 'globalThis.SF_DNR is exposed');

// Objects created inside the vm realm fail deepStrictEqual prototype checks
// against host-realm literals, so normalize through JSON first.
const plain = (value) => JSON.parse(JSON.stringify(value));

const entry = (extId, rule, kind = 'static', rulesetId) => {
	const wrapped = { extId, kind, rule };
	if (rulesetId) wrapped.rulesetId = rulesetId;
	return wrapped;
};
const engineOf = (...entries) => SF_DNR.compile({ version: 1, rules: entries });
const blockRule = (id, condition, extra = {}) => ({
	id,
	action: { type: 'block' },
	condition,
	...extra
});

test('exposes the SF_DNR API', () => {
	for (const name of [
		'compile',
		'evaluate',
		'applyHeaderOps',
		'decodeProxiedUrl',
		'framePrefixOf',
		'proxiedUrlFor',
		'resourceTypeFromDestination'
	]) {
		assert.equal(typeof SF_DNR[name], 'function', name);
	}
});

test('urlFilter: leading | anchor pins to the start (no subdomain smuggling)', () => {
	const engine = engineOf(
		entry('ext-a', blockRule(1, { urlFilter: '|https://tracker.example/*' }))
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://tracker.example/pixel.gif' }).action,
		'block'
	);
	// A subdomain does not satisfy a start-anchored host filter.
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://sub.tracker.example/pixel.gif' }).action,
		null
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'http://tracker.example/pixel.gif' }).action,
		null
	);
});

test('urlFilter: trailing | anchor pins to the end', () => {
	const engine = engineOf(entry('ext-a', blockRule(1, { urlFilter: 'ads.js|' })));
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js' }).action,
		'block'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js?v=1' }).action,
		null
	);
});

test('urlFilter: * wildcard matches a subdomain host', () => {
	const engine = engineOf(
		entry('ext-a', blockRule(1, { urlFilter: '*://*.example.com/*' }))
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://sub.example.com/x.js' }).action,
		'block'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com/x.js' }).action,
		null
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://badexample.com/x.js' }).action,
		null
	);
});

test('urlFilter: ^ separator matches /, ?, or end — not a word char, -, . or %', () => {
	const engine = engineOf(entry('ext-a', blockRule(1, { urlFilter: 'example.com^' })));
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com/path' }).action,
		'block'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com' }).action,
		'block'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com?x=1' }).action,
		'block'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.comedy/path' }).action,
		null
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com-foo/path' }).action,
		null
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com.foo/path' }).action,
		null
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com%2ffoo/path' }).action,
		null
	);
});

test('urlFilter: case-insensitive by default, sensitive when requested', () => {
	const loose = engineOf(entry('ext-a', blockRule(1, { urlFilter: '*TRACKER*' })));
	assert.equal(
		SF_DNR.evaluate(loose, { url: 'https://x.com/tracker.js' }).action,
		'block'
	);
	const strict = engineOf(
		entry(
			'ext-a',
			blockRule(1, { urlFilter: '*TRACKER*', isUrlFilterCaseSensitive: true })
		)
	);
	assert.equal(
		SF_DNR.evaluate(strict, { url: 'https://x.com/tracker.js' }).action,
		null
	);
	assert.equal(
		SF_DNR.evaluate(strict, { url: 'https://x.com/TRACKER.js' }).action,
		'block'
	);
});

test('domain suffix matching requires a dot boundary (requestDomains)', () => {
	const engine = engineOf(
		entry(
			'ext-a',
			blockRule(1, { urlFilter: '*track*', requestDomains: ['example.com'] })
		),
		entry(
			'ext-a',
			blockRule(2, {
				urlFilter: '*beacon*',
				excludedRequestDomains: ['good.example']
			})
		)
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://ads.example.com/track.js' }).action,
		'block'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com/track.js' }).action,
		'block'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://badexample.com/track.js' }).action,
		null
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://example.com.evil.com/track.js' }).action,
		null
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://t.com/beacon.gif' }).action,
		'block'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://good.example/beacon.gif' }).action,
		null
	);
});

test('regexFilter + \\1 and $1 regexSubstitution redirects', () => {
	const engine = engineOf(
		entry('ext-a', {
			id: 1,
			action: {
				type: 'redirect',
				redirect: { regexSubstitution: 'https://cdn.example/\\1.js' }
			},
			condition: { regexFilter: 'ads-(\\d+)\\.js' }
		}),
		entry('ext-a', {
			id: 2,
			action: {
				type: 'redirect',
				redirect: { regexSubstitution: 'https://cdn.example/$1.png' }
			},
			condition: { regexFilter: 'img-(\\w+)\\.png' }
		})
	);
	const backslash = SF_DNR.evaluate(engine, {
		url: 'https://x.com/ads-42.js',
		resourceType: 'script'
	});
	assert.equal(backslash.action, 'redirect');
	assert.equal(backslash.redirectUrl, 'https://cdn.example/42.js');
	const dollar = SF_DNR.evaluate(engine, {
		url: 'https://x.com/img-cat.png',
		resourceType: 'image'
	});
	assert.equal(dollar.redirectUrl, 'https://cdn.example/cat.png');
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://x.com/ads-x.js' }).action,
		null
	);
});

test('redirect: literal url and extensionPath', () => {
	const engine = engineOf(
		entry('ext-a', {
			id: 1,
			action: { type: 'redirect', redirect: { url: 'https://example.com/blocked' } },
			condition: { urlFilter: '*ads.js' }
		}),
		entry('ext-b', {
			id: 2,
			action: { type: 'redirect', redirect: { extensionPath: '/blocked.html' } },
			condition: { urlFilter: '|https://ext-track.' }
		})
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js' }).redirectUrl,
		'https://example.com/blocked'
	);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://ext-track.example/x' }).redirectUrl,
		'chrome-extension://ext-b/blocked.html'
	);
});

test('upgradeScheme redirects http to https', () => {
	const engine = engineOf(
		entry('ext-a', {
			id: 1,
			action: { type: 'upgradeScheme' },
			condition: { urlFilter: '*insecure*' }
		})
	);
	const verdict = SF_DNR.evaluate(engine, {
		url: 'http://x.com/insecure',
		resourceType: 'main_frame'
	});
	assert.equal(verdict.action, 'redirect');
	assert.equal(verdict.redirectUrl, 'https://x.com/insecure');
	assert.deepEqual(plain(verdict.matched), [
		{ extId: 'ext-a', ruleId: 1, priority: 1, action: 'redirect', kind: 'static' }
	]);
});

test('initiatorDomains mismatch, legacy domains, and exclusions', () => {
	const engine = engineOf(
		entry(
			'ext-a',
			blockRule(1, { urlFilter: '*tracker*', initiatorDomains: ['example.com'] })
		),
		entry('ext-a', blockRule(2, { urlFilter: '*legacy*', domains: ['legacy.example'] })),
		entry(
			'ext-a',
			blockRule(3, {
				urlFilter: '*beacon*',
				excludedInitiatorDomains: ['good.example']
			})
		),
		entry(
			'ext-a',
			blockRule(4, { urlFilter: '*pixel*', excludedDomains: ['excluded.example'] })
		)
	);
	const at = (url, initiator) => SF_DNR.evaluate(engine, { url, initiator }).action;
	assert.equal(at('https://t.com/tracker.js', 'https://sub.example.com/p'), 'block');
	assert.equal(at('https://t.com/tracker.js', 'https://example.com/p'), 'block');
	assert.equal(at('https://t.com/tracker.js', 'https://other.com/p'), null);
	assert.equal(at('https://t.com/tracker.js', 'https://badexample.com/p'), null);
	assert.equal(at('https://t.com/tracker.js', undefined), null);
	assert.equal(at('https://t.com/legacy.js', 'https://app.legacy.example/p'), 'block');
	assert.equal(at('https://t.com/legacy.js', 'https://other.com/p'), null);
	assert.equal(at('https://t.com/beacon.gif', 'https://good.example/'), null);
	assert.equal(at('https://t.com/beacon.gif', 'https://bad.example/'), 'block');
	assert.equal(at('https://t.com/pixel.gif', 'https://excluded.example/'), null);
	assert.equal(at('https://t.com/pixel.gif', 'https://other.example/'), 'block');
});

test('resourceTypes gating and excludedResourceTypes', () => {
	const engine = engineOf(
		entry(
			'ext-a',
			blockRule(1, {
				urlFilter: '*track*',
				resourceTypes: ['script', 'image']
			})
		),
		entry(
			'ext-a',
			blockRule(2, {
				urlFilter: '*beacon*',
				excludedResourceTypes: ['main_frame']
			})
		),
		entry(
			'ext-a',
			blockRule(3, {
				urlFilter: '*ping*',
				resourceTypes: ['xmlhttprequest']
			})
		)
	);
	const at = (url, resourceType) =>
		SF_DNR.evaluate(engine, { url, resourceType }).action;
	assert.equal(at('https://x.com/track.js', 'script'), 'block');
	assert.equal(at('https://x.com/track.js', 'image'), 'block');
	assert.equal(at('https://x.com/track.js', 'stylesheet'), null);
	assert.equal(at('https://x.com/track.js', undefined), null);
	assert.equal(at('https://x.com/beacon.gif', 'image'), 'block');
	assert.equal(at('https://x.com/beacon.gif', 'main_frame'), null);
	assert.equal(at('https://x.com/ping', 'XHR'), 'block');
	assert.equal(at('https://x.com/ping', 'ping'), null);
});

test('requestMethods are case-insensitive; exclusions apply', () => {
	const engine = engineOf(
		entry(
			'ext-a',
			blockRule(1, { urlFilter: '*track*', requestMethods: ['get'] })
		),
		entry(
			'ext-a',
			blockRule(2, { urlFilter: '*beacon*', excludedRequestMethods: ['POST'] })
		)
	);
	const at = (url, method) => SF_DNR.evaluate(engine, { url, method }).action;
	assert.equal(at('https://x.com/track.js', 'GET'), 'block');
	assert.equal(at('https://x.com/track.js', 'get'), 'block');
	assert.equal(at('https://x.com/track.js', 'POST'), null);
	assert.equal(at('https://x.com/beacon.gif', 'post'), null);
	assert.equal(at('https://x.com/beacon.gif', 'GET'), 'block');
});

test('tabIds enforced when known, ignored when -1 or unset', () => {
	const onlyTab = engineOf(
		entry('ext-a', blockRule(1, { urlFilter: '*ads*', tabIds: [7] }))
	);
	const notTab = engineOf(
		entry('ext-a', blockRule(1, { urlFilter: '*ads*', excludedTabIds: [7] }))
	);
	const at = (engine, tabId) =>
		SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js', tabId }).action;
	assert.equal(at(onlyTab, 7), 'block');
	assert.equal(at(onlyTab, 9), null);
	assert.equal(at(onlyTab, -1), 'block');
	assert.equal(at(onlyTab, undefined), 'block');
	assert.equal(at(notTab, 7), null);
	assert.equal(at(notTab, 8), 'block');
	assert.equal(at(notTab, -1), 'block');
});

test('priority wins over action rank', () => {
	const engine = engineOf(
		entry('ext-a', blockRule(1, { urlFilter: '*ads*' })),
		entry(
			'ext-a',
			{
				id: 2,
				priority: 9,
				action: { type: 'redirect', redirect: { url: 'https://example.com/ok' } },
				condition: { urlFilter: '*ads*' }
			},
			'dynamic'
		)
	);
	const verdict = SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js' });
	assert.equal(verdict.action, 'redirect');
	assert.equal(verdict.redirectUrl, 'https://example.com/ok');
	assert.deepEqual(plain(verdict.matched), [
		{ extId: 'ext-a', ruleId: 2, priority: 9, action: 'redirect', kind: 'dynamic' },
		{ extId: 'ext-a', ruleId: 1, priority: 1, action: 'block', kind: 'static' }
	]);
});

test('allow at higher priority beats block; block wins a priority tie', () => {
	const boosted = engineOf(
		entry('ext-a', blockRule(1, { urlFilter: '*ads*' })),
		entry('ext-a', {
			id: 2,
			priority: 10,
			action: { type: 'allow' },
			condition: { urlFilter: '*ads*' }
		})
	);
	const verdict = SF_DNR.evaluate(boosted, { url: 'https://x.com/ads.js' });
	assert.equal(verdict.action, 'allow');
	assert.deepEqual(plain(verdict.requestHeaderOps), []);
	assert.deepEqual(plain(verdict.responseHeaderOps), []);

	const tie = engineOf(
		entry('ext-a', {
			id: 1,
			action: { type: 'allow' },
			condition: { urlFilter: '*ads*' }
		}),
		entry('ext-a', blockRule(2, { urlFilter: '*ads*' }))
	);
	assert.equal(SF_DNR.evaluate(tie, { url: 'https://x.com/ads.js' }).action, 'block');
});

test('load order breaks exact ties', () => {
	const engine = engineOf(
		entry('ext-a', blockRule(1, { urlFilter: '*ads*' })),
		entry('ext-b', blockRule(2, { urlFilter: '*ads*' }))
	);
	const verdict = SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js' });
	assert.equal(verdict.matched[0].extId, 'ext-a');
	assert.equal(verdict.matched[0].ruleId, 1);
	assert.equal(verdict.matched[1].extId, 'ext-b');
});

test('modifyHeaders collects ops from all matching modifyHeaders rules', () => {
	const engine = engineOf(
		entry('ext-a', {
			id: 1,
			priority: 5,
			action: {
				type: 'modifyHeaders',
				requestHeaders: [{ header: 'X-Test', operation: 'set', value: '1' }],
				responseHeaders: [
					{ header: 'X-Resp', operation: 'append', value: 'yes' }
				]
			},
			condition: { urlFilter: '*ads*' }
		}),
		entry('ext-b', {
			id: 2,
			priority: 3,
			action: {
				type: 'modifyHeaders',
				requestHeaders: [
					{ header: 'X-Old', operation: 'remove' },
					{ header: 'X-Extra', operation: 'append', value: 'two' }
				],
				responseHeaders: []
			},
			condition: { urlFilter: '*ads*' }
		}),
		entry('ext-a', blockRule(3, { urlFilter: '*ads*' }))
	);
	const verdict = SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js' });
	assert.equal(verdict.action, 'modifyHeaders');
	// Priority desc: the priority-5 rule's ops come first.
	assert.deepEqual(plain(verdict.requestHeaderOps), [
		{ header: 'X-Test', operation: 'set', value: '1' },
		{ header: 'X-Old', operation: 'remove' },
		{ header: 'X-Extra', operation: 'append', value: 'two' }
	]);
	assert.deepEqual(plain(verdict.responseHeaderOps), [
		{ header: 'X-Resp', operation: 'append', value: 'yes' }
	]);
	assert.deepEqual(
		plain(verdict.matched).map((matched) => matched.ruleId),
		[1, 2, 3]
	);
});

test('no header ops when block wins (tie rank and higher priority)', () => {
	const modify = {
		id: 1,
		action: {
			type: 'modifyHeaders',
			requestHeaders: [{ header: 'X-Test', operation: 'set', value: '1' }]
		},
		condition: { urlFilter: '*ads*' }
	};
	const tie = engineOf(
		entry('ext-a', modify),
		entry('ext-a', blockRule(2, { urlFilter: '*ads*' }))
	);
	const tieVerdict = SF_DNR.evaluate(tie, { url: 'https://x.com/ads.js' });
	assert.equal(tieVerdict.action, 'block');
	assert.deepEqual(plain(tieVerdict.requestHeaderOps), []);
	assert.deepEqual(plain(tieVerdict.responseHeaderOps), []);

	const boosted = engineOf(
		entry('ext-a', { ...modify, priority: 1 }),
		entry('ext-a', blockRule(2, { urlFilter: '*ads*' }, { priority: 10 }))
	);
	const boostedVerdict = SF_DNR.evaluate(boosted, {
		url: 'https://x.com/ads.js'
	});
	assert.equal(boostedVerdict.action, 'block');
	assert.deepEqual(plain(boostedVerdict.requestHeaderOps), []);
});

test('allowAllRequests counts as allow', () => {
	const engine = engineOf(
		entry('ext-a', {
			id: 1,
			action: { type: 'allowAllRequests' },
			condition: { urlFilter: '*ads*' }
		})
	);
	const verdict = SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js' });
	assert.equal(verdict.action, 'allow');
	assert.deepEqual(plain(verdict.matched), [
		{ extId: 'ext-a', ruleId: 1, priority: 1, action: 'allow', kind: 'static' }
	]);
});

test('no match returns the null verdict shape', () => {
	const engine = engineOf(entry('ext-a', blockRule(1, { urlFilter: '*ads*' })));
	assert.deepEqual(plain(SF_DNR.evaluate(engine, { url: 'https://x.com/ok.js' })), {
		action: null,
		requestHeaderOps: [],
		responseHeaderOps: [],
		matched: []
	});
});

test('invalid rules are skipped and never throw (bad regex/id/action/extId)', () => {
	let engine;
	assert.doesNotThrow(() => {
		engine = engineOf(
			null,
			'junk',
			42,
			{ rule: blockRule(9, { urlFilter: '*noext*' }) },
			entry('ext-a', null),
			entry('ext-a', { action: { type: 'block' }, condition: { urlFilter: '*noid*' } }),
			entry('ext-a', blockRule('not-a-number', { urlFilter: '*badid*' })),
			entry('ext-a', { id: 3, action: { type: 'explode' }, condition: {} }),
			entry('ext-a', blockRule(4, { regexFilter: '(' })),
			entry('ext-a', blockRule(5, { regexFilter: '*ok*(' })),
			entry('ext-a', blockRule(2, { urlFilter: '*ok*' }))
		);
	});
	assert.equal(engine.rules.length, 1);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://x.com/ok.js' }).matched[0].ruleId,
		2
	);
	assert.equal(SF_DNR.evaluate(engine, { url: 'https://x.com/badid.js' }).action, null);
	assert.equal(SF_DNR.evaluate(engine, { url: 'https://x.com/noid.js' }).action, null);
	assert.equal(
		SF_DNR.evaluate(engine, { url: 'https://x.com/noext.js' }).action,
		null
	);
	assert.doesNotThrow(() => {
		SF_DNR.evaluate(engine, { url: 'https://x.com/ok(1).js' });
	});
});

test('compile/evaluate never throw on garbage snapshots or requests', () => {
	for (const garbage of [
		undefined,
		null,
		42,
		'junk',
		[],
		{},
		{ rules: 'nope' },
		{ rules: null },
		{ version: 1, rules: [null, 1, 'x', {}, { extId: 7 }, { extId: 'e', rule: 'x' }] }
	]) {
		let engine;
		assert.doesNotThrow(() => {
			engine = SF_DNR.compile(garbage);
		});
		assert.equal(SF_DNR.evaluate(engine, { url: 'https://x.com/ads.js' }).action, null);
	}
	const engine = engineOf(entry('ext-a', blockRule(1, { urlFilter: '*ads*' })));
	for (const badRequest of [undefined, null, 42, 'x', {}, { url: 42 }]) {
		assert.doesNotThrow(() => SF_DNR.evaluate(engine, badRequest));
	}
	assert.equal(SF_DNR.evaluate(null, null).action, null);
	assert.equal(SF_DNR.evaluate(undefined, { url: 'https://x.com/ads.js' }).action, null);
	assert.equal(SF_DNR.evaluate({}, { url: 'https://x.com/ads.js' }).action, null);
});

test('snapshot cap: rules beyond 50000 are dropped', () => {
	const entries = [];
	for (let i = 1; i <= 50000; i += 1) {
		entries.push(entry('ext-a', blockRule(i, { urlFilter: '*cap*' })));
	}
	entries.push(entry('ext-a', blockRule(50001, { urlFilter: '*cap*' })));
	const engine = SF_DNR.compile({ version: 1, rules: entries });
	assert.equal(engine.rules.length, 50000);
	const verdict = SF_DNR.evaluate(engine, { url: 'https://x.com/cap.js' });
	assert.equal(verdict.action, 'block');
	assert.equal(verdict.matched.length, 50000);
	assert.ok(verdict.matched.every((matched) => matched.ruleId !== 50001));
});

test('applyHeaderOps: set replaces case-insensitively, append adds, remove deletes', () => {
	const headers = [
		['X-One', 'a'],
		['x-two', 'b'],
		['X-One', 'c']
	];
	const replaced = SF_DNR.applyHeaderOps(headers, [
		{ header: 'x-one', operation: 'SET', value: 'z' }
	]);
	assert.deepEqual(plain(replaced), [
		['x-one', 'z'],
		['x-two', 'b']
	]);
	const appended = SF_DNR.applyHeaderOps(replaced, [
		{ header: 'X-Two', operation: 'append', value: 'd' }
	]);
	assert.deepEqual(plain(appended), [
		['x-one', 'z'],
		['x-two', 'b'],
		['X-Two', 'd']
	]);
	const removed = SF_DNR.applyHeaderOps(appended, [
		{ header: 'X-TWO', operation: 'remove' }
	]);
	assert.deepEqual(plain(removed), [['x-one', 'z']]);
	// set with no existing header appends at the end.
	assert.deepEqual(
		plain(SF_DNR.applyHeaderOps(removed, [{ header: 'X-New', operation: 'set', value: 'n' }])),
		[
			['x-one', 'z'],
			['X-New', 'n']
		]
	);
	// The input list is never mutated.
	assert.deepEqual(plain(headers), [
		['X-One', 'a'],
		['x-two', 'b'],
		['X-One', 'c']
	]);
});

test('applyHeaderOps ignores empty names/unknown ops and caps at 200 ops', () => {
	const headers = [['A', '1']];
	const out = SF_DNR.applyHeaderOps(headers, [
		{ header: '', operation: 'set', value: 'nope' },
		{ header: '   ', operation: 'append', value: 'nope' },
		{ header: 'B', operation: 'explode', value: 'nope' },
		null,
		'junk'
	]);
	assert.deepEqual(plain(out), [['A', '1']]);

	const ops = [];
	for (let i = 0; i < 200; i += 1) {
		ops.push({ header: 'X-Cap', operation: 'append', value: String(i) });
	}
	ops.push({ header: 'X-Extra', operation: 'append', value: 'late' });
	ops.push({ header: 'A', operation: 'remove' });
	const capped = SF_DNR.applyHeaderOps(headers, ops);
	assert.equal(capped.length, 201);
	assert.deepEqual(plain(capped[0]), ['A', '1']);
	assert.ok(!capped.some(([name]) => name === 'X-Extra'));
});

test('proxiedUrlFor + decodeProxiedUrl round-trip, including query', () => {
	const frame = 'https://nebula.example/study/science/abc123/def456/';
	const target = 'https://example.com/path/page.html';
	const proxied = SF_DNR.proxiedUrlFor(frame, target);
	// Production codec is RFC 4648 Base32 (Loader.astro), not
	// encodeURIComponent — vectors cross-checked with Python base64.b32encode.
	assert.equal(proxied, frame + 'NB2HI4DTHIXS6ZLYMFWXA3DFFZRW63JPOBQXI2BPOBQWOZJONB2G23A');
	assert.equal(SF_DNR.framePrefixOf(proxied), frame);
	assert.equal(SF_DNR.decodeProxiedUrl(proxied), target);
	// Non-Scramjet query params outside the segment are preserved;
	// Scramjet $QP params are stripped.
	assert.equal(
		SF_DNR.decodeProxiedUrl(proxied + '?token=abc&$io=https%3A%2F%2Fexample.com&$rfp=origin'),
		target + '?token=abc'
	);
	// A target whose own query was encoded survives intact.
	const withQuery = 'https://example.com/p?a=1&b=two words';
	assert.equal(SF_DNR.proxiedUrlFor(frame, withQuery), frame + 'NB2HI4DTHIXS6ZLYMFWXA3DFFZRW63JPOA7WCPJREZRD25DXN4QHO33SMRZQ');
	assert.equal(SF_DNR.decodeProxiedUrl(SF_DNR.proxiedUrlFor(frame, withQuery)), withQuery);
	// Legacy encodeURIComponent segments still decode (outer query kept, $QP stripped).
	const legacy = frame + encodeURIComponent(target);
	assert.equal(SF_DNR.decodeProxiedUrl(legacy), target);
	assert.equal(
		SF_DNR.decodeProxiedUrl(legacy + '?token=abc&$io=x'),
		target + '?token=abc'
	);
});

test('decodeProxiedUrl fallback scans the whole pathname; null otherwise', () => {
	assert.equal(
		SF_DNR.decodeProxiedUrl('https://proxy.example/prefix/https://real.example/page?x=1'),
		'https://real.example/page?x=1'
	);
	assert.equal(SF_DNR.decodeProxiedUrl('https://proxy.example/plain/path'), null);
	assert.equal(SF_DNR.decodeProxiedUrl('not a url'), null);
	assert.equal(SF_DNR.decodeProxiedUrl(''), null);
	assert.equal(SF_DNR.decodeProxiedUrl(null), null);
	assert.equal(SF_DNR.decodeProxiedUrl(42), null);
	assert.doesNotThrow(() => {
		assert.equal(SF_DNR.decodeProxiedUrl('https://proxy.example/%E0%A4%A'), null);
	});
});

test('framePrefixOf returns href up to the last segment slash', () => {
	assert.equal(
		SF_DNR.framePrefixOf('https://proxy.example/a/b/c?x=1#hash'),
		'https://proxy.example/a/b/'
	);
	assert.equal(SF_DNR.framePrefixOf('https://proxy.example/only'), 'https://proxy.example/');
	assert.equal(SF_DNR.framePrefixOf('not a url'), null);
	assert.equal(SF_DNR.framePrefixOf(''), null);
	assert.equal(SF_DNR.framePrefixOf(null), null);
	assert.equal(SF_DNR.framePrefixOf(undefined), null);
});

test('resourceTypeFromDestination mapping table', () => {
	const cases = [
		['document', 'navigate', 'main_frame'],
		['document', 'cors', 'main_frame'],
		['', 'navigate', 'main_frame'],
		['iframe', 'no-cors', 'sub_frame'],
		['script', '', 'script'],
		['image', '', 'image'],
		['style', '', 'stylesheet'],
		['font', '', 'font'],
		['audio', '', 'media'],
		['video', '', 'media'],
		['fetch', 'cors', 'xmlhttprequest'],
		['', 'cors', 'xmlhttprequest'],
		['', '', 'xmlhttprequest'],
		[undefined, undefined, 'xmlhttprequest'],
		['object', '', 'other'],
		['embed', '', 'other'],
		['worker', '', 'other'],
		['manifest', '', 'other'],
		['something-else', '', 'other']
	];
	for (const [destination, mode, expected] of cases) {
		assert.equal(
			SF_DNR.resourceTypeFromDestination(destination, mode),
			expected,
			`${String(destination)}/${String(mode)}`
		);
	}
});
