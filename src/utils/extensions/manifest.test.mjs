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

test('missing/non-integer manifest_version is invalid-manifest; integers other than 2/3 are mv2-unsupported', () => {
	for (const doc of [
		{ name: 'X', version: '1.0' },
		{ ...base, manifest_version: '3' },
		{ ...base, manifest_version: 2.5 },
		{ ...base, manifest_version: null },
		{ ...base, manifest_version: true }
	]) {
		const err = assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify(doc)),
			'invalid-manifest'
		);
		assert.match(err.message, /must be the integer 2 or 3/);
	}
	for (const manifest_version of [4, 1, 0, -1]) {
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

test('MV3 manifests normalize browser_action/page_action to action but still reject MV2 background keys', () => {
	// browser_action and page_action are accepted in MV3 (Firefox-style)
	// and normalize into `action`, keeping the original key.
	const browserOnly = parseExtensionManifest(
		JSON.stringify({ ...base, browser_action: { default_title: 'Browser', default_popup: 'b.html' } })
	);
	assert.deepEqual(browserOnly.action, { default_title: 'Browser', default_popup: 'b.html' });
	assert.deepEqual(browserOnly.browser_action, browserOnly.action);

	const pageOnly = parseExtensionManifest(
		JSON.stringify({ ...base, page_action: { default_title: 'Page', default_popup: 'p.html' } })
	);
	assert.deepEqual(pageOnly.action, { default_title: 'Page', default_popup: 'p.html' });
	assert.deepEqual(pageOnly.page_action, pageOnly.action);

	// An explicit MV3 `action` still wins over browser_action/page_action.
	const withAction = parseExtensionManifest(
		JSON.stringify({
			...base,
			action: { default_title: 'Action' },
			browser_action: { default_title: 'Browser' },
			page_action: { default_title: 'Page' }
		})
	);
	assert.equal(withAction.action.default_title, 'Action');
	assert.equal(withAction.browser_action.default_title, 'Browser');
	assert.equal(withAction.page_action.default_title, 'Page');

	// MV2-only background keys are still rejected in MV3.
	for (const extra of [
		{ background: { scripts: ['bg.js'] } },
		{ background: { service_worker: 'sw.js', persistent: true } },
		{ background: { page: 'bg.html' } }
	]) {
		const err = assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, ...extra })),
			'mv2-unsupported'
		);
		assert.match(err.message, /not supported in Manifest V3/);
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

test('web_accessible_resources: MV3 objects parse, MV3 strings are rejected, MV2 strings convert', () => {
	// String entries are MV2-only: an MV3 manifest using them is invalid.
	const mv3StringErr = assertThrowsCode(
		() =>
			parseExtensionManifest(
				JSON.stringify({ ...base, web_accessible_resources: ['img/logo.png', 'data.json'] })
			),
		'invalid-manifest'
	);
	assert.match(mv3StringErr.message, /must be an object/);
	assert.match(mv3StringErr.message, /String entries are only supported in Manifest V2/);

	// The same string form in an MV2 manifest converts to one MV3 entry.
	const mv2 = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			web_accessible_resources: ['img/logo.png', 'data.json']
		})
	);
	assert.deepEqual(mv2.web_accessible_resources, [
		{ resources: ['img/logo.png', 'data.json'], matches: ['<all_urls>'] }
	]);

	const mv3 = parseExtensionManifest(
		JSON.stringify({
			...base,
			web_accessible_resources: [{ resources: ['img/logo.png'], matches: ['<all_urls>'] }]
		})
	);
	assert.deepEqual(mv3.web_accessible_resources, [
		{ resources: ['img/logo.png'], matches: ['<all_urls>'] }
	]);

	// extension_ids are preserved, and exactly one of a non-empty
	// `matches` / non-empty `extension_ids` must be present.
	const byExtensionIds = parseExtensionManifest(
		JSON.stringify({
			...base,
			web_accessible_resources: [
				{ resources: ['a.png'], extension_ids: ['abcdefghijklmnop', 'qrstuvwxyz'] }
			]
		})
	);
	assert.deepEqual(byExtensionIds.web_accessible_resources, [
		{ resources: ['a.png'], extension_ids: ['abcdefghijklmnop', 'qrstuvwxyz'] }
	]);
	for (const war of [
		[{ resources: ['a.png'], matches: ['<all_urls>'], extension_ids: ['abcdefghijklmnop'] }],
		[{ resources: ['a.png'] }],
		[{ resources: ['a.png'], matches: [] }]
	]) {
		const err = assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, web_accessible_resources: war })),
			'invalid-manifest'
		);
		assert.match(err.message, /exactly one of/);
	}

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

