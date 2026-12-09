import assert from 'node:assert/strict';
import test from 'node:test';

const { normalizedWarEntries, isWebAccessible } = await import('./war.ts');

test('normalizedWarEntries: MV2 string arrays become one <all_urls> entry', () => {
	assert.deepEqual(
		normalizedWarEntries({
			manifest_version: 2,
			web_accessible_resources: ['img/logo.png', 'data.json']
		}),
		[{ resources: ['img/logo.png', 'data.json'], matches: ['<all_urls>'] }]
	);
	assert.deepEqual(
		normalizedWarEntries({ manifest_version: 2, web_accessible_resources: ['a.js'] }),
		[{ resources: ['a.js'], matches: ['<all_urls>'] }]
	);
});

test('normalizedWarEntries: MV3 objects are preserved', () => {
	assert.deepEqual(
		normalizedWarEntries({
			manifest_version: 3,
			web_accessible_resources: [
				{ resources: ['img/logo.png'], matches: ['<all_urls>'] },
				{ resources: ['data.json', 'js/app.js'], matches: ['https://example.com/*'] }
			]
		}),
		[
			{ resources: ['img/logo.png'], matches: ['<all_urls>'] },
			{ resources: ['data.json', 'js/app.js'], matches: ['https://example.com/*'] }
		]
	);
});

test('normalizedWarEntries: mixed strings and objects', () => {
	assert.deepEqual(
		normalizedWarEntries({
			web_accessible_resources: [
				'a.png',
				{ resources: ['b.png'], matches: ['https://example.com/*'] },
				'c.css'
			]
		}),
		[
			{ resources: ['a.png', 'c.css'], matches: ['<all_urls>'] },
			{ resources: ['b.png'], matches: ['https://example.com/*'] }
		]
	);
});

test('normalizedWarEntries: invalid inputs yield no entries', () => {
	for (const junk of [null, undefined, 42, 'manifest', [], true]) {
		assert.deepEqual(normalizedWarEntries(junk), [], String(junk));
	}
	assert.deepEqual(normalizedWarEntries({}), []);
	assert.deepEqual(normalizedWarEntries({ web_accessible_resources: 'a.png' }), []);
	assert.deepEqual(normalizedWarEntries({ web_accessible_resources: [] }), []);
	assert.deepEqual(normalizedWarEntries({ web_accessible_resources: [42, null, {}] }), []);
});

test('normalizedWarEntries: missing/invalid matches become an empty array', () => {
	assert.deepEqual(
		normalizedWarEntries({ web_accessible_resources: [{ resources: ['a.png'] }] }),
		[{ resources: ['a.png'], matches: [] }]
	);
	assert.deepEqual(
		normalizedWarEntries({
			web_accessible_resources: [{ resources: ['a.png'], matches: [] }]
		}),
		[{ resources: ['a.png'], matches: [] }]
	);
});

test('normalizedWarEntries: non-string items are dropped', () => {
	assert.deepEqual(
		normalizedWarEntries({
			web_accessible_resources: [
				{ resources: ['a.png', 42, null], matches: ['<all_urls>', 7] }
			]
		}),
		[{ resources: ['a.png'], matches: ['<all_urls>'] }]
	);
});

test('normalizedWarEntries: extension_ids are preserved', () => {
	assert.deepEqual(
		normalizedWarEntries({
			manifest_version: 3,
			web_accessible_resources: [
				{
					resources: ['a.png'],
					matches: ['<all_urls>'],
					extension_ids: ['abcdefghijklmnop', 'qrstuvwxyzabcdef'],
					use_dynamic_url: true
				},
				{ resources: ['b.png'], extension_ids: ['onlytheowner'] }
			]
		}),
		[
			{
				resources: ['a.png'],
				matches: ['<all_urls>'],
				extension_ids: ['abcdefghijklmnop', 'qrstuvwxyzabcdef'],
				use_dynamic_url: true
			},
			{ resources: ['b.png'], matches: [], extension_ids: ['onlytheowner'] }
		]
	);
	// Non-string extension_ids items are dropped; a non-array is ignored.
	assert.deepEqual(
		normalizedWarEntries({
			web_accessible_resources: [
				{ resources: ['a.png'], matches: [], extension_ids: ['ok-id', 42, null] },
				{ resources: ['b.png'], matches: ['<all_urls>'], extension_ids: 'not-an-array' }
			]
		}),
		[
			{ resources: ['a.png'], matches: [], extension_ids: ['ok-id'] },
			{ resources: ['b.png'], matches: ['<all_urls>'] }
		]
	);
});

