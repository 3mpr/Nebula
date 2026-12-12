import assert from 'node:assert/strict';
import test from 'node:test';

const { RequestRuleEngine, compileUrlFilter, matchUrlFilter, normalizeResourceType } =
	await import('./requestRules.ts');

const blockRule = (id, urlFilter, extra = {}) => ({
	id,
	action: { type: 'block' },
	condition: { urlFilter },
	...extra
});

test('urlFilter: substring, wildcards, and case sensitivity', () => {
	assert.equal(matchUrlFilter('track', 'https://x.com/track.js'), true);
	assert.equal(matchUrlFilter('*track*', 'https://x.com/a-track-b.js'), true);
	assert.equal(matchUrlFilter('ADS', 'https://x.com/ads.js'), true);
	assert.equal(matchUrlFilter('ADS', 'https://x.com/ads.js', true), false);
	assert.equal(matchUrlFilter('ads', 'https://x.com/ADS.js', true), false);
	assert.equal(matchUrlFilter('', 'https://x.com/'), false);
	assert.equal(matchUrlFilter(null, 'https://x.com/'), false);
	assert.equal(matchUrlFilter('x', null), false);
});

test('urlFilter: | anchors and ^ separator', () => {
	assert.equal(matchUrlFilter('|https://ads.', 'https://ads.example.com/x'), true);
	assert.equal(matchUrlFilter('|https://ads.', 'https://r.ads.example.com/x'), false);
	assert.equal(matchUrlFilter('ads.js|', 'https://x.com/ads.js'), true);
	assert.equal(matchUrlFilter('ads.js|', 'https://x.com/ads.js?v=1'), false);
	assert.equal(matchUrlFilter('example.com^', 'https://example.com/'), true);
	assert.equal(matchUrlFilter('example.com^', 'https://example.com'), true);
	assert.equal(matchUrlFilter('example.com^foo', 'https://example.com/foo'), true);
	assert.equal(matchUrlFilter('example.com^foo', 'https://example.comXfoo'), false);
	assert.equal(matchUrlFilter('example.com^foo', 'https://example.com-foo'), false);
	// compileUrlFilter is exported for direct use.
	assert.equal(compileUrlFilter('a.c').test('https://aXc.example/'), false);
	assert.equal(compileUrlFilter('a.c').test('https://a.c.example/'), true);
});

test('block rules match by urlFilter; no match returns null', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [blockRule(1, '*tracker*')]);
	assert.equal(engine.evaluate('https://x.com/tracker.js', 'script')?.action, 'block');
	assert.equal(engine.evaluate('https://x.com/other.js', 'script'), null);
	assert.equal(engine.evaluate('not a url at all', 'script')?.action, undefined);
});

test('priority: higher wins; block beats allow on a tie', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		blockRule(1, '*ads*'),
		{ id: 2, priority: 5, action: { type: 'allow' }, condition: { urlFilter: '*ads*' } }
	]);
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'allow');

	const tie = new RequestRuleEngine();
	tie.loadStatic('ext-a', [
		{ id: 1, action: { type: 'allow' }, condition: { urlFilter: '*ads*' } },
		blockRule(2, '*ads*')
	]);
	assert.equal(tie.evaluate('https://x.com/ads.js', 'script')?.action, 'block');
});

test('redirect: literal url, regexSubstitution, and extensionPath', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{
			id: 1,
			action: { type: 'redirect', redirect: { url: 'https://example.com/blocked' } },
			condition: { urlFilter: '*ads.js' }
		},
		{
			id: 2,
			action: {
				type: 'redirect',
				redirect: { regexSubstitution: 'https://cdn.example/\\1.js' }
			},
			condition: { regexFilter: 'ads-(\\d+)\\.js' }
		},
		{
			id: 3,
			action: { type: 'redirect', redirect: { extensionPath: '/blocked.html' } },
			condition: { urlFilter: '|https://ext-track.' }
		}
	]);
	const literal = engine.evaluate('https://x.com/ads.js', 'script');
	assert.equal(literal?.action, 'redirect');
	assert.equal(literal?.redirectUrl, 'https://example.com/blocked');
	const substituted = engine.evaluate('https://x.com/ads-42.js', 'script');
	assert.equal(substituted?.redirectUrl, 'https://cdn.example/42.js');
	const path = engine.evaluate('https://ext-track.example/x', 'main_frame');
	assert.equal(path?.redirectUrl, 'chrome-extension://ext-a/blocked.html');
});

