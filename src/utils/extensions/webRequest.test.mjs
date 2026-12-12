import assert from 'node:assert/strict';
import test from 'node:test';

const {
	WebRequestRegistry,
	isWebRequestEventName,
	sanitizeWebRequestDecision,
	matchesWebRequestFilter,
	prefilterHostsForPatterns
} = await import('./webRequest.ts');

const ALL_EVENTS = [
	'onBeforeRequest',
	'onBeforeSendHeaders',
	'onHeadersReceived',
	'onBeforeRedirect',
	'onCompleted',
	'onErrorOccurred'
];

test('isWebRequestEventName accepts only the six event names', () => {
	for (const event of ALL_EVENTS) {
		assert.equal(isWebRequestEventName(event), true, event);
	}
	for (const junk of ['', 'onbeforerequest', 'onBeforeRequest ', 'webRequest', null, undefined, 42, {}, []]) {
		assert.equal(isWebRequestEventName(junk), false, String(junk));
	}
	assert.doesNotThrow(() => isWebRequestEventName(Symbol('x')));
});

test('matchesWebRequestFilter: empty filter matches valid URLs only', () => {
	assert.equal(matchesWebRequestFilter([], 'https://example.com/a?b=1'), true);
	assert.equal(matchesWebRequestFilter([], 'not a url'), false);
	assert.equal(matchesWebRequestFilter([], ''), false);
	assert.equal(matchesWebRequestFilter([], null), false);
	assert.equal(matchesWebRequestFilter(null, 'https://example.com/'), true);
});

test('matchesWebRequestFilter: wildcard scheme, host suffix, and path glob', () => {
	const patterns = ['*://*.example.com/foo*'];
	assert.equal(matchesWebRequestFilter(patterns, 'https://example.com/foobar'), true);
	assert.equal(matchesWebRequestFilter(patterns, 'http://www.example.com/foo'), true);
	assert.equal(matchesWebRequestFilter(patterns, 'https://a.b.example.com/foo/bar?x=1'), true);
	assert.equal(matchesWebRequestFilter(patterns, 'ftp://www.example.com/foo'), false);
	assert.equal(matchesWebRequestFilter(patterns, 'https://badexample.com/foo'), false);
	assert.equal(matchesWebRequestFilter(patterns, 'https://example.com.evil.com/foo'), false);
	assert.equal(matchesWebRequestFilter(patterns, 'https://www.example.com/barfoo'), false);
	assert.equal(matchesWebRequestFilter(patterns, 'https://www.example.org/foo'), false);

	assert.equal(matchesWebRequestFilter(['*://example.com/*'], 'http://example.com/'), true);
	assert.equal(matchesWebRequestFilter(['*://example.com/*'], 'https://sub.example.com/'), false);
	assert.equal(matchesWebRequestFilter(['https://example.com/*'], 'http://example.com/'), false);
	assert.equal(matchesWebRequestFilter(['*://*/*'], 'https://anything.example/deep/path'), true);
	assert.equal(matchesWebRequestFilter(['<all_urls>'], 'ftp://files.example/readme.txt'), true);
	assert.equal(matchesWebRequestFilter(['<all_urls>'], 'https://example.com/'), true);
});

test('matchesWebRequestFilter: invalid patterns and URLs never match or throw', () => {
	assert.equal(matchesWebRequestFilter(['not a pattern'], 'https://example.com/'), false);
	assert.equal(
		matchesWebRequestFilter(['not a pattern', 'https://example.com/*'], 'https://example.com/x'),
		true
	);
	assert.equal(matchesWebRequestFilter(['https://example.com/*'], 'not a url'), false);
	assert.doesNotThrow(() => matchesWebRequestFilter([null, 42, {}], undefined));
	assert.equal(matchesWebRequestFilter([null, 42, {}], 'https://example.com/'), false);
});