test('isWebAccessible: extension_ids grant the listed requester extension only', () => {
	const ext = {
		id: 'owner-extension',
		manifest: {
			manifest_version: 3,
			web_accessible_resources: [
				{ resources: ['a.png'], extension_ids: ['requester-extension'] }
			]
		}
	};
	assert.equal(
		isWebAccessible(ext, 'a.png', 'chrome-extension://requester-extension/page.html'),
		true
	);
	assert.equal(
		isWebAccessible(ext, 'a.png', { requesterExtensionId: 'requester-extension' }),
		true
	);
	assert.equal(
		isWebAccessible(ext, 'a.png', 'chrome-extension://other-extension/page.html'),
		false
	);
	assert.equal(isWebAccessible(ext, 'a.png', 'https://example.com/page'), false);
	// The owner extension itself may access any listed resource.
	assert.equal(
		isWebAccessible(ext, 'a.png', 'chrome-extension://owner-extension/page.html'),
		true
	);
});

test('normalizedWarEntries: returned arrays are copies', () => {
	const manifest = {
		web_accessible_resources: ['a.png'],
	};
	const entries = normalizedWarEntries(manifest);
	entries[0].resources.push('mutated.png');
	assert.deepEqual(manifest.web_accessible_resources, ['a.png']);
});

test('isWebAccessible: MV2 strings are accessible from any permitted origin', () => {
	const ext = { manifest: { web_accessible_resources: ['img/logo.png', 'data.json'] } };
	assert.equal(isWebAccessible(ext, 'img/logo.png', 'https://example.com/page'), true);
	assert.equal(isWebAccessible(ext, 'data.json', 'http://other.example.org/'), true);
	assert.equal(isWebAccessible(ext, 'img/logo.png', 'https://sub.example.com/a/b'), true);
	// <all_urls> does not cover non-permitted schemes.
	assert.equal(isWebAccessible(ext, 'img/logo.png', 'data:text/html,hi'), false);
	// Resource not listed.
	assert.equal(isWebAccessible(ext, 'img/other.png', 'https://example.com/page'), false);
});

test('isWebAccessible: MV3 objects require both resource and origin match', () => {
	const ext = {
		manifest: {
			web_accessible_resources: [
				{ resources: ['img/logo.png'], matches: ['https://example.com/*'] }
			]
		}
	};
	assert.equal(isWebAccessible(ext, 'img/logo.png', 'https://example.com/page'), true);
	assert.equal(isWebAccessible(ext, 'img/logo.png', 'https://example.com/'), true);
	// Origin mismatch: wrong host, wrong scheme, and wrong path.
	assert.equal(isWebAccessible(ext, 'img/logo.png', 'https://other.com/page'), false);
	assert.equal(isWebAccessible(ext, 'img/logo.png', 'http://example.com/page'), false);
});

test('isWebAccessible: match patterns restrict scheme, host, and path', () => {
	const ext = {
		manifest: {
			web_accessible_resources: [
				{ resources: ['a.js'], matches: ['https://*.example.com/app/*'] }
			]
		}
	};
	assert.equal(isWebAccessible(ext, 'a.js', 'https://www.example.com/app/main'), true);
	assert.equal(isWebAccessible(ext, 'a.js', 'https://example.com/app/main'), true);
	assert.equal(isWebAccessible(ext, 'a.js', 'https://www.example.com/other/main'), false);
	assert.equal(isWebAccessible(ext, 'a.js', 'https://www.other.com/app/main'), false);
	assert.equal(isWebAccessible(ext, 'a.js', 'http://www.example.com/app/main'), false);
});

test('isWebAccessible: any matching entry suffices', () => {
	const ext = {
		manifest: {
			web_accessible_resources: [
				{ resources: ['a.png'], matches: ['https://a.example/*'] },
				{ resources: ['a.png'], matches: ['https://b.example/*'] }
			]
		}
	};
	assert.equal(isWebAccessible(ext, 'a.png', 'https://b.example/page'), true);
	assert.equal(isWebAccessible(ext, 'a.png', 'https://c.example/page'), false);
});

