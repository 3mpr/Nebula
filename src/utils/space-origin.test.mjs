import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
const publicModule = readFileSync(
	new URL('./proxyContext.ts', import.meta.url),
	'utf8'
);
const originModule = publicModule.match(
	/export \{ spaceGamesUrl \} from '([^']+)'/
)[1];
const { spaceGamesUrl, gamesBrowserUrl } = await import(new URL(originModule, import.meta.url));

test('defaults absent Space origins but preserves explicitly configured mounts and query strings', () => {
	for (const origin of [undefined, '', '  ']) {
		assert.equal(
			spaceGamesUrl(origin),
			'https://gointospace.app/?view=games'
		);
	}
	assert.equal(
		spaceGamesUrl('https://space.example/mount/?other=1'),
		'https://space.example/mount/?other=1&view=games'
	);
	assert.throws(() => spaceGamesUrl('javascript:alert(1)'), /HTTP/);
	assert.throws(
		() => spaceGamesUrl('https://user:password@example.com'),
		/credentials/
	);
});

test('games open through the browser workspace with the Space URL encoded', () => {
	for (const lang of ['en_US', 'de_DE', undefined]) {
		const href = gamesBrowserUrl(lang ?? '');
		assert.ok(href.startsWith('/en_US/browser/?url='));
		assert.equal(
			decodeURIComponent(href.split('?url=')[1]),
			'https://gointospace.app/?view=games'
		);
	}
	const jp = gamesBrowserUrl('jp', 'https://space.example/mount/?other=1');
	assert.ok(jp.startsWith('/jp/browser/?url='));
	assert.equal(
		decodeURIComponent(jp.split('?url=')[1]),
		'https://space.example/mount/?other=1&view=games'
	);
	assert.throws(() => gamesBrowserUrl('en_US', 'javascript:alert(1)'), /HTTP/);
});

test('games page redirects into the workspace instead of hosting its own frame', () => {
	const page = readFileSync(
		new URL('../pages/[lang]/games.astro', import.meta.url),
		'utf8'
	);
	assert.match(page, /gamesBrowserUrl/);
	assert.match(page, /id="games-browser-link"/);
	assert.doesNotMatch(page, /data-astro-reload/);
	assert.match(page, /navigate\(link\.href/);
	assert.match(page, /superfission-navigate-frame/);
	assert.doesNotMatch(page, /createFrame|id="chango"/);
});
