import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExtensionError } from './errors.ts';
import { extensionDisplayName, manifestWarnings, parseExtensionManifest } from './manifest.ts';

function assertThrowsCode(fn, code) {
	let err;
	try {
		fn();
	} catch (e) {
		err = e;
	}
	assert.ok(err instanceof ExtensionError, `expected ExtensionError, got ${err}`);
	assert.equal(err.code, code);
	return err;
}

const base = { manifest_version: 3, name: 'Nebula Helper', version: '1.2.3' };

test('parses a full MV3 manifest', () => {
	const m = parseExtensionManifest(
		JSON.stringify({
			...base,
			description: 'Helps things.',
			default_locale: 'en',
			permissions: ['storage', 'activeTab'],
			host_permissions: ['https://example.com/*'],
			background: { service_worker: 'sw.js', type: 'module' },
			action: {
				default_title: 'Helper',
				default_popup: 'popup.html',
				default_icon: { 16: 'icon16.png', 48: 'icon48.png' }
			},
			content_scripts: [
				{
					matches: ['https://example.com/*'],
					exclude_matches: ['https://example.com/logout*'],
					js: ['content.js'],
					css: ['content.css'],
					run_at: 'document_idle',
					all_frames: true
				}
			],
			web_accessible_resources: [{ resources: ['img/logo.png'], matches: ['<all_urls>'] }],
			icons: { 16: 'icon16.png', 128: 'icon128.png' },
			options_page: 'options.html'
		})
	);
	assert.equal(m.manifest_version, 3);
	assert.equal(m.name, 'Nebula Helper');
	assert.equal(m.version, '1.2.3');
	assert.equal(m.description, 'Helps things.');
	assert.deepEqual(m.permissions, ['storage', 'activeTab']);
	assert.deepEqual(m.host_permissions, ['https://example.com/*']);
	assert.equal(m.background.service_worker, 'sw.js');
	assert.equal(m.background.type, 'module');
	assert.equal(m.action.default_popup, 'popup.html');
	assert.equal(m.action.default_title, 'Helper');
	assert.deepEqual(m.action.default_icon, { 16: 'icon16.png', 48: 'icon48.png' });
	assert.equal(m.content_scripts.length, 1);
	assert.deepEqual(m.content_scripts[0].matches, ['https://example.com/*']);
	assert.deepEqual(m.content_scripts[0].js, ['content.js']);
	assert.deepEqual(m.content_scripts[0].css, ['content.css']);
	assert.equal(m.content_scripts[0].run_at, 'document_idle');
	assert.deepEqual(m.web_accessible_resources, [
		{ resources: ['img/logo.png'], matches: ['<all_urls>'] }
	]);
	assert.deepEqual(m.icons, { 16: 'icon16.png', 128: 'icon128.png' });
	assert.equal(m.options_page, 'options.html');
	// Unknown-but-harmless top-level fields are preserved.
	assert.equal(m.default_locale, 'en');
});

test('minimal MV3 manifest parses; absent optional arrays are undefined', () => {
	const m = parseExtensionManifest(JSON.stringify(base));
	assert.equal(m.manifest_version, 3);
	assert.equal(m.permissions, undefined);
	assert.equal(m.host_permissions, undefined);
	assert.equal(m.content_scripts, undefined);
	assert.equal(m.web_accessible_resources, undefined);
	assert.equal(m.background, undefined);
	assert.equal(m.action, undefined);
});

test('missing and unsupported manifest_version values are rejected as mv2-unsupported', () => {
	const missing = assertThrowsCode(
		() => parseExtensionManifest(JSON.stringify({ name: 'X', version: '1.0' })),
		'mv2-unsupported'
	);
	assert.match(missing.message, /only Manifest V2 and V3 extensions are supported/);
	for (const manifest_version of [4, '3', 1, 0, null]) {
		const err = assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, manifest_version })),
			'mv2-unsupported'
		);
		assert.match(err.message, /only Manifest V2 and V3 extensions are supported/);
	}
});