test('resourceTypes and excludedResourceTypes gate matching', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{
			id: 1,
			action: { type: 'block' },
			condition: { urlFilter: '*track*', resourceTypes: ['script', 'image'] }
		},
		{
			id: 2,
			action: { type: 'block' },
			condition: { urlFilter: '*beacon*', excludedResourceTypes: ['main_frame'] }
		}
	]);
	assert.equal(engine.evaluate('https://x.com/track.js', 'script')?.action, 'block');
	assert.equal(engine.evaluate('https://x.com/track.js', 'stylesheet'), null);
	assert.equal(engine.evaluate('https://x.com/track.js'), null);
	assert.equal(engine.evaluate('https://x.com/beacon.gif', 'image')?.action, 'block');
	assert.equal(engine.evaluate('https://x.com/beacon.gif', 'main_frame'), null);
	assert.equal(normalizeResourceType('XHR'), 'xmlhttprequest');
});

test('initiatorDomains, domains, and exclusions', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{
			id: 1,
			action: { type: 'block' },
			condition: { urlFilter: '*tracker*', initiatorDomains: ['example.com'] }
		},
		{
			id: 2,
			action: { type: 'block' },
			condition: {
				urlFilter: '*beacon*',
				excludedInitiatorDomains: ['good.example']
			}
		}
	]);
	assert.equal(
		engine.evaluate('https://t.com/tracker.js', 'script', 'https://sub.example.com/p')
			?.action,
		'block'
	);
	assert.equal(
		engine.evaluate('https://t.com/tracker.js', 'script', 'https://other.com/p'),
		null
	);
	assert.equal(engine.evaluate('https://t.com/tracker.js', 'script'), null);
	assert.equal(
		engine.evaluate('https://t.com/beacon', 'ping', { initiator: 'https://good.example/' }),
		null
	);
	assert.equal(
		engine.evaluate('https://t.com/beacon', 'ping', { initiator: 'https://bad.example/' })
			?.action,
		'block'
	);
});

test('requestDomains match against the request host', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{
			id: 1,
			action: { type: 'block' },
			condition: { urlFilter: 'track', requestDomains: ['ads.example'] }
		}
	]);
	assert.equal(engine.evaluate('https://ads.example/track', 'script')?.action, 'block');
	assert.equal(engine.evaluate('https://other.example/track', 'script'), null);
});

test('tabIds: enforced when known, ignored when -1 or unset', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{
			id: 1,
			action: { type: 'block' },
			condition: { urlFilter: '*ads*', tabIds: [7] }
		}
	]);
	assert.equal(
		engine.evaluate('https://x.com/ads.js', 'script', { tabId: 7 })?.action,
		'block'
	);
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script', { tabId: 9 }), null);
	assert.equal(
		engine.evaluate('https://x.com/ads.js', 'script', { tabId: -1 })?.action,
		'block'
	);
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'block');
});

test('static rulesets can be enabled and disabled', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [blockRule(1, '*ads*')], 'ruleset_1');
	assert.deepEqual(engine.getEnabledRulesets('ext-a'), ['ruleset_1']);
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'block');
	engine.setEnabledRulesets('ext-a', [], ['ruleset_1']);
	assert.deepEqual(engine.getEnabledRulesets('ext-a'), []);
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script'), null);
	engine.updateEnabledRulesets('ext-a', ['ruleset_1'], []);
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'block');
	// Reloading the same ruleset replaces rather than duplicates it.
	engine.loadStatic('ext-a', [blockRule(1, '*ads*')], 'ruleset_1');
	assert.equal(engine.getRules('ext-a', 'static').length, 1);
});

