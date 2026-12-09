import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extensionPageCsp, parseExtensionCsp } from './csp.ts';

test('parses the MV2 string form', () => {
	const { directives, warnings } = parseExtensionCsp("script-src 'self'; object-src 'self'");
	assert.deepEqual(directives, {
		'script-src': ['self'],
		'object-src': ['self']
	});
	assert.deepEqual(warnings, []);
});

test('directive names are lowercased; values keep their case', () => {
	const { directives, warnings } = parseExtensionCsp(
		"SCRIPT-SRC 'self' HTTPS://Example.COM/*; Object-Src 'none'"
	);
	assert.deepEqual(directives, {
		'script-src': ['self', 'HTTPS://Example.COM/*'],
		'object-src': ['none']
	});
	assert.deepEqual(warnings, []);
});

test('values are tokenized on whitespace and surrounding quotes are stripped', () => {
	const { directives, warnings } = parseExtensionCsp(
		'script-src \'self\' "unsafe-inline" blob: data: https: \'nonce-abc123\' \'sha256-xyz=\' ;' +
			" img-src 'self' https://example.com/*"
	);
	assert.deepEqual(directives, {
		'script-src': ['self', 'unsafe-inline', 'blob:', 'data:', 'https:', 'nonce-abc123', 'sha256-xyz='],
		'img-src': ['self', 'https://example.com/*']
	});
	assert.deepEqual(warnings, []);
});

test('only a matching pair of surrounding quotes is stripped', () => {
	const { directives } = parseExtensionCsp("script-src 'self");
	assert.deepEqual(directives, { 'script-src': ["'self"] });
});

test('extra whitespace and empty segments are ignored', () => {
	const { directives, warnings } = parseExtensionCsp(
		"  script-src   'self'\t'unsafe-eval' ;; object-src 'self';  "
	);
	assert.deepEqual(directives, {
		'script-src': ['self', 'unsafe-eval'],
		'object-src': ['self']
	});
	assert.deepEqual(warnings, []);
});

test('a directive with no values yields an empty list', () => {
	const { directives, warnings } = parseExtensionCsp("script-src; object-src 'self'");
	assert.deepEqual(directives, { 'script-src': [], 'object-src': ['self'] });
	assert.deepEqual(warnings, []);
});

test('duplicate directives merge in encounter order with a warning', () => {
	const { directives, warnings } = parseExtensionCsp(
		"script-src 'self'; object-src 'self'; SCRIPT-SRC 'unsafe-eval'"
	);
	assert.deepEqual(directives, {
		'script-src': ['self', 'unsafe-eval'],
		'object-src': ['self']
	});
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /duplicate/i);
	assert.ok(warnings[0].includes('script-src'));
});

test('duplicate value tokens are preserved (only directives merge)', () => {
	const { directives, warnings } = parseExtensionCsp("script-src 'self' 'self'");
	assert.deepEqual(directives, { 'script-src': ['self', 'self'] });
	assert.deepEqual(warnings, []);
});

test('parses the MV3 object form, flattening extension_pages and sandbox', () => {
	const { directives, warnings } = parseExtensionCsp({
		extension_pages: "script-src 'self'; object-src 'self'",
		sandbox: "script-src 'unsafe-inline'; child-src 'self'"
	});
	// The two contexts share one record, so the repeated script-src
	// merges (with a warning) instead of overwriting.
	assert.deepEqual(directives, {
		'script-src': ['self', 'unsafe-inline'],
		'object-src': ['self'],
		'child-src': ['self']
	});
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /duplicate/i);
});

test('MV3 object with a single field parses without warnings', () => {
	for (const value of [
		{ extension_pages: "script-src 'self'" },
		{ sandbox: "script-src 'self'" }
	]) {
		const { directives, warnings } = parseExtensionCsp(value);
		assert.deepEqual(directives, { 'script-src': ['self'] });
		assert.deepEqual(warnings, []);
	}
});

test('unknown keys are ignored when a known field is present', () => {
	const { directives, warnings } = parseExtensionCsp({
		extension_pages: "script-src 'self'",
		some_future_field: 42
	});
	assert.deepEqual(directives, { 'script-src': ['self'] });
	assert.deepEqual(warnings, []);
});

test('a non-string MV3 field warns and is skipped', () => {
	const { directives, warnings } = parseExtensionCsp({
		extension_pages: 42,
		sandbox: "object-src 'self'"
	});
	assert.deepEqual(directives, { 'object-src': ['self'] });
	assert.equal(warnings.length, 1);
	assert.match(warnings[0], /extension_pages/);
	assert.match(warnings[0], /must be a string/);
});