test('addListener registers, derives blocking, and copies its inputs', () => {
	const registry = new WebRequestRegistry();
	const reg = registry.addListener(
		'ext-a',
		'onBeforeRequest',
		{ urls: ['*://*.example.com/*'] },
		['blocking', 'requestHeaders']
	);
	assert.deepEqual(reg, {
		id: 1,
		extId: 'ext-a',
		event: 'onBeforeRequest',
		urls: ['*://*.example.com/*'],
		extraInfoSpec: ['blocking', 'requestHeaders'],
		blocking: true
	});

	const plain = registry.addListener('ext-a', 'onCompleted');
	assert.equal(plain.id, 2);
	assert.deepEqual(plain.urls, []);
	assert.deepEqual(plain.extraInfoSpec, []);
	assert.equal(plain.blocking, false);

	// Bare array filter form; duplicate spec entries collapse.
	const bare = registry.addListener('ext-b', 'onBeforeSendHeaders', ['https://x.example/*'], [
		'requestHeaders',
		'requestHeaders'
	]);
	assert.deepEqual(bare.urls, ['https://x.example/*']);
	assert.deepEqual(bare.extraInfoSpec, ['requestHeaders']);

	// Mutating the returned copy must not corrupt the registry.
	reg.urls.push('https://evil.example/*');
	reg.extraInfoSpec.length = 0;
	const hits = registry.listenersFor('onBeforeRequest', { url: 'https://www.example.com/a' });
	assert.equal(hits.length, 1);
	assert.equal(hits[0].blocking, true);
	assert.equal(
		registry.listenersFor('onBeforeRequest', { url: 'https://evil.example/a' }).length,
		0
	);
});

test('addListener validates extId and event; ids increase and are never reused', () => {
	const registry = new WebRequestRegistry();
	assert.equal(registry.addListener('', 'onBeforeRequest'), null);
	assert.equal(registry.addListener('   ', 'onBeforeRequest'), null);
	assert.equal(registry.addListener(null, 'onBeforeRequest'), null);
	assert.equal(registry.addListener(42, 'onBeforeRequest'), null);
	assert.equal(registry.addListener('ext-a', 'onBogus'), null);
	assert.equal(registry.addListener('ext-a', null), null);
	assert.equal(registry.hasAnyListener(), false);

	const first = registry.addListener('ext-a', 'onBeforeRequest', ['https://a.example/*']);
	const second = registry.addListener('ext-b', 'onBeforeRequest', ['https://a.example/*']);
	assert.equal(second.id, first.id + 1);
	assert.equal(registry.removeListener('ext-a', 'onBeforeRequest', first.id), true);
	const third = registry.addListener('ext-a', 'onCompleted');
	assert.equal(third.id, second.id + 1);
});

test('addListener caps at 500 listeners per extension', () => {
	const registry = new WebRequestRegistry();
	for (let i = 0; i < 500; i += 1) {
		assert.notEqual(registry.addListener('ext-cap', 'onBeforeRequest'), null, `add #${i}`);
	}
	assert.equal(registry.addListener('ext-cap', 'onBeforeRequest'), null);
	// The cap is per extension.
	assert.notEqual(registry.addListener('ext-other', 'onBeforeRequest'), null);
	// Removing one frees a slot for that extension.
	const [first] = registry.listenersFor('onBeforeRequest', { url: 'https://x.example/' });
	assert.equal(registry.removeListener('ext-cap', 'onBeforeRequest', first.id), true);
	assert.notEqual(registry.addListener('ext-cap', 'onCompleted'), null);
});

test('listenersFor filters by event and URL in registration order', () => {
	const registry = new WebRequestRegistry();
	registry.addListener('ext-b', 'onBeforeRequest', ['https://b.example/*']);
	registry.addListener('ext-a', 'onBeforeRequest', ['*://*.example.com/*']);
	registry.addListener('ext-a', 'onCompleted', ['https://*.example.com/*']);
	registry.addListener('ext-c', 'onBeforeRequest');

	const hits = registry.listenersFor('onBeforeRequest', { url: 'https://www.example.com/x' });
	assert.deepEqual(
		hits.map((reg) => reg.extId),
		['ext-a', 'ext-c']
	);
	assert.deepEqual(
		registry.listenersFor('onBeforeRequest', { url: 'https://b.example/x' }).map((r) => r.extId),
		['ext-b', 'ext-c']
	);
	assert.deepEqual(
		registry.listenersFor('onCompleted', { url: 'https://www.example.com/x' }).map((r) => r.id),
		[3]
	);
	assert.deepEqual(registry.listenersFor('onBeforeRequest', { url: 'not a url' }), []);
	assert.deepEqual(registry.listenersFor('onBogus', { url: 'https://www.example.com/x' }), []);
	assert.doesNotThrow(() => registry.listenersFor('onBeforeRequest', null));
	assert.deepEqual(registry.listenersFor('onBeforeRequest', null), []);
});

