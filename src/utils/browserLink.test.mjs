import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { appBrowserUrl, browserDestUrl, browserLinkDestination, sfDestUrl } from './browserLink.ts';
import { initSuperfissionBrowserLinks } from './browserLinks.ts';

const DISCORD = 'https://discord.gg/g6aHY2Ufhx';

test('external destinations are encoded into the browser workspace link', () => {
	for (const lang of ['en_US', 'de_DE', '']) {
		const href = browserDestUrl(lang, DISCORD);
		assert.ok(href.startsWith('/en_US/browser/?url='));
		assert.equal(decodeURIComponent(href.split('?url=')[1]), DISCORD);
	}
	const jp = browserDestUrl('jp', DISCORD);
	assert.ok(jp.startsWith('/jp/browser/?url='));
	assert.equal(decodeURIComponent(jp.split('?url=')[1]), DISCORD);
});

test('first-party app destinations stay root-relative for the workspace to resolve', () => {
	for (const lang of ['en_US', 'jp']) {
		const href = appBrowserUrl(lang, '/ai/');
		assert.ok(href.startsWith(`/${lang}/browser/?url=`));
		assert.equal(decodeURIComponent(href.split('?url=')[1]), `/${lang}/ai/`);
	}
	assert.equal(appBrowserUrl('de_DE', '/ai/'), appBrowserUrl('en_US', '/ai/'));
	assert.throws(() => appBrowserUrl('en_US', '//evil.example/ai/'), /root-relative/);
	assert.throws(() => appBrowserUrl('en_US', 'https://evil.example/ai/'), /root-relative/);
	assert.throws(() => appBrowserUrl('en_US', '\\evil.example\\ai'), /root-relative/);
});

test('sf:// destinations encode into workspace links for internal pages', () => {
	for (const route of ['ai', 'games', 'catalog', 'settings']) {
		const href = sfDestUrl('en_US', route);
		assert.ok(href.startsWith('/en_US/browser/?url='));
		assert.equal(decodeURIComponent(href.split('?url=')[1]), `sf://${route}`);
	}
	assert.ok(sfDestUrl('jp', 'ai').startsWith('/jp/browser/?url='));
	for (const file of ['../components/Header.astro', '../components/MobileNavigation.astro']) {
		const source = readFileSync(new URL(file, import.meta.url), 'utf8');
		assert.match(source, /sfDestUrl\(lang, 'ai'\)/);
		assert.match(source, /sfDestUrl\(lang, 'games'\)/);
		assert.match(source, /sfDestUrl\(lang, 'catalog'\)/);
	}
});