test('manifestWarnings notes unknown permissions; a storage-only manifest gets no missing-host warning', () => {
	const m = parseExtensionManifest(
		JSON.stringify({ ...base, permissions: ['storage', 'frobnicateXYZ'] })
	);
	const warnings = manifestWarnings(m);
	assert.ok(
		warnings.some((w) => w.includes('frobnicateXYZ')),
		`expected warning naming the unknown permission, got ${JSON.stringify(warnings)}`
	);
	assert.ok(!warnings.some((w) => w.includes('"storage"')));
	// `storage` alone does not need host access, so no host_permissions
	// warning is raised for this manifest.
	assert.ok(
		!warnings.some((w) => w.includes('host_permissions')),
		`expected no host_permissions warning, got ${JSON.stringify(warnings)}`
	);

	// A host-dependent permission without host_permissions does warn.
	const hostful = parseExtensionManifest(
		JSON.stringify({ ...base, permissions: ['scripting'] })
	);
	assert.ok(manifestWarnings(hostful).some((w) => w.includes('host_permissions')));

	// So does a manifest with content_scripts but no host_permissions.
	const withContent = parseExtensionManifest(
		JSON.stringify({
			...base,
			content_scripts: [{ matches: ['https://example.com/*'], js: ['c.js'] }]
		})
	);
	assert.ok(manifestWarnings(withContent).some((w) => w.includes('host_permissions')));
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

test('JSONC comments parse; comment markers inside strings are unharmed', () => {
	const text = `{
		// a line comment
		"manifest_version": 3,
		/* a block
		   comment */
		"name": "Nebula Helper", // trailing comment
		"version": "1.2.3",
		"homepage_url": "https://example.com//docs",
		"description": "see https://example.com/* not a comment */ and a \\"quoted // bit\\""
	}`;
	const m = parseExtensionManifest(text);
	assert.equal(m.name, 'Nebula Helper');
	assert.equal(m.version, '1.2.3');
	assert.equal(m.homepage_url, 'https://example.com//docs');
	assert.equal(m.description, 'see https://example.com/* not a comment */ and a "quoted // bit"');
});

test('an XML manifest is invalid-manifest with a curated message, not the engine error', () => {
	for (const text of [
		'<?xml version="1.0" encoding="UTF-8"?><manifest manifest_version="2"><name>X</name></manifest>',
		'<html><body>not a manifest</body></html>',
		'  \n<manifest></manifest>'
	]) {
		const err = assertThrowsCode(() => parseExtensionManifest(text), 'invalid-manifest');
		assert.match(err.message, /not JSON|XML/);
		assert.doesNotMatch(err.message, /Unexpected token/);
	}
});

test('a trailing comma is invalid-manifest with a curated message, not the engine error', () => {
	const err = assertThrowsCode(
		() =>
			parseExtensionManifest(
				'{"manifest_version":3,"name":"X","version":"1.0",}'
			),
		'invalid-manifest'
	);
	assert.match(err.message, /not valid JSON/);
	assert.match(err.message, /trailing comma/i);
	assert.doesNotMatch(err.message, /Unexpected token/);
	assert.doesNotMatch(err.message, /position \d+/);
});

test('a doubled BOM still parses', () => {
	const m = parseExtensionManifest('\uFEFF\uFEFF' + JSON.stringify(base));
	assert.equal(m.name, 'Nebula Helper');
	assert.equal(m.manifest_version, 3);
});

test('version format rejects malformed versions and accepts dotted integers', () => {
	for (const version of ['abc', '01.2', '1.2.3.4.5', '1..2', '65536.1', '1.2.', 'v1.2']) {
		assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, version })),
			'invalid-manifest'
		);
	}
	for (const version of ['1.2.3', '1', '0.0', '1.2.3.4', '65535.0']) {
		const m = parseExtensionManifest(JSON.stringify({ ...base, version }));
		assert.equal(m.version, version);
	}
});

test('a padded name is trimmed', () => {
	const m = parseExtensionManifest(JSON.stringify({ ...base, name: '  Nebula Helper  ' }));
	assert.equal(m.name, 'Nebula Helper');
});