test('removeListener, removeAllForExt, clear, hasAnyListener, armedEvents', () => {
	const registry = new WebRequestRegistry();
	const a1 = registry.addListener('ext-a', 'onCompleted');
	const a2 = registry.addListener('ext-a', 'onBeforeRequest');
	const b1 = registry.addListener('ext-b', 'onBeforeRequest');

	assert.equal(registry.hasAnyListener(), true);
	assert.equal(registry.hasAnyListener('onCompleted'), true);
	assert.equal(registry.hasAnyListener('onErrorOccurred'), false);
	assert.equal(registry.hasAnyListener('onBogus'), false);
	// Canonical event order, not registration order.
	assert.deepEqual(registry.armedEvents(), ['onBeforeRequest', 'onCompleted']);

	assert.equal(registry.removeListener('ext-b', 'onBeforeRequest', a1.id), false);
	assert.equal(registry.removeListener('ext-a', 'onCompleted', a2.id), false);
	assert.equal(registry.removeListener('ext-a', 'onBeforeRequest', 9999), false);
	assert.equal(registry.removeListener(null, 'onBeforeRequest', a2.id), false);
	assert.equal(registry.removeListener('ext-a', 'onBeforeRequest', a2.id), true);
	assert.equal(registry.removeListener('ext-a', 'onBeforeRequest', a2.id), false);
	assert.deepEqual(registry.armedEvents(), ['onBeforeRequest', 'onCompleted']);

	registry.removeAllForExt('ext-a');
	assert.deepEqual(registry.armedEvents(), ['onBeforeRequest']);
	assert.equal(registry.hasAnyListener('onCompleted'), false);
	registry.removeAllForExt(null);
	registry.removeAllForExt('ext-missing');

	registry.clear();
	assert.equal(registry.hasAnyListener(), false);
	assert.deepEqual(registry.armedEvents(), []);
	assert.deepEqual(registry.listenersFor('onBeforeRequest', { url: 'https://x.example/' }), []);
	assert.equal(b1.id > a2.id, true);
	assert.doesNotThrow(() => registry.clear());
});

test('buildDetails fills defaults, uppercases method, and normalizes resourceType', () => {
	const registry = new WebRequestRegistry();
	const reg = registry.addListener('ext-a', 'onBeforeRequest', null, ['blocking']);
	const details = registry.buildDetails(
		reg,
		'onBeforeRequest',
		{
			url: 'https://example.com/submit?q=1',
			method: 'post',
			resourceType: 'XHR',
			initiator: 'https://origin.example/page',
			tabId: 7,
			requestId: 'req-42'
		},
		1700000000000
	);
	assert.deepEqual(details, {
		requestId: 'req-42',
		url: 'https://example.com/submit?q=1',
		method: 'POST',
		resourceType: 'xmlhttprequest',
		initiator: 'https://origin.example/page',
		originUrl: 'https://origin.example/page',
		tabId: 7,
		frameId: 0,
		timeStamp: 1700000000000
	});

	const bare = registry.buildDetails(reg, 'onBeforeRequest', { url: 'https://example.com/' }, 5);
	assert.equal(bare.requestId, 'sf-1');
	assert.equal(bare.method, 'GET');
	assert.equal(bare.resourceType, '');
	assert.equal(bare.initiator, '');
	assert.equal(bare.originUrl, '');
	assert.equal(bare.tabId, -1);
	assert.equal(bare.frameId, 0);
	assert.equal(bare.timeStamp, 5);

	const next = registry.buildDetails(reg, 'onBeforeRequest', { url: 'https://example.com/' });
	assert.equal(next.requestId, 'sf-2');
	assert.equal(typeof next.timeStamp, 'number');
});