test('dynamic and session rules: add, remove, replace, options form', () => {
	const engine = new RequestRuleEngine();
	engine.updateDynamic('ext-a', [blockRule(10, '*dyn*')]);
	assert.equal(engine.evaluate('https://x.com/dyn.js', 'script')?.action, 'block');
	assert.equal(engine.getDynamicRules('ext-a').length, 1);

	engine.updateDynamic('ext-a', [10], 'remove');
	assert.equal(engine.evaluate('https://x.com/dyn.js', 'script'), null);
	assert.deepEqual(engine.getDynamicRules('ext-a'), []);

	engine.updateDynamic('ext-a', {
		addRules: [blockRule(11, '*opt*')],
		removeRuleIds: []
	});
	assert.equal(engine.evaluate('https://x.com/opt.js', 'script')?.action, 'block');

	engine.updateSession('ext-a', [blockRule(20, '*sess*')]);
	assert.equal(engine.evaluate('https://x.com/sess.js', 'script')?.action, 'block');
	assert.equal(engine.getSessionRules('ext-a').length, 1);

	engine.updateDynamic('ext-a', [blockRule(12, '*new*')], 'replace');
	assert.equal(engine.evaluate('https://x.com/opt.js', 'script'), null);
	assert.equal(engine.evaluate('https://x.com/new.js', 'script')?.action, 'block');
});

test('invalid regex rules never match and never throw', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{ id: 1, action: { type: 'block' }, condition: { regexFilter: '(' } },
		blockRule(2, '*ok*')
	]);
	assert.doesNotThrow(() => engine.evaluate('https://x.com/ok(1).js', 'script'));
	assert.equal(engine.evaluate('https://x.com/ok.js', 'script')?.ruleId, 2);
});

test('cross-extension aggregation and extIds filter', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{ id: 1, action: { type: 'allow' }, condition: { urlFilter: '*ads*' } }
	]);
	engine.loadStatic('ext-b', [blockRule(1, '*ads*')]);
	// Same priority, block wins the tie across extensions.
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'block');
	assert.equal(
		engine.evaluate('https://x.com/ads.js', 'script', undefined, { extIds: ['ext-a'] })
			?.action,
		'allow'
	);
});

test('getRules returns clones; clearExtension drops everything', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [blockRule(1, '*ads*')]);
	const rules = engine.getRules('ext-a');
	rules[0].condition.urlFilter = '*mutated*';
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'block');
	engine.clearExtension('ext-a');
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script'), null);
	assert.deepEqual(engine.getRules('ext-a'), []);
});

test('upgradeScheme redirects http to https', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{
			id: 1,
			action: { type: 'upgradeScheme' },
			condition: { urlFilter: '*insecure*' }
		}
	]);
	const verdict = engine.evaluate('http://x.com/insecure', 'main_frame');
	assert.equal(verdict?.action, 'redirect');
	assert.equal(verdict?.redirectUrl, 'https://x.com/insecure');
});

const modifyHeadersRule = (id, urlFilter, extra = {}) => ({
	id,
	action: {
		type: 'modifyHeaders',
		requestHeaders: [{ header: 'X-Test', operation: 'set', value: '1' }],
		responseHeaders: [{ header: 'X-Resp', operation: 'set', value: 'ok' }]
	},
	condition: { urlFilter },
	...extra
});

test('modifyHeaders rule matches and evaluate returns sanitized ops', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		modifyHeadersRule(1, '*api*', {
			action: {
				type: 'modifyHeaders',
				requestHeaders: [
					{ header: 'X-Test', operation: 'set', value: '1' },
					{ header: 'X-Remove', operation: 'remove' }
				],
				responseHeaders: [{ header: 'X-Resp', operation: 'append', value: 'v' }]
			}
		})
	]);
	const matched = engine.matches('https://x.com/api/data', 'xmlhttprequest');
	assert.equal(matched.length, 1);
	assert.equal(matched[0].action, 'modifyHeaders');
	assert.equal(matched[0].ruleId, 1);

	const verdict = engine.evaluate('https://x.com/api/data', 'xmlhttprequest');
	assert.equal(verdict?.action, 'modifyHeaders');
	assert.equal(verdict?.ruleId, 1);
	assert.deepEqual(verdict.requestHeaders, [
		{ header: 'X-Test', operation: 'set', value: '1' },
		{ header: 'X-Remove', operation: 'remove' }
	]);
	assert.deepEqual(verdict.responseHeaders, [
		{ header: 'X-Resp', operation: 'append', value: 'v' }
	]);

	// getRules round-trips the header ops.
	const stored = engine.getRules('ext-a');
	assert.deepEqual(stored[0].action.requestHeaders, [
		{ header: 'X-Test', operation: 'set', value: '1' },
		{ header: 'X-Remove', operation: 'remove' }
	]);
	assert.deepEqual(stored[0].action.responseHeaders, [
		{ header: 'X-Resp', operation: 'append', value: 'v' }
	]);

	// Returned ops are clones: mutating them does not affect the engine.
	verdict.requestHeaders[0].value = 'mutated';
	assert.equal(
		engine.evaluate('https://x.com/api/data', 'xmlhttprequest')?.requestHeaders[0].value,
		'1'
	);
});