test('isWebAccessible: empty matches array is never accessible', () => {
	const ext = {
		manifest: { web_accessible_resources: [{ resources: ['a.png'], matches: [] }] }
	};
	assert.equal(isWebAccessible(ext, 'a.png', 'https://example.com/page'), false);
	const missing = { manifest: { web_accessible_resources: [{ resources: ['a.png'] }] } };
	assert.equal(isWebAccessible(missing, 'a.png', 'https://example.com/page'), false);
});

test('isWebAccessible: resource globs are anchored and * matches any characters', () => {
	const ext = {
		manifest: {
			web_accessible_resources: [
				{ resources: ['images/*.png'], matches: ['<all_urls>'] }
			]
		}
	};
	assert.equal(isWebAccessible(ext, 'images/logo.png', 'https://example.com/'), true);
	// * matches across path separators and zero characters.
	assert.equal(isWebAccessible(ext, 'images/icons/deep/logo.png', 'https://example.com/'), true);
	assert.equal(isWebAccessible(ext, 'images/.png', 'https://example.com/'), true);
	// Anchored: prefixes and suffixes must match in full.
	assert.equal(isWebAccessible(ext, 'images/logo.png.bak', 'https://example.com/'), false);
	assert.equal(isWebAccessible(ext, 'ximages/logo.png', 'https://example.com/'), false);
	assert.equal(isWebAccessible(ext, 'images/logo.jpg', 'https://example.com/'), false);
	assert.equal(isWebAccessible(ext, 'images/logo', 'https://example.com/'), false);
});

test('isWebAccessible: leading / is stripped from both glob and path', () => {
	const withSlashGlob = {
		manifest: { web_accessible_resources: ['/img/logo.png'] }
	};
	assert.equal(
		isWebAccessible(withSlashGlob, '/img/logo.png', 'https://example.com/'),
		true
	);
	assert.equal(isWebAccessible(withSlashGlob, 'img/logo.png', 'https://example.com/'), true);

	const ext = {
		manifest: {
			web_accessible_resources: [
				{ resources: ['/images/*.png'], matches: ['https://example.com/*'] }
			]
		}
	};
	assert.equal(isWebAccessible(ext, '/images/logo.png', 'https://example.com/'), true);
	assert.equal(isWebAccessible(ext, 'images/logo.png', 'https://example.com/'), true);
});

test('isWebAccessible: * alone matches any path; regex characters are literal', () => {
	const star = {
		manifest: { web_accessible_resources: [{ resources: ['*'], matches: ['<all_urls>'] }] }
	};
	assert.equal(isWebAccessible(star, 'anything/at/all.js', 'https://example.com/'), true);

	const dotted = {
		manifest: {
			web_accessible_resources: [{ resources: ['file.txt'], matches: ['<all_urls>'] }]
		}
	};
	assert.equal(isWebAccessible(dotted, 'file.txt', 'https://example.com/'), true);
	assert.equal(isWebAccessible(dotted, 'fileXtxt', 'https://example.com/'), false);
	assert.equal(isWebAccessible(dotted, 'file.txt.bak', 'https://example.com/'), false);
});

test('isWebAccessible: invalid inputs are false and never throw', () => {
	const ext = {
		manifest: { web_accessible_resources: [{ resources: ['a.png'], matches: ['<all_urls>'] }] }
	};
	for (const junkExt of [null, undefined, 42, 'ext', {}, { manifest: null }, { manifest: {} }]) {
		assert.doesNotThrow(() => isWebAccessible(junkExt, 'a.png', 'https://example.com/'));
		assert.equal(isWebAccessible(junkExt, 'a.png', 'https://example.com/'), false);
	}
	for (const junkPath of [null, undefined, 42, '', '/', {}]) {
		assert.equal(isWebAccessible(ext, junkPath, 'https://example.com/'), false);
	}
	for (const junkUrl of [null, undefined, 42, '', 'not a url', '/relative', {}]) {
		assert.equal(isWebAccessible(ext, 'a.png', junkUrl), false);
	}
	assert.equal(isWebAccessible(ext, 'a.png', 'not a url'), false);
	// Invalid match patterns simply do not match.
	const badPattern = {
		manifest: {
			web_accessible_resources: [{ resources: ['a.png'], matches: ['not a pattern'] }]
		}
	};
	assert.equal(isWebAccessible(badPattern, 'a.png', 'https://example.com/'), false);
});
