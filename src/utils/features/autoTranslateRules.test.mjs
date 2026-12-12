import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	addOrReplaceRule,
	decideTranslate,
	findMatchingRule,
	hostSuffixMatches,
	hostnameFromUrl,
	normalizeHostSuffix,
	normalizeLang,
	parseTranslatePrefs,
	parseTranslateRules,
	shouldTranslate,
} from './autoTranslateRules.ts';

const prefs = (overrides = {}) => ({
	preferredLangs: ['en'],
	autoTranslate: true,
	...overrides,
});

const rule = (overrides = {}) => ({
	id: 'r1',
	hostSuffix: 'example.com',
	mode: 'always',
	targetLang: null,
	createdAt: 1,
	...overrides,
});

test('normalizeLang cuts the region, lowercases, and rejects invalid tags', () => {
	assert.equal(normalizeLang('en-US'), 'en');
	assert.equal(normalizeLang('EN_us'), 'en');
	assert.equal(normalizeLang('zh-Hans-CN'), 'zh');
	assert.equal(normalizeLang('fr'), 'fr');
	assert.equal(normalizeLang(' pt-BR '), 'pt');
	for (const bad of ['', 'e', 'engl', '123', 'en-', '-en', 'en US', 'en!', null, undefined, 42, {}]) {
		assert.equal(normalizeLang(bad), null, String(bad));
	}
});

test('host helpers strip scheme/path/port/credentials/leading dot and match by suffix', () => {
	assert.equal(normalizeHostSuffix('https://User:Pass@.EXAMPLE.com:8443/path?q=1#x'), 'example.com');
	assert.equal(normalizeHostSuffix('*.Example.COM.'), 'example.com');
	assert.equal(normalizeHostSuffix('sub.example.co.uk'), 'sub.example.co.uk');
	for (const bad of ['', 'exa mple.com', 'example..com', '-bad.com', 'bad-.com', '*example.com', 'a..b', null, 7]) {
		assert.equal(normalizeHostSuffix(bad), null, String(bad));
	}
	assert.equal(hostnameFromUrl('https://user:pass@News.Example.com:8080/a'), 'news.example.com');
	assert.equal(hostnameFromUrl('ftp://example.com/'), null);
	assert.equal(hostnameFromUrl('/relative'), null);
	assert.equal(hostSuffixMatches('a.b.example.com', 'example.com'), true);
	assert.equal(hostSuffixMatches('example.com', 'example.com'), true);
	assert.equal(hostSuffixMatches('evilexample.com', 'example.com'), false);
	assert.equal(hostSuffixMatches('example.com.evil.com', 'example.com'), false);
});

test('parseTranslateRules sanitizes hosts/targets, whitelists modes, dedupes first-wins, caps at 100', () => {
	const parsed = parseTranslateRules([
		{ id: 'a', hostSuffix: 'https://User:Pass@.EXAMPLE.com:8443/x', mode: 'never', targetLang: 'DE-de', createdAt: 42.9 },
		{ id: 'b', hostSuffix: 'example.com', mode: 'always', targetLang: 'fr', createdAt: 7 },
		{ id: 'c', hostSuffix: 'bad host.example', mode: 'always' },
		{ id: 'd', hostSuffix: 'ok.example.org', mode: 'sometimes', targetLang: 'es' },
		{ id: 'e', hostSuffix: '*.ok.example.net', mode: 'ask', targetLang: 'not a lang!!' },
		'junk',
		null,
	]);
	assert.deepEqual(parsed, [
		{ id: 'a', hostSuffix: 'example.com', mode: 'never', targetLang: 'de', createdAt: 42 },
		{ id: 'e', hostSuffix: 'ok.example.net', mode: 'ask', targetLang: null, createdAt: 0 },
	]);

	const many = parseTranslateRules(
		Array.from({ length: 105 }, (_, i) => ({
			hostSuffix: `site${i}.example.com`,
			mode: 'never',
		})),
	);
	assert.equal(many.length, 100);
	assert.equal(many[0].id, 'rule-site0.example.com');
	assert.deepEqual(parseTranslateRules('not json'), []);
	assert.deepEqual(parseTranslateRules(null), []);
});