test('MV2 background.page parses and is preserved; page with scripts is rejected', () => {
	const m = parseExtensionManifest(
		JSON.stringify({ ...base, manifest_version: 2, background: { page: 'bg.html' } })
	);
	assert.equal(m.background.page, 'bg.html');

	for (const background of [
		{ page: 'bg.html', scripts: ['bg.js'] },
		{ page: 'bg.html', service_worker: 'sw.js' }
	]) {
		assertThrowsCode(
			() =>
				parseExtensionManifest(
					JSON.stringify({ ...base, manifest_version: 2, background })
				),
			'invalid-manifest'
		);
	}
});

test('an MV2 include_globs-only content script parses (MV3 still requires matches)', () => {
	const m = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			content_scripts: [
				{ include_globs: ['https://example.com/*'], js: ['content.js'] }
			]
		})
	);
	assert.deepEqual(m.content_scripts[0].matches, []);
	assert.deepEqual(m.content_scripts[0].include_globs, ['https://example.com/*']);
	assert.deepEqual(m.content_scripts[0].js, ['content.js']);

	assertThrowsCode(
		() =>
			parseExtensionManifest(
				JSON.stringify({
					...base,
					content_scripts: [
						{ include_globs: ['https://example.com/*'], js: ['content.js'] }
					]
				})
			),
		'invalid-manifest'
	);
});

test('an MV3 background {} without a service_worker is rejected', () => {
	for (const background of [{}, { type: 'module' }, { type: 'classic' }]) {
		const err = assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, background })),
			'invalid-manifest'
		);
		assert.match(err.message, /service_worker/);
	}
});

test('MV2 host paths in permissions are rewritten to /* in host_permissions', () => {
	const bare = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			permissions: ['storage', 'https://www.google.com/']
		})
	);
	assert.deepEqual(bare.permissions, ['storage']);
	assert.deepEqual(bare.host_permissions, ['https://www.google.com/*']);

	const pathed = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			permissions: ['https://www.google.com/foo/bar?x=1']
		})
	);
	assert.deepEqual(pathed.host_permissions, ['https://www.google.com/*']);
});

test('commands are validated and _execute_action is synthesized from _execute_browser_action', () => {
	for (const commands of [
		{ foo: { suggested_key: { default: 42 } } },
		{ foo: { suggested_key: { windows: ['Ctrl', 'B'] } } },
		{ foo: { suggested_key: 42 } },
		{ foo: { description: 42 } },
		{ foo: 'toggle' }
	]) {
		assertThrowsCode(
			() => parseExtensionManifest(JSON.stringify({ ...base, commands })),
			'invalid-manifest'
		);
	}

	const command = {
		description: 'Toggle the helper',
		suggested_key: { default: 'Ctrl+B', mac: 'Command+B' }
	};
	const m = parseExtensionManifest(
		JSON.stringify({ ...base, commands: { _execute_browser_action: command } })
	);
	assert.deepEqual(m.commands._execute_browser_action, command);
	assert.deepEqual(m.commands._execute_action, command);

	// An explicit _execute_action is not overwritten.
	const explicit = parseExtensionManifest(
		JSON.stringify({
			...base,
			commands: {
				_execute_action: { description: 'Explicit' },
				_execute_browser_action: command
			}
		})
	);
	assert.deepEqual(explicit.commands._execute_action, { description: 'Explicit' });

	// A valid suggested_key string form also parses.
	const stringKey = parseExtensionManifest(
		JSON.stringify({ ...base, commands: { foo: { suggested_key: 'Ctrl+B' } } })
	);
	assert.equal(stringKey.commands.foo.suggested_key, 'Ctrl+B');
});

test('the storage.session permission is normalized to storage', () => {
	const mv3 = parseExtensionManifest(
		JSON.stringify({ ...base, permissions: ['storage.session', 'storage', 'tabs'] })
	);
	assert.deepEqual(mv3.permissions, ['storage', 'tabs']);

	const mv2 = parseExtensionManifest(
		JSON.stringify({
			...base,
			manifest_version: 2,
			permissions: ['storage.session', 'https://example.com/*']
		})
	);
	assert.deepEqual(mv2.permissions, ['storage']);
	assert.deepEqual(mv2.host_permissions, ['https://example.com/*']);
});