test('buildDetails gates headers on extraInfoSpec', () => {
	const registry = new WebRequestRegistry();
	const headersIn = {
		requestHeaders: [{ name: 'X-Test', value: '1', extra: 'stripped' }],
		responseHeaders: [{ name: 'Content-Type', value: 'text/html' }]
	};
	const input = { url: 'https://example.com/', ...headersIn };

	const noSpec = registry.addListener('ext-a', 'onBeforeSendHeaders');
	const plain = registry.buildDetails(noSpec, 'onBeforeSendHeaders', input, 1);
	assert.equal('requestHeaders' in plain, false);
	assert.equal('responseHeaders' in plain, false);

	// "extraHeaders" alone does not unlock either header list.
	const extraOnly = registry.addListener('ext-a', 'onBeforeSendHeaders', null, ['extraHeaders']);
	const extraDetails = registry.buildDetails(extraOnly, 'onBeforeSendHeaders', input, 1);
	assert.equal('requestHeaders' in extraDetails, false);
	assert.equal('responseHeaders' in extraDetails, false);

	const requestSpec = registry.addListener('ext-a', 'onBeforeSendHeaders', null, [
		'requestHeaders'
	]);
	const reqDetails = registry.buildDetails(requestSpec, 'onBeforeSendHeaders', input, 1);
	assert.deepEqual(reqDetails.requestHeaders, [{ name: 'X-Test', value: '1' }]);
	assert.equal('responseHeaders' in reqDetails, false);

	const bothSpec = registry.addListener('ext-a', 'onHeadersReceived', null, [
		'blocking',
		'requestHeaders',
		'responseHeaders'
	]);
	const both = registry.buildDetails(bothSpec, 'onHeadersReceived', input, 1);
	assert.deepEqual(both.responseHeaders, [{ name: 'Content-Type', value: 'text/html' }]);

	// Spec present but input carries no headers: fields stay absent.
	const none = registry.buildDetails(bothSpec, 'onHeadersReceived', { url: 'https://x.example/' }, 1);
	assert.equal('requestHeaders' in none, false);
	assert.equal('responseHeaders' in none, false);
});

test('buildDetails gates statusCode by event and error to onErrorOccurred', () => {
	const registry = new WebRequestRegistry();
	const reg = registry.addListener('ext-a', 'onCompleted');
	const base = { url: 'https://example.com/', statusCode: 404, error: 'net::ERR_FAILED' };

	for (const event of ['onHeadersReceived', 'onCompleted', 'onBeforeRedirect']) {
		const details = registry.buildDetails(reg, event, base, 1);
		assert.equal(details.statusCode, 404, event);
	}
	for (const event of ['onBeforeRequest', 'onBeforeSendHeaders', 'onErrorOccurred']) {
		const details = registry.buildDetails(reg, event, base, 1);
		assert.equal('statusCode' in details, false, event);
	}
	const nanStatus = registry.buildDetails(
		reg,
		'onCompleted',
		{ url: 'https://example.com/', statusCode: Number.NaN },
		1
	);
	assert.equal('statusCode' in nanStatus, false);

	const errored = registry.buildDetails(reg, 'onErrorOccurred', base, 1);
	assert.equal(errored.error, 'net::ERR_FAILED');
	for (const event of ALL_EVENTS.filter((e) => e !== 'onErrorOccurred')) {
		const details = registry.buildDetails(reg, event, base, 1);
		assert.equal('error' in details, false, event);
	}
});

test('buildDetails never throws on garbage input', () => {
	const registry = new WebRequestRegistry();
	const reg = registry.addListener('ext-a', 'onBeforeRequest', null, ['requestHeaders']);
	assert.doesNotThrow(() => registry.buildDetails(reg, 'onBeforeRequest', null));
	assert.doesNotThrow(() => registry.buildDetails(null, 'onBeforeRequest', undefined));
	assert.doesNotThrow(() => registry.buildDetails(reg, 'onBogus', 'junk', 'junk'));
	const details = registry.buildDetails(reg, 'onBeforeRequest', null, 9);
	assert.equal(details.url, '');
	assert.equal(details.method, 'GET');
	assert.equal(details.tabId, -1);
	assert.equal(details.timeStamp, 9);
});

test('sanitizeWebRequestDecision: non-objects and empty yields are null', () => {
	for (const junk of [null, undefined, 'cancel', 42, true, [], ['x']]) {
		assert.equal(sanitizeWebRequestDecision(junk), null, String(junk));
	}
	assert.equal(sanitizeWebRequestDecision({}), null);
	assert.equal(sanitizeWebRequestDecision({ unknownField: 1 }), null);
	assert.doesNotThrow(() => sanitizeWebRequestDecision(Symbol('x')));
});

