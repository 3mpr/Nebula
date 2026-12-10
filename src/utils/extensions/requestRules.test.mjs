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