test('longest host-suffix rule wins: sub-domain never beats parent always', () => {
	const rules = [
		rule({ id: 'parent', hostSuffix: 'example.com', mode: 'always' }),
		rule({ id: 'sub', hostSuffix: 'sub.example.com', mode: 'never' }),
	];
	assert.deepEqual(
		decideTranslate({ url: 'https://a.sub.example.com/page', detectedLang: 'fr' }, rules, prefs()),
		{ translate: false, targetLang: null, reason: 'site-never' },
	);
	assert.equal(findMatchingRule(rules, 'https://a.sub.example.com/')?.id, 'sub');
	assert.deepEqual(
		decideTranslate({ url: 'https://www.example.com/page', detectedLang: 'fr' }, rules, prefs()),
		{ translate: true, targetLang: 'en', reason: 'site-always' },
	);
	assert.equal(shouldTranslate({ url: 'https://a.sub.example.com/', detectedLang: 'fr' }, rules, prefs()), false);
});

test('ask mode defers with reason ask-site and does not translate', () => {
	const rules = [rule({ mode: 'ask', targetLang: 'es' })];
	assert.deepEqual(
		decideTranslate({ url: 'https://news.example.com/', detectedLang: 'fr' }, rules, prefs()),
		{ translate: false, targetLang: null, reason: 'ask-site' },
	);
	assert.equal(shouldTranslate({ url: 'https://news.example.com/', detectedLang: 'fr' }, rules, prefs()), false);
});

test('already-preferred incl. region normalization (en-US vs en), via default and site-always paths', () => {
	// No rule: detected en-US normalizes to preferred en.
	assert.deepEqual(
		decideTranslate({ url: 'https://unseen.example/', detectedLang: 'en-US' }, [], prefs()),
		{ translate: false, targetLang: null, reason: 'already-preferred' },
	);
	// UI language also counts, regardless of field source.
	assert.deepEqual(
		decideTranslate(
			{ url: 'https://unseen.example/', detectedLang: 'de-DE', uiLang: 'DE' },
			[],
			prefs({ preferredLangs: ['fr'] }),
		),
		{ translate: false, targetLang: null, reason: 'already-preferred' },
	);
	// Site-always without an explicit target: already in a preferred language.
	assert.deepEqual(
		decideTranslate(
			{ url: 'https://example.com/', detectedLang: 'EN-us' },
			[rule({ mode: 'always' })],
			prefs(),
		),
		{ translate: false, targetLang: null, reason: 'already-preferred' },
	);
	// Site-always with an explicit target: already in that target (region-insensitive).
	assert.deepEqual(
		decideTranslate(
			{ url: 'https://example.com/', detectedLang: 'fr-CA' },
			[rule({ mode: 'always', targetLang: 'FR-fr' })],
			prefs(),
		),
		{ translate: false, targetLang: null, reason: 'already-preferred' },
	);
	// ...but an explicit site target still wins over merely-preferred languages.
	assert.deepEqual(
		decideTranslate(
			{ url: 'https://example.com/', detectedLang: 'en' },
			[rule({ mode: 'always', targetLang: 'es-ES' })],
			prefs({ preferredLangs: ['en', 'fr'] }),
		),
		{ translate: true, targetLang: 'es', reason: 'site-always' },
	);
});

test('auto-disabled blocks the default path when no rule matches', () => {
	assert.deepEqual(
		decideTranslate(
			{ url: 'https://unseen.example/', detectedLang: 'fr' },
			[],
			prefs({ autoTranslate: false }),
		),
		{ translate: false, targetLang: null, reason: 'auto-disabled' },
	);
	// A site rule still applies even when global auto-translate is off.
	assert.deepEqual(
		decideTranslate(
			{ url: 'https://example.com/', detectedLang: 'fr' },
			[rule({ mode: 'always', targetLang: 'de' })],
			prefs({ autoTranslate: false }),
		),
		{ translate: true, targetLang: 'de', reason: 'site-always' },
	);
});