test('MV2 manifest parses and normalizes to the MV3 shape', () => {
	const m = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			permissions: ['storage', 'https://example.com/*', '<all_urls>', 'tabs'],
			host_permissions: ['https://example.com/*'],
			browser_action: {
				default_title: 'Helper',
				default_popup: 'popup.html',
				default_icon: { 16: 'icon16.png', 48: 'icon48.png' }
			},
			background: { scripts: ['bg.js'], persistent: false },
			web_accessible_resources: ['img/logo.png', 'data.json'],
			content_scripts: [
				{
					matches: ['https://example.com/*'],
					css: ['content.css'],
					include_globs: ['https://example.com/*'],
					exclude_globs: ['https://example.com/logout*'],
					match_about_blank: true
				}
			]
		})
	);
	assert.equal(m.manifest_version, 2);
	// browser_action populates action, and the original key is kept.
	assert.deepEqual(m.action, {
		default_title: 'Helper',
		default_popup: 'popup.html',
		default_icon: { 16: 'icon16.png', 48: 'icon48.png' }
	});
	assert.deepEqual(m.browser_action, m.action);
	// Host patterns move from permissions to host_permissions (deduped).
	assert.deepEqual(m.permissions, ['storage', 'tabs']);
	assert.deepEqual(m.host_permissions, ['https://example.com/*', '<all_urls>']);
	// MV2 background scripts/persistent are kept.
	assert.deepEqual(m.background.scripts, ['bg.js']);
	assert.equal(m.background.persistent, false);
	// Legacy string web_accessible_resources become a single MV3 entry.
	assert.deepEqual(m.web_accessible_resources, [
		{ resources: ['img/logo.png', 'data.json'], matches: ['<all_urls>'] }
	]);
	// CSS-only content scripts are allowed; MV2-only fields are preserved.
	assert.equal(m.content_scripts.length, 1);
	assert.equal(m.content_scripts[0].js, undefined);
	assert.deepEqual(m.content_scripts[0].css, ['content.css']);
	assert.deepEqual(m.content_scripts[0].include_globs, ['https://example.com/*']);
	assert.deepEqual(m.content_scripts[0].exclude_globs, ['https://example.com/logout*']);
	assert.equal(m.content_scripts[0].match_about_blank, true);
});

test('MV2 page_action populates action when no action/browser_action is present', () => {
	const pageOnly = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			page_action: { default_title: 'Page', default_popup: 'page.html' }
		})
	);
	assert.deepEqual(pageOnly.action, { default_title: 'Page', default_popup: 'page.html' });
	assert.deepEqual(pageOnly.page_action, pageOnly.action);

	const withAction = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			action: { default_title: 'Action' },
			browser_action: { default_title: 'Browser' }
		})
	);
	assert.equal(withAction.action.default_title, 'Action');
	assert.equal(withAction.browser_action.default_title, 'Browser');
});

test('MV2 object-form web_accessible_resources are unchanged', () => {
	const m = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			web_accessible_resources: [{ resources: ['img/logo.png'], matches: ['https://example.com/*'] }]
		})
	);
	assert.deepEqual(m.web_accessible_resources, [
		{ resources: ['img/logo.png'], matches: ['https://example.com/*'] }
	]);
});

test('MV2 background requires service_worker or scripts and validates their types', () => {
	for (const background of [
		{},
		{ persistent: true },
		{ scripts: 'bg.js' },
		{ scripts: [42] },
		{ scripts: ['bg.js'], persistent: 'yes' },
		{ service_worker: 42 }
	]) {
		assertThrowsCode(
			() =>
				parseExtensionManifest(JSON.stringify({ ...base, manifest_version: 2, background })),
			'invalid-manifest'
		);
	}
	const m = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			background: { scripts: ['bg.js'], persistent: true }
		})
	);
	assert.deepEqual(m.background.scripts, ['bg.js']);
	assert.equal(m.background.persistent, true);
});

test('MV3 manifests still reject MV2 keys as mv2-unsupported', () => {
	for (const extra of [
		{ browser_action: { default_title: 'Helper' } },
		{ page_action: { default_title: 'Helper' } },
		{ background: { scripts: ['bg.js'] } },
		{ background: { service_worker: 'sw.js', persistent: true } },
		{ background: { page: 'bg.html' } }
	]) {
		assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, ...extra })),
			'mv2-unsupported'
		);
	}
});

test('manifestWarnings does not flag host patterns in permissions for MV2', () => {
	const warnings = manifestWarnings({
		manifest_version: 2,
		name: 'Legacy',
		version: '1.0',
		permissions: ['https://example.com/*'],
		host_permissions: ['https://example.com/*']
	});
	assert.ok(!warnings.some((w) => w.includes('https://example.com/*')));
});

test('bad JSON and non-object documents are invalid-manifest', () => {
	for (const text of ['{nope', '', '   ', '[1,2]', '"just a string"', 'null', '42', 'true']) {
		assertThrowsCode(() => parseExtensionManifest(text), 'invalid-manifest');
	}
});

test('missing or empty name/version are invalid-manifest', () => {
	for (const doc of [
		{ manifest_version: 3, version: '1.0' },
		{ manifest_version: 3, name: 'X' },
		{ manifest_version: 3, name: '', version: '1.0' },
		{ manifest_version: 3, name: '   ', version: '1.0' },
		{ manifest_version: 3, name: 'X', version: '' },
		{ manifest_version: 3, name: 42, version: '1.0' },
		{ manifest_version: 3, name: 'X', version: 1 }
	]) {
		assertThrowsCode(() => parseExtensionManifest(JSON.stringify(doc)), 'invalid-manifest');
	}
});