test('sanitizeWebRequestDecision: cancel only when strictly true', () => {
	assert.deepEqual(sanitizeWebRequestDecision({ cancel: true }), { cancel: true });
	assert.equal(sanitizeWebRequestDecision({ cancel: false }), null);
	assert.equal(sanitizeWebRequestDecision({ cancel: 'true' }), null);
	assert.equal(sanitizeWebRequestDecision({ cancel: 1 }), null);
	// Unknown fields are stripped alongside a kept field.
	assert.deepEqual(sanitizeWebRequestDecision({ cancel: true, evil: 'x', extra: [1] }), {
		cancel: true
	});
});

test('sanitizeWebRequestDecision: redirectUrl scheme and length rules', () => {
	assert.deepEqual(sanitizeWebRequestDecision({ redirectUrl: 'https://example.com/next' }), {
		redirectUrl: 'https://example.com/next'
	});
	assert.deepEqual(sanitizeWebRequestDecision({ redirectUrl: 'http://example.com/next' }), {
		redirectUrl: 'http://example.com/next'
	});
	assert.deepEqual(
		sanitizeWebRequestDecision({ redirectUrl: 'chrome-extension://abcdefgh/paused.html' }),
		{ redirectUrl: 'chrome-extension://abcdefgh/paused.html' }
	);
	for (const bad of [
		'javascript:alert(1)',
		'data:text/html,<h1>x</h1>',
		'ftp://example.com/file',
		'http://',
		'not a url',
		'',
		`https://example.com/${'a'.repeat(4096)}`
	]) {
		assert.equal(sanitizeWebRequestDecision({ redirectUrl: bad }), null, bad.slice(0, 40));
	}
	assert.equal(sanitizeWebRequestDecision({ redirectUrl: 42 }), null);
	// A bad redirect does not sink a valid sibling field.
	assert.deepEqual(
		sanitizeWebRequestDecision({ cancel: true, redirectUrl: 'javascript:alert(1)' }),
		{ cancel: true }
	);
});

test('sanitizeWebRequestDecision: header validation and caps', () => {
	assert.deepEqual(
		sanitizeWebRequestDecision({
			requestHeaders: [{ name: 'X-A', value: '1', dropped: true }]
		}),
		{ requestHeaders: [{ name: 'X-A', value: '1' }] }
	);
	// An input array yields the field even when every entry is invalid.
	assert.deepEqual(sanitizeWebRequestDecision({ requestHeaders: [] }), { requestHeaders: [] });
	assert.deepEqual(
		sanitizeWebRequestDecision({ responseHeaders: [{ name: '', value: 'x' }] }),
		{ responseHeaders: [] }
	);
	for (const badEntry of [
		{ name: '', value: 'x' },
		{ name: '   ', value: 'x' },
		{ name: 'X-Bad\nName', value: 'x' },
		{ name: 'X-Good', value: 42 },
		{ name: 42, value: 'x' },
		{ value: 'x' },
		'raw-string',
		null
	]) {
		assert.deepEqual(
			sanitizeWebRequestDecision({ requestHeaders: [badEntry] }),
			{ requestHeaders: [] },
			JSON.stringify(badEntry)
		);
	}
	assert.equal(sanitizeWebRequestDecision({ requestHeaders: 'nope' }), null);

	const many = Array.from({ length: 101 }, (_, i) => ({ name: `X-${i}`, value: `${i}` }));
	const capped = sanitizeWebRequestDecision({ requestHeaders: many });
	assert.equal(capped.requestHeaders.length, 100);
	assert.equal(capped.requestHeaders[99].name, 'X-99');

	const longValue = sanitizeWebRequestDecision({
		responseHeaders: [{ name: 'X-Long', value: 'v'.repeat(9000) }]
	});
	assert.equal(longValue.responseHeaders[0].value.length, 8192);
});

test('aggregateDecisions: first cancel wins outright and stops the scan', () => {
	const { aggregateDecisions } = WebRequestRegistry;
	assert.deepEqual(aggregateDecisions([]), {});
	assert.deepEqual(aggregateDecisions(null), {});
	assert.deepEqual(
		aggregateDecisions([{ redirectUrl: 'https://example.com/a' }, { cancel: true }]),
		{ cancel: true }
	);
	assert.deepEqual(
		aggregateDecisions([{ cancel: true }, { redirectUrl: 'https://example.com/b' }]),
		{ cancel: true }
	);
	// Headers from listeners up to and including the canceller survive;
	// decisions after the canceller are ignored entirely.
	assert.deepEqual(
		aggregateDecisions([
			{ requestHeaders: [{ name: 'X-1', value: 'a' }] },
			{ cancel: true, requestHeaders: [{ name: 'X-2', value: 'b' }] },
			{ requestHeaders: [{ name: 'X-3', value: 'c' }] }
		]),
		{ cancel: true, requestHeaders: [{ name: 'X-2', value: 'b' }] }
	);
});