test('invalid and non-http(s) URLs never translate', () => {
	for (const url of ['', 'not a url', '/relative/path', 'ftp://example.com/', 'javascript:alert(1)', 'data:text/html,hi', '//example.com/x']) {
		assert.deepEqual(
			decideTranslate({ url, detectedLang: 'fr' }, [rule({ mode: 'always' })], prefs()),
			{ translate: false, targetLang: null, reason: 'invalid-url' },
			url,
		);
	}
});

test('default decision translates into the first preferred language, falling back to en', () => {
	assert.deepEqual(
		decideTranslate({ url: 'https://unseen.example/', detectedLang: 'fr' }, [], prefs({ preferredLangs: ['DE-de', 'es'] })),
		{ translate: true, targetLang: 'de', reason: 'default' },
	);
	assert.deepEqual(
		decideTranslate({ url: 'https://unseen.example/', detectedLang: 'fr' }, [], prefs({ preferredLangs: [] })),
		{ translate: true, targetLang: 'en', reason: 'default' },
	);
	assert.deepEqual(
		decideTranslate({ url: 'https://unseen.example/' }, [], prefs()),
		{ translate: true, targetLang: 'en', reason: 'default' },
	);
});

test('parseTranslatePrefs normalizes/dedupes/caps languages and requires a literal boolean', () => {
	const parsed = parseTranslatePrefs({
		preferredLangs: ['EN-US', 'fr-FR', 'en', 'bad!', 'de', 'es', 'it', 'ja', 'pt', 'nl', 'ko'],
		autoTranslate: 'true',
		uiLang: 'JA-jp',
	});
	assert.deepEqual(parsed.preferredLangs, ['en', 'fr', 'de', 'es', 'it', 'ja', 'pt', 'nl']);
	assert.equal(parsed.autoTranslate, false);
	assert.equal(parsed.uiLang, 'ja');

	assert.deepEqual(parseTranslatePrefs({ preferredLangs: ['en'], autoTranslate: true }), {
		preferredLangs: ['en'],
		autoTranslate: true,
	});
	assert.deepEqual(parseTranslatePrefs(null), { preferredLangs: [], autoTranslate: false });
	assert.deepEqual(parseTranslatePrefs({ preferredLangs: 'sv-SE', autoTranslate: 1, uiLang: '!!' }), {
		preferredLangs: ['sv'],
		autoTranslate: false,
	});
});

test('addOrReplaceRule replaces the same host suffix in place and never mutates the input', () => {
	const rules = [
		rule({ id: 'one', hostSuffix: 'one.example.com', mode: 'always' }),
		rule({ id: 'two', hostSuffix: 'example.com', mode: 'always', createdAt: 5 }),
	];
	const replaced = addOrReplaceRule(
		rules,
		{ hostSuffix: 'https://EXAMPLE.com:443/x', mode: 'never', targetLang: 'IT-it' },
		1234,
		'new-id',
	);
	assert.equal(replaced.length, 2);
	assert.deepEqual(replaced[1], {
		id: 'new-id',
		hostSuffix: 'example.com',
		mode: 'never',
		targetLang: 'it',
		createdAt: 1234,
	});
	assert.equal(rules[1].mode, 'always', 'input list untouched');

	const added = addOrReplaceRule(rules, { hostSuffix: 'fresh.example.org', mode: 'ask' }, 99);
	assert.equal(added.length, 3);
	assert.equal(added[2].id, 'rule-fresh.example.org');
	assert.equal(added[2].createdAt, 99);

	// Replacement without explicit id/now keeps the existing id and uses rule fields.
	const keptId = addOrReplaceRule(rules, { hostSuffix: 'example.com', mode: 'ask', createdAt: 77 });
	assert.equal(keptId[1].id, 'two');
	assert.equal(keptId[1].createdAt, 77);

	// Invalid input leaves the sanitized list unchanged.
	assert.deepEqual(addOrReplaceRule(rules, { hostSuffix: 'bad host', mode: 'always' }), parseTranslateRules(rules));
	assert.deepEqual(addOrReplaceRule(rules, { hostSuffix: 'ok.example.com', mode: 'bogus' }), parseTranslateRules(rules));
});