test('bad content_scripts are invalid-manifest', () => {
	const bad = [
		'content.js',
		[42],
		['content.js'],
		[{ js: ['a.js'] }],
		[{ matches: ['<all_urls>'] }],
		[{ matches: '<all_urls>', js: ['a.js'] }],
		[{ matches: ['<all_urls>'], js: 'a.js' }],
		[{ matches: ['<all_urls>'], js: [42] }],
		[{ matches: [42], js: ['a.js'] }],
		[{ matches: [], js: ['a.js'] }],
		[{ matches: ['<all_urls>'], js: [] }],
		[{ matches: ['<all_urls>'], js: ['a.js'], css: 'a.css' }],
		[{ matches: ['<all_urls>'], js: ['a.js'], run_at: 5 }]
	];
	for (const content_scripts of bad) {
		assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, content_scripts })),
			'invalid-manifest'
		);
	}
});

test('background.service_worker and action field types are validated', () => {
	for (const extra of [
		{ background: 'sw.js' },
		{ background: { service_worker: 42 } },
		{ background: { service_worker: ['sw.js'] } },
		{ background: { type: 5 } },
		{ action: 'popup.html' },
		{ action: { default_popup: 42 } },
		{ action: { default_title: ['x'] } },
		{ action: { default_icon: 42 } },
		{ action: { default_icon: ['icon.png'] } },
		{ action: { default_icon: { 16: 42 } } }
	]) {
		assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, ...extra })),
			'invalid-manifest'
		);
	}
	// String default_icon is fine.
	const m = parseExtensionManifest(
		JSON.stringify({ ...base, action: { default_icon: 'icon.png', default_popup: 'p.html' } })
	);
	assert.equal(m.action.default_icon, 'icon.png');
});

test('web_accessible_resources accept MV3 objects and legacy string arrays', () => {
	const legacy = parseExtensionManifest(
		JSON.stringify({ ...base, web_accessible_resources: ['img/logo.png', 'data.json'] })
	);
	assert.deepEqual(legacy.web_accessible_resources, ['img/logo.png', 'data.json']);

	const mv3 = parseExtensionManifest(
		JSON.stringify({
			...base,
			web_accessible_resources: [{ resources: ['img/logo.png'], matches: ['<all_urls>'] }]
		})
	);
	assert.deepEqual(mv3.web_accessible_resources, [
		{ resources: ['img/logo.png'], matches: ['<all_urls>'] }
	]);

	for (const war of [[42], [{ matches: ['<all_urls>'] }], [{ resources: 'a.png' }], 'a.png']) {
		assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, web_accessible_resources: war })),
			'invalid-manifest'
		);
	}
});

test('non-array optional fields are invalid-manifest', () => {
	for (const extra of [
		{ permissions: 'storage' },
		{ permissions: ['storage', 7] },
		{ host_permissions: '<all_urls>' },
		{ description: 42 },
		{ icons: ['icon.png'] },
		{ icons: { 16: 42 } }
	]) {
		assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, ...extra })),
			'invalid-manifest'
		);
	}
});

test('manifestWarnings notes unknown permissions and missing host_permissions', () => {
	const m = parseExtensionManifest(
		JSON.stringify({ ...base, permissions: ['storage', 'frobnicateXYZ'] })
	);
	const warnings = manifestWarnings(m);
	assert.ok(
		warnings.some((w) => w.includes('frobnicateXYZ')),
		`expected warning naming the unknown permission, got ${JSON.stringify(warnings)}`
	);
	assert.ok(!warnings.some((w) => w.includes('"storage"')));
	assert.ok(warnings.some((w) => w.includes('host_permissions')));
});

test('manifestWarnings is quiet for a known-permissions manifest with host_permissions', () => {
	const m = parseExtensionManifest(
		JSON.stringify({
			...base,
			description: 'Clean.',
			permissions: ['storage', 'activeTab'],
			host_permissions: ['<all_urls>'],
			background: { service_worker: 'sw.js' }
		})
	);
	assert.deepEqual(manifestWarnings(m), []);
});

test('manifestWarnings flags host patterns left in permissions', () => {
	const m = parseExtensionManifest(
		JSON.stringify({ ...base, permissions: ['https://example.com/*'] })
	);
	const warnings = manifestWarnings(m);
	assert.ok(warnings.some((w) => w.includes('https://example.com/*') && w.includes('host_permissions')));
});

test('extensionDisplayName returns plain names unchanged', () => {
	const m = parseExtensionManifest(JSON.stringify(base));
	assert.equal(extensionDisplayName(m), 'Nebula Helper');
});

test('extensionDisplayName strips unresolved __MSG_ keys to the raw key', () => {
	const m = parseExtensionManifest(JSON.stringify({ ...base, name: '__MSG_appName__' }));
	assert.equal(extensionDisplayName(m), 'appName');
	const malformed = parseExtensionManifest(JSON.stringify({ ...base, name: '__MSG_appName' }));
	assert.equal(extensionDisplayName(malformed), 'appName');
});

test('extensionDisplayName resolves MSG keys when a message catalog is supplied', () => {
	const m = parseExtensionManifest(JSON.stringify({ ...base, name: '__MSG_appName__' }));
	assert.equal(extensionDisplayName(m, { appName: 'Resolved Name' }), 'Resolved Name');
	assert.equal(extensionDisplayName(m, { other: 'Nope' }), 'appName');
});