test('collectHeaderOps gathers two modifyHeaders rules in priority order', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{
			id: 1,
			priority: 1,
			action: {
				type: 'modifyHeaders',
				requestHeaders: [{ header: 'X-Low', operation: 'set', value: 'low' }]
			},
			condition: { urlFilter: '*api*' }
		},
		{
			id: 2,
			priority: 10,
			action: {
				type: 'modifyHeaders',
				requestHeaders: [{ header: 'X-High', operation: 'set', value: 'high' }],
				responseHeaders: [{ header: 'X-High-Resp', operation: 'append', value: 'r' }]
			},
			condition: { urlFilter: '*api*' }
		}
	]);
	const ops = engine.collectHeaderOps('https://x.com/api/data', 'xmlhttprequest');
	assert.deepEqual(ops.requestHeaders, [
		{ header: 'X-High', operation: 'set', value: 'high' },
		{ header: 'X-Low', operation: 'set', value: 'low' }
	]);
	assert.deepEqual(ops.responseHeaders, [
		{ header: 'X-High-Resp', operation: 'append', value: 'r' }
	]);
});

test('block at higher priority suppresses modifyHeaders ops', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		modifyHeadersRule(1, '*ads*'),
		{ id: 2, priority: 10, action: { type: 'block' }, condition: { urlFilter: '*ads*' } }
	]);
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'block');
	assert.deepEqual(engine.collectHeaderOps('https://x.com/ads.js', 'script'), {
		requestHeaders: [],
		responseHeaders: []
	});
});

test('allow at higher priority suppresses modifyHeaders ops', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		modifyHeadersRule(1, '*ads*'),
		{ id: 2, priority: 10, action: { type: 'allow' }, condition: { urlFilter: '*ads*' } }
	]);
	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'allow');
	assert.deepEqual(engine.collectHeaderOps('https://x.com/ads.js', 'script'), {
		requestHeaders: [],
		responseHeaders: []
	});
});

test('modifyHeaders beats allow at same priority but loses to redirect', () => {
	const vsAllow = new RequestRuleEngine();
	vsAllow.loadStatic('ext-a', [
		{ id: 1, action: { type: 'allow' }, condition: { urlFilter: '*api*' } },
		modifyHeadersRule(2, '*api*')
	]);
	assert.equal(
		vsAllow.evaluate('https://x.com/api/data', 'xmlhttprequest')?.action,
		'modifyHeaders'
	);
	assert.equal(
		vsAllow.collectHeaderOps('https://x.com/api/data', 'xmlhttprequest').requestHeaders.length,
		1
	);

	const vsRedirect = new RequestRuleEngine();
	vsRedirect.loadStatic('ext-a', [
		modifyHeadersRule(1, '*api*'),
		{
			id: 2,
			action: { type: 'redirect', redirect: { url: 'https://example.com/landing' } },
			condition: { urlFilter: '*api*' }
		}
	]);
	const verdict = vsRedirect.evaluate('https://x.com/api/data', 'xmlhttprequest');
	assert.equal(verdict?.action, 'redirect');
	assert.equal(verdict?.redirectUrl, 'https://example.com/landing');
	assert.deepEqual(vsRedirect.collectHeaderOps('https://x.com/api/data', 'xmlhttprequest'), {
		requestHeaders: [],
		responseHeaders: []
	});
});

