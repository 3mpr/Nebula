import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractHostPermissions, splitPermissions } from './permissions.ts';

test('splitPermissions separates API permissions from host patterns', () => {
	assert.deepEqual(
		splitPermissions([
			'storage',
			'https://example.com/*',
			'tabs',
			'*://*.example.com/*',
			'<all_urls>',
			'activeTab',
			'file:///foo*'
		]),
		{
			api: ['storage', 'tabs', 'activeTab'],
			hosts: [
				'https://example.com/*',
				'*://*.example.com/*',
				'<all_urls>',
				'file:///foo*'
			]
		}
	);
});

test('splitPermissions trims entries before classifying and storing them', () => {
	assert.deepEqual(splitPermissions(['  storage  ', '\t<all_urls> ', ' https://example.com/* ']), {
		api: ['storage'],
		hosts: ['<all_urls>', 'https://example.com/*']
	});
});

test('splitPermissions treats only :// entries and exact <all_urls> as hosts', () => {
	// No '://' (and not exactly '<all_urls>') means API permission, per spec.
	assert.deepEqual(
		splitPermissions(['example.com/*', 'https:example.com/*', '<ALL_URLS>', '<all_urls>extra']),
		{
			api: ['example.com/*', 'https:example.com/*', '<ALL_URLS>', '<all_urls>extra'],
			hosts: []
		}
	);
	assert.deepEqual(splitPermissions(['custom://example.com/*']), {
		api: [],
		hosts: ['custom://example.com/*']
	});
});

test('splitPermissions dedupes each bucket preserving first-seen order', () => {
	assert.deepEqual(
		splitPermissions([
			'tabs',
			'https://b.example/*',
			'storage',
			'https://a.example/*',
			'tabs',
			' https://b.example/* ',
			'storage',
			'https://a.example/*'
		]),
		{
			api: ['tabs', 'storage'],
			hosts: ['https://b.example/*', 'https://a.example/*']
		}
	);
});

test('splitPermissions ignores non-strings and blank entries', () => {
	assert.deepEqual(
		splitPermissions(['storage', null, undefined, 42, true, {}, [], '', '   ', 'tabs']),
		{ api: ['storage', 'tabs'], hosts: [] }
	);
	assert.deepEqual(splitPermissions([]), { api: [], hosts: [] });
	for (const junk of [null, undefined, 42, 'storage', {}]) {
		assert.deepEqual(splitPermissions(junk), { api: [], hosts: [] });
	}
});

test('splitPermissions treats bare wildcard-host and urn: entries as hosts', () => {
	assert.deepEqual(
		splitPermissions(['storage', '*.example.com/*', 'urn:*', 'urn:example:foo']),
		{
			api: ['storage'],
			hosts: ['*.example.com/*', 'urn:*', 'urn:example:foo']
		}
	);
});

test('splitPermissions normalizes storage.session to storage (deduped)', () => {
	assert.deepEqual(splitPermissions(['storage.session']), {
		api: ['storage'],
		hosts: []
	});
	assert.deepEqual(splitPermissions(['storage.session', 'storage', 'tabs', ' storage.session ']), {
		api: ['storage', 'tabs'],
		hosts: []
	});
	assert.deepEqual(
		extractHostPermissions({ permissions: ['storage.session', 'https://a.example/*'] }),
		{ api: ['storage'], hosts: ['https://a.example/*'] }
	);
});

test('extractHostPermissions returns API permissions from permissions', () => {
	assert.deepEqual(extractHostPermissions({ permissions: ['storage', 'tabs'] }), {
		api: ['storage', 'tabs'],
		hosts: []
	});
});

test('extractHostPermissions merges host_permissions first, then hosts from permissions', () => {
	assert.deepEqual(
		extractHostPermissions({
			permissions: ['storage', 'https://b.example/*', 'https://a.example/*', '<all_urls>'],
			host_permissions: ['https://a.example/*', 'https://c.example/*']
		}),
		{
			api: ['storage'],
			hosts: [
				'https://a.example/*',
				'https://c.example/*',
				'https://b.example/*',
				'<all_urls>'
			]
		}
	);
});

test('extractHostPermissions dedupes and trims host_permissions and ignores non-strings', () => {
	assert.deepEqual(
		extractHostPermissions({
			permissions: ['https://a.example/*', 'https://a.example/*'],
			host_permissions: [' <all_urls> ', '<all_urls>', null, 42, ' https://a.example/* ']
		}),
		{ api: [], hosts: ['<all_urls>', 'https://a.example/*'] }
	);
});

test('extractHostPermissions handles missing fields and malformed manifests', () => {
	assert.deepEqual(extractHostPermissions({}), { api: [], hosts: [] });
	assert.deepEqual(extractHostPermissions({ host_permissions: ['https://a.example/*'] }), {
		api: [],
		hosts: ['https://a.example/*']
	});
	assert.deepEqual(extractHostPermissions(null), { api: [], hosts: [] });
	assert.deepEqual(extractHostPermissions({ permissions: 'storage', host_permissions: 42 }), {
		api: [],
		hosts: []
	});
	assert.deepEqual(extractHostPermissions({ permissions: [null, 'storage', 7] }), {
		api: ['storage'],
		hosts: []
	});
});