test('pages embedded in workspace tabs hide the top bar', () => {
	const layout = readFileSync(new URL('../layouts/Layout.astro', import.meta.url), 'utf8');
	assert.match(layout, /location\.hash\.includes\('nebula-embed'\)/);
	assert.match(layout, /sessionStorage\.getItem\('superfission-embed'\)/);
	assert.match(layout, /astro:after-swap/);
	assert.match(layout, /superfission-embed/);
	assert.match(layout, /\.nebula-embedded #navbar/);
	assert.match(layout, /\.nebula-embedded #mobilenavwrapper/);
});

test('the Superfission logo replaces the old Nebula mark', () => {
	const logo = readFileSync(new URL('../components/Logo.astro', import.meta.url), 'utf8');
	assert.match(logo, /<ellipse[^>]*rotate\(-24 200 200\)/);
	assert.match(logo, /aria-label="Superfission"/);
	assert.doesNotMatch(logo, /id="(svgg|path0)"/);
});

test('header and mobile Discord links open through the workspace without full reloads', () => {
	for (const file of ['../components/Header.astro', '../components/MobileNavigation.astro']) {
		const source = readFileSync(new URL(file, import.meta.url), 'utf8');
		assert.match(source, /browserDestUrl\(lang, "https:\/\/discord\.gg\/g6aHY2Ufhx"\)/);
		assert.doesNotMatch(source, /target="_blank"/);
		assert.doesNotMatch(source, /\breload\b/);
		assert.doesNotMatch(source, /route="https:\/\/discord\.gg/);
	}
	const button = readFileSync(new URL('../components/HeaderButton.astro', import.meta.url), 'utf8');
	assert.match(button, /data-astro-reload=\{reload === true \? true : undefined\}/);
	assert.match(button, /searchParams\.has\("url"\)/);
});

const ORIGIN = 'https://nebula.example';

test('browserLinkDestination unwraps workspace deep links and external links (incl. CDN and static SVG/XML paths)', () => {
	assert.equal(browserLinkDestination('https://gpt.crax.lol', ORIGIN), 'https://gpt.crax.lol/');
	assert.equal(browserLinkDestination('http://example.com/page?a=1', ORIGIN), 'http://example.com/page?a=1');
	assert.equal(
		browserLinkDestination(`/en_US/browser/?url=${encodeURIComponent('https://gpt.crax.lol')}`, ORIGIN),
		'https://gpt.crax.lol',
	);
	assert.equal(
		browserLinkDestination(`/gh/3mpr/Superfission@abc/dist/en_US/browser/index.svg?url=${encodeURIComponent('https://gpt.crax.lol')}`, ORIGIN),
		'https://gpt.crax.lol',
	);
	assert.equal(
		browserLinkDestination(`/jp/browser/index.xml?url=${encodeURIComponent('sf://ai')}`, ORIGIN),
		'sf://ai',
	);
	assert.equal(
		browserLinkDestination(`/en_US/browser/?url=${encodeURIComponent('/en_US/ai')}`, ORIGIN),
		'/en_US/ai',
	);
	assert.equal(browserLinkDestination('sf://games', ORIGIN), 'sf://games');
});

test('browserLinkDestination leaves ordinary and unsafe links alone', () => {
	for (const href of [
		'/en_US/ai/',
		'/en_US/games/',
		'https://nebula.example/en_US/settings/',
		'/en_US/browser/',
		'/en_US/browser/?url=',
		'mailto:hi@example.com',
		'tel:+15551234567',
		'javascript:alert(1)',
		'data:text/html,hi',
		'#section',
	]) {
		assert.equal(browserLinkDestination(href, ORIGIN), null, href);
	}
});

test('standalone pages soft-navigate external plain clicks into the Superfission browser', async () => {
	const dom = new JSDOM(`<!doctype html>
		<a id="ext" href="https://gpt.crax.lol" target="_blank" rel="noopener">crax</a>
		<a id="deep" href="/en_US/browser/?url=https%3A%2F%2Fdiscord.gg%2Fabc" target="_blank">discord</a>
		<a id="internal" href="/en_US/games/">games</a>
		<a id="download" href="https://example.com/file.zip" download>file</a>`, {
		url: 'https://nebula.example/en_US/ai/',
	});
	const navigated = [];
	const assigned = [];
	const fakeWindow = {
		document: dom.window.document,
		location: { origin: ORIGIN, pathname: '/en_US/ai/', assign: (url) => assigned.push(url) },
		__sfNavigate: (url, opts) => { navigated.push({ url, opts }); },
		self: null,
		top: null,
	};
	fakeWindow.self = fakeWindow;
	fakeWindow.top = fakeWindow;
	initSuperfissionBrowserLinks(fakeWindow);
	// Idempotent: a second init must not register a duplicate handler.
	initSuperfissionBrowserLinks(fakeWindow);

	const click = (id, init = {}) => {
		const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, ...init });
		dom.window.document.getElementById(id).dispatchEvent(event);
		return event;
	};

	const ext = click('ext');
	assert.equal(ext.defaultPrevented, true);
	assert.deepEqual(navigated, [{ url: `/en_US/browser/?url=${encodeURIComponent('https://gpt.crax.lol/')}`, opts: { history: 'push' } }]);
	assert.deepEqual(assigned, [], 'soft navigation must not call location.assign');

	const deep = click('deep');
	assert.equal(deep.defaultPrevented, true);
	assert.equal(navigated.at(-1).url, `/en_US/browser/?url=${encodeURIComponent('https://discord.gg/abc')}`);

	const before = navigated.length;
	assert.equal(click('internal').defaultPrevented, false, 'internal links keep native routing');
	assert.equal(click('download').defaultPrevented, false, 'downloads are never intercepted');
	assert.equal(click('ext', { ctrlKey: true }).defaultPrevented, false, 'modified clicks keep the native escape hatch');
	assert.equal(navigated.length, before);
	dom.window.close();
});

test('standalone pages preserve CDN package prefix and format suffix on external link clicks', () => {
	const dom = new JSDOM(`<!doctype html><a id="ext" href="https://gpt.crax.lol">crax</a>`, {
		url: 'https://cdn.example/gh/3mpr/Superfission@abc/dist/jp/ai/index.svg',
	});
	const navigated = [];
	const fakeWindow = {
		document: dom.window.document,
		location: { origin: 'https://cdn.example', pathname: '/gh/3mpr/Superfission@abc/dist/jp/ai/index.svg', assign: () => {} },
		__sfNavigate: (url) => navigated.push(url),
		self: null,
		top: null,
	};
	fakeWindow.self = fakeWindow;
	fakeWindow.top = fakeWindow;
	initSuperfissionBrowserLinks(fakeWindow);
	const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
	dom.window.document.getElementById('ext').dispatchEvent(event);
	assert.equal(event.defaultPrevented, true);
	assert.deepEqual(navigated, [
		`/gh/3mpr/Superfission@abc/dist/jp/browser/index.svg?url=${encodeURIComponent('https://gpt.crax.lol/')}`,
	]);
	dom.window.close();
});

test('embedded pages post external-link clicks to the parent workspace', () => {
	const dom = new JSDOM(`<!doctype html><a id="ext" href="https://github.com/3mpr" target="_blank">gh</a>`, {
		url: 'https://nebula.example/en_US/settings/credits/',
	});
	const posted = [];
	const parent = { postMessage: (message, origin) => posted.push({ message, origin }) };
	const fakeWindow = {
		document: dom.window.document,
		location: { origin: ORIGIN, pathname: '/en_US/settings/credits/', assign: () => assert.fail('embedded pages must not navigate themselves') },
		self: {},
		top: parent,
		parent,
	};
	initSuperfissionBrowserLinks(fakeWindow);
	const event = new dom.window.MouseEvent('click', { bubbles: true, cancelable: true });
	dom.window.document.getElementById('ext').dispatchEvent(event);
	assert.equal(event.defaultPrevented, true);
	assert.deepEqual(posted, [{ message: { type: 'superfission-open-tab', url: 'https://github.com/3mpr' }, origin: ORIGIN }]);
	dom.window.close();
});