test('invalid header ops are sanitized (bad operation and oversized header dropped)', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [
		{
			id: 1,
			action: {
				type: 'modifyHeaders',
				requestHeaders: [
					{ header: 'X-Good', operation: 'SET', value: 'ok' },
					{ header: 'X-Bad', operation: 'bogus', value: 'nope' },
					{ header: 'x'.repeat(129), operation: 'set', value: 'nope' },
					{ header: '   ', operation: 'set', value: 'nope' },
					{ header: 'X-NoValue', operation: 'append' },
					{ header: 'X-LongValue', operation: 'set', value: 'y'.repeat(4097) },
					{ header: ' X-Remove ', operation: 'Remove', value: 'ignored' }
				],
				responseHeaders: [{ header: 'X-Resp-Good', operation: 'append', value: 'ok' }]
			},
			condition: { urlFilter: '*api*' }
		}
	]);
	const ops = engine.collectHeaderOps('https://x.com/api/data', 'xmlhttprequest');
	assert.deepEqual(ops.requestHeaders, [
		{ header: 'X-Good', operation: 'set', value: 'ok' },
		{ header: 'X-Remove', operation: 'remove' }
	]);
	assert.deepEqual(ops.responseHeaders, [
		{ header: 'X-Resp-Good', operation: 'append', value: 'ok' }
	]);
});

test('snapshotRulesForSw excludes disabled rulesets and includes dynamic/session', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [blockRule(1, '*disabled*')], 'ruleset_1');
	engine.loadStatic('ext-a', [blockRule(2, '*enabled*')], 'ruleset_2');
	engine.loadStatic('ext-a', [blockRule(3, '*anon*')]);
	engine.updateDynamic('ext-a', [blockRule(10, '*dyn*')]);
	engine.updateSession('ext-a', [blockRule(11, '*sess*')]);
	engine.setEnabledRulesets('ext-a', [], ['ruleset_1']);
	engine.loadStatic('ext-b', [blockRule(20, '*extb*')]);
	// Loaded after ext-b, but ext-a was inserted first, so it groups before ext-b.
	engine.updateDynamic('ext-a', [blockRule(12, '*dyn2*')]);

	const snapshot = engine.snapshotRulesForSw();
	assert.deepEqual(
		snapshot.map((entry) => entry.rule.id),
		[2, 3, 10, 11, 12, 20]
	);
	const byId = new Map(snapshot.map((entry) => [entry.rule.id, entry]));
	assert.equal(byId.has(1), false);
	assert.deepEqual(
		{ extId: byId.get(2).extId, kind: byId.get(2).kind, rulesetId: byId.get(2).rulesetId },
		{ extId: 'ext-a', kind: 'static', rulesetId: 'ruleset_2' }
	);
	assert.equal(byId.get(3).kind, 'static');
	assert.equal(byId.get(3).rulesetId, undefined);
	assert.equal(byId.get(10).kind, 'dynamic');
	assert.equal(byId.get(11).kind, 'session');
	assert.equal(byId.get(20).extId, 'ext-b');
});

test('snapshotRulesForSw returns clones that do not affect the engine', () => {
	const engine = new RequestRuleEngine();
	engine.loadStatic('ext-a', [blockRule(1, '*ads*')]);
	engine.updateDynamic('ext-a', [blockRule(2, '*dyn*')]);

	const snapshot = engine.snapshotRulesForSw();
	assert.equal(snapshot.length, 2);
	snapshot[0].rule.condition.urlFilter = '*mutated*';
	snapshot[0].rule.action.type = 'allow';

	assert.equal(engine.evaluate('https://x.com/ads.js', 'script')?.action, 'block');
	assert.equal(engine.evaluate('https://x.com/mutated.js', 'script'), null);
	assert.equal(engine.getRules('ext-a')[0].condition.urlFilter, '*ads*');
	assert.equal(engine.snapshotRulesForSw()[0].rule.condition.urlFilter, '*ads*');
	assert.equal(engine.snapshotRulesForSw()[0].rule.action.type, 'block');
});
