import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { appBrowserUrl, browserDestUrl, sfDestUrl } from './browserLink.ts';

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

test('header and mobile Discord links open through the workspace in a new tab', () => {
	for (const file of ['../components/Header.astro', '../components/MobileNavigation.astro']) {
		const source = readFileSync(new URL(file, import.meta.url), 'utf8');
		assert.match(source, /browserDestUrl\(lang, "https:\/\/discord\.gg\/g6aHY2Ufhx"\)/);
		assert.match(source, /target="_blank" rel="noopener noreferrer" reload/);
		assert.doesNotMatch(source, /route="https:\/\/discord\.gg/);
	}
	const button = readFileSync(new URL('../components/HeaderButton.astro', import.meta.url), 'utf8');
	assert.match(button, /data-astro-reload=\{reload \|\| undefined\}/);
	assert.match(button, /searchParams\.has\("url"\)/);
});