test('empty MV3 fields and objects without known fields are invalid', () => {
	for (const value of [{ extension_pages: '' }, { sandbox: '   ' }, {}, { other: "script-src 'self'" }]) {
		const { directives, warnings } = parseExtensionCsp(value);
		assert.deepEqual(directives, {});
		assert.ok(warnings.length >= 1, JSON.stringify(value));
	}
	assert.match(parseExtensionCsp({ extension_pages: '' }).warnings[0], /empty/);
	assert.match(parseExtensionCsp({}).warnings[0], /Invalid content security policy/);
});

test('invalid input yields empty directives plus a warning and never throws', () => {
	const invalid = [null, undefined, 42, true, [], ["script-src 'self'"], Symbol('csp'), 10n, () => {}];
	for (const value of invalid) {
		assert.doesNotThrow(() => parseExtensionCsp(value));
		const { directives, warnings } = parseExtensionCsp(value);
		assert.deepEqual(directives, {});
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /Invalid content security policy/);
	}
});

test('empty or separator-only strings are invalid', () => {
	for (const value of ['', '   ', ';;;', ' ; \t; ']) {
		const { directives, warnings } = parseExtensionCsp(value);
		assert.deepEqual(directives, {});
		assert.equal(warnings.length, 1);
		assert.match(warnings[0], /empty/);
	}
});

test('extensionPageCsp returns the joined, quoted script-src tokens for MV3 extension_pages', () => {
	const manifest = {
		content_security_policy: {
			extension_pages: "script-src 'self' 'unsafe-eval'; object-src 'self'"
		}
	};
	assert.equal(extensionPageCsp(manifest), "'self' 'unsafe-eval'");
});

test('extensionPageCsp reads the MV2 string form and re-quotes keywords only', () => {
	const manifest = {
		content_security_policy: "script-src 'self' blob:; object-src 'none'"
	};
	assert.equal(extensionPageCsp(manifest), "'self' blob:");

	// Nonce/hash tokens are quoted; URL/scheme tokens stay bare.
	assert.equal(
		extensionPageCsp({
			content_security_policy: "script-src 'nonce-abc123' https: 'sha256-xyz='"
		}),
		"'nonce-abc123' https: 'sha256-xyz='"
	);
});

test('extensionPageCsp joins merged duplicate script-src directives with quoted tokens', () => {
	const manifest = {
		content_security_policy: {
			extension_pages: "SCRIPT-SRC 'self'; script-src blob:"
		}
	};
	assert.equal(extensionPageCsp(manifest), "'self' blob:");
});

test("extensionPageCsp falls back default-src-only and script-src-elem, and empty script-src is 'none'", () => {
	// No script-src: default-src is the fallback.
	assert.equal(
		extensionPageCsp({
			content_security_policy: { extension_pages: "default-src 'self'" }
		}),
		"'self'"
	);
	assert.equal(
		extensionPageCsp({
			content_security_policy: { extension_pages: 'default-src blob:' }
		}),
		'blob:'
	);
	// script-src-elem sits between script-src and default-src.
	assert.equal(
		extensionPageCsp({
			content_security_policy: {
				extension_pages: "script-src-elem 'unsafe-inline'; default-src 'self'"
			}
		}),
		"'unsafe-inline'"
	);
	// script-src itself wins over the fallbacks when present.
	assert.equal(
		extensionPageCsp({
			content_security_policy: {
				extension_pages: "script-src blob:; default-src 'self'"
			}
		}),
		'blob:'
	);
	// A present-but-empty directive blocks everything.
	assert.equal(
		extensionPageCsp({
			content_security_policy: { extension_pages: 'script-src;' }
		}),
		"'none'"
	);
	assert.equal(
		extensionPageCsp({
			content_security_policy: { extension_pages: "script-src; default-src 'self'" }
		}),
		"'none'"
	);
});

test('extensionPageCsp ignores the MV3 sandbox policy', () => {
	assert.equal(
		extensionPageCsp({ content_security_policy: { sandbox: "script-src 'self'" } }),
		undefined
	);
	assert.equal(
		extensionPageCsp({
			content_security_policy: {
				sandbox: "script-src 'unsafe-inline'",
				extension_pages: "object-src 'self'"
			}
		}),
		undefined
	);
});

test('extensionPageCsp is undefined without any script/default directive', () => {
	for (const manifest of [
		{},
		{ content_security_policy: "object-src 'self'" },
		{ content_security_policy: { extension_pages: "object-src 'self'" } },
		{ content_security_policy: { extension_pages: '' } },
		// default-src fallback applied in the fallback test above; an
		// empty script-src is "'none'", not undefined (also covered there).
		{ content_security_policy: 42 },
		{ content_security_policy: { extension_pages: 42 } }
	]) {
		assert.equal(extensionPageCsp(manifest), undefined, JSON.stringify(manifest));
	}
});

test('extensionPageCsp never throws on junk manifests', () => {
	for (const manifest of [null, undefined, 42, 'manifest.json', [], true]) {
		assert.doesNotThrow(() => extensionPageCsp(manifest));
		assert.equal(extensionPageCsp(manifest), undefined);
	}
});