test('aggregateDecisions: first redirect wins; headers are last-defined-wins', () => {
	const { aggregateDecisions } = WebRequestRegistry;
	assert.deepEqual(
		aggregateDecisions([
			{ redirectUrl: 'https://example.com/first' },
			{ redirectUrl: 'https://example.com/second' }
		]),
		{ redirectUrl: 'https://example.com/first' }
	);
	// A later listener that only sets headers still contributes them.
	assert.deepEqual(
		aggregateDecisions([
			{ redirectUrl: 'https://example.com/first' },
			{ requestHeaders: [{ name: 'X-A', value: '1' }] }
		]),
		{
			redirectUrl: 'https://example.com/first',
			requestHeaders: [{ name: 'X-A', value: '1' }]
		}
	);
	assert.deepEqual(
		aggregateDecisions([
			{ requestHeaders: [{ name: 'X-A', value: '1' }], responseHeaders: [{ name: 'R', value: '1' }] },
			{ requestHeaders: [{ name: 'X-A', value: '2' }] },
			{ responseHeaders: [{ name: 'R', value: '2' }] }
		]),
		{
			requestHeaders: [{ name: 'X-A', value: '2' }],
			responseHeaders: [{ name: 'R', value: '2' }]
		}
	);
	// A later empty header list is "defined" and clears the earlier one.
	assert.deepEqual(
		aggregateDecisions([
			{ requestHeaders: [{ name: 'X-A', value: '1' }] },
			{ requestHeaders: [] }
		]),
		{ requestHeaders: [] }
	);
});

test('aggregateDecisions sanitizes entries before applying precedence', () => {
	const { aggregateDecisions } = WebRequestRegistry;
	assert.deepEqual(
		aggregateDecisions([
			null,
			{ cancel: 'true' },
			{ redirectUrl: 'javascript:alert(1)' },
			{ redirectUrl: 'https://example.com/ok' }
		]),
		{ redirectUrl: 'https://example.com/ok' }
	);
	assert.deepEqual(
		aggregateDecisions([{ cancel: false }, { requestHeaders: [{ name: 'X-A', value: '1' }] }]),
		{ requestHeaders: [{ name: 'X-A', value: '1' }] }
	);
});

test('prefilterHostsForPatterns extracts, dedupes, and maps wildcards to "*"', () => {
	assert.deepEqual(
		prefilterHostsForPatterns([
			'*://*.example.com/path*',
			'https://example.com/*',
			'https://www.example.com/*',
			'*://*/*',
			'<all_urls>',
			'https://example.com/other',
			'HTTPS://EXAMPLE.COM./case'
		]),
		['example.com', 'www.example.com', '*']
	);
	assert.deepEqual(prefilterHostsForPatterns(['*://*/*']), ['*']);
	assert.deepEqual(prefilterHostsForPatterns(['file:///foo*']), ['*']);
	assert.deepEqual(prefilterHostsForPatterns(['http://localhost:8080/*']), ['localhost']);
	assert.deepEqual(prefilterHostsForPatterns(['https://*.example.com']), ['example.com']);
	assert.deepEqual(prefilterHostsForPatterns(['chrome-extension://abcdefgh/*']), ['abcdefgh']);
	assert.deepEqual(prefilterHostsForPatterns([]), []);
});

test('prefilterHostsForPatterns skips garbage and caps at 200', () => {
	assert.deepEqual(
		prefilterHostsForPatterns(['', null, 42, 'not a pattern', 'https://', 'foo://bad.example/*']),
		[]
	);
	assert.doesNotThrow(() => prefilterHostsForPatterns(null));
	assert.deepEqual(prefilterHostsForPatterns(undefined), []);

	const many = Array.from({ length: 205 }, (_, i) => `https://h${i}.example/*`);
	const capped = prefilterHostsForPatterns(many);
	assert.equal(capped.length, 200);
	assert.equal(capped[0], 'h0.example');
	assert.equal(capped[199], 'h199.example');
});
