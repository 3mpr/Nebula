import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	formatMessage,
	loadExtensionCatalogs,
	localizeManifestField,
	parseMessagesJson
} from './locales.ts';

test('parseMessagesJson: invalid input yields an empty catalog', () => {
	for (const text of ['', 'not json', '[1,2]', '"just a string"', 'null', '{broken', '{"a":}']) {
		assert.deepEqual({ ...parseMessagesJson(text) }, {}, JSON.stringify(text));
	}
	for (const junk of [null, undefined, 42, {}]) {
		assert.deepEqual({ ...parseMessagesJson(junk) }, {});
	}
});

test('parseMessagesJson: keys are lowercased, placeholders kept, message-less entries skipped', () => {
	const catalog = parseMessagesJson(
		JSON.stringify({
			AppName: { message: 'Nebula', description: 'ignored' },
			Greet: {
				message: 'Hello $USER$',
				placeholders: { user: { content: '$1' }, loud: { content: '!' } }
			},
			NoMessage: { description: 'no message here' },
			BadMessage: { message: 42 },
			PlainString: 'not an entry object'
		})
	);
	assert.equal(catalog.appname.message, 'Nebula');
	assert.deepEqual(Object.keys(catalog).sort(), ['appname', 'greet']);
	assert.deepEqual(catalog.greet.placeholders, {
		user: { content: '$1' },
		loud: { content: '!' }
	});
	// A leading BOM is tolerated.
	const bom = parseMessagesJson('\uFEFF' + JSON.stringify({ a: { message: 'A' } }));
	assert.equal(bom.a.message, 'A');
});

test('formatMessage: $1..$9 substitutions, missing subs become empty', () => {
	assert.equal(formatMessage('Hello $1, meet $2', null, ['Ada', 'Bo']), 'Hello Ada, meet Bo');
	assert.equal(formatMessage('$9$8$1', null, ['x']), 'x');
	assert.equal(formatMessage('[$1][$2][$3]', null, ['only']), '[only][][]');
	assert.equal(formatMessage('[$1]', null, [42]), '[42]');
	assert.equal(formatMessage('[$1]', null, [null]), '[]');
	assert.equal(formatMessage('no tokens', null, ['unused']), 'no tokens');
	// $0 is not a numbered substitution and is left alone.
	assert.equal(formatMessage('[$0]', null, ['zero']), '[$0]');
});

test('formatMessage: $$ is a literal dollar', () => {
	assert.equal(formatMessage('cost $$5', null, []), 'cost $5');
	assert.equal(formatMessage('$$$$', null, []), '$$');
	assert.equal(formatMessage('$$1', null, ['one']), '$1');
});

test('formatMessage: named placeholders are case-insensitive and recursive', () => {
	const placeholders = {
		user: { content: '$1' },
		USER_NAME: { content: 'Ada $2' },
		shout: { content: '$User_NAME$!' }
	};
	assert.equal(formatMessage('Hi $USER$', placeholders, ['Bo']), 'Hi Bo');
	assert.equal(formatMessage('Hi $user$', placeholders, ['Bo']), 'Hi Bo');
	assert.equal(formatMessage('$shout$', placeholders, ['Bo', 'Lovelace']), 'Ada Lovelace!');
	// A named placeholder used repeatedly expands each time.
	assert.equal(
		formatMessage('$USER$ & $USER$', placeholders, ['Bo']),
		'Bo & Bo'
	);
});

test('formatMessage: unknown named placeholders are left untouched; non-string message is empty', () => {
	assert.equal(formatMessage('Hi $NOPE$', { user: { content: 'Bo' } }), 'Hi $NOPE$');
	assert.equal(formatMessage('$@@ui_locale$', {}, []), '$@@ui_locale$');
	assert.equal(formatMessage(42), '');
	assert.equal(formatMessage(null), '');
});

function catalogReader(map) {
	return async (path) => (map.has(path) ? map.get(path) : null);
}

test('loadExtensionCatalogs: en_GB -> en -> default chain merges per key', async () => {
	const files = new Map([
		[
			'_locales/default/messages.json',
			JSON.stringify({
				hello: { message: 'Default hello' },
				shared: { message: 'Default shared' },
				default_only: { message: 'Only in default' }
			})
		],
		[
			'_locales/en/messages.json',
			JSON.stringify({
				hello: { message: 'Hello' },
				shared: { message: 'EN shared' },
				only_en: { message: 'Only in en' }
			})
		],
		[
			'_locales/en_GB/messages.json',
			JSON.stringify({
				hello: { message: 'Hello GB' },
				gb_only: { message: 'Only in en_GB' }
			})
		]
	]);
	const { messages, uiLanguage, localize } = await loadExtensionCatalogs(
		catalogReader(files),
		'default',
		'en_GB'
	);
	assert.equal(uiLanguage, 'en_GB');
	assert.equal(messages.hello.message, 'Hello GB');
	assert.equal(messages.shared.message, 'EN shared');
	assert.equal(messages.only_en.message, 'Only in en');
	assert.equal(messages.default_only.message, 'Only in default');
	assert.equal(messages.gb_only.message, 'Only in en_GB');
	assert.equal(localize('__MSG_hello__'), 'Hello GB');
	assert.equal(
		localize('__MSG_shared__ / __MSG_default_only__ / __MSG_gb_only__'),
		'EN shared / Only in default / Only in en_GB'
	);
	// Unresolved tokens are left untouched by this localize().
	assert.equal(localize('Hi __MSG_missing__!'), 'Hi __MSG_missing__!');
});

test('loadExtensionCatalogs: folder variants find an en-US folder for en_US', async () => {
	const tried = [];
	const files = new Map([
		[
			'_locales/en-US/messages.json',
			JSON.stringify({ hello: { message: 'Howdy' } })
		]
	]);
	const readText = async (path) => {
		tried.push(path);
		return files.has(path) ? files.get(path) : null;
	};
	const { messages, uiLanguage } = await loadExtensionCatalogs(readText, undefined, 'en_US');
	assert.equal(uiLanguage, 'en_US');
	assert.equal(messages.hello.message, 'Howdy');
	assert.ok(tried.includes('_locales/en-US/messages.json'), tried.join(', '));
});

test('loadExtensionCatalogs: hyphenated UI locale normalizes uiLanguage with underscores', async () => {
	const files = new Map([
		[
			'_locales/en-US/messages.json',
			JSON.stringify({ hello: { message: 'Howdy' } })
		]
	]);
	const { messages, uiLanguage } = await loadExtensionCatalogs(
		catalogReader(files),
		undefined,
		'en-US'
	);
	assert.equal(uiLanguage, 'en_US');
	assert.equal(messages.hello.message, 'Howdy');
});

test('localizeManifestField: __MSG__ embedded in text resolves case-insensitively', () => {
	const catalog = { appname: { message: 'Nebula' }, tagline: { message: 'Fast browsing' } };
	assert.equal(
		localizeManifestField('Welcome to __MSG_appName__!', catalog),
		'Welcome to Nebula!'
	);
	assert.equal(
		localizeManifestField('__MSG_TAGLINE__ — __MSG_appname__', catalog),
		'Fast browsing — Nebula'
	);
	// Plain-string catalog values are accepted too.
	assert.equal(localizeManifestField('__MSG_appName__', { AppName: 'Plain' }), 'Plain');
	// Text without tokens is unchanged.
	assert.equal(localizeManifestField('Plain name', catalog), 'Plain name');
});

test('localizeManifestField: a missing key falls back to the raw key text', () => {
	assert.equal(localizeManifestField('Hi __MSG_missingKey__!', {}), 'Hi missingKey!');
	assert.equal(localizeManifestField('__MSG_nope__', { other: { message: 'x' } }), 'nope');
});

test('localizeManifestField: @@ui_locale resolves from the uiLanguage argument', () => {
	assert.equal(
		localizeManifestField('Locale: __MSG_@@ui_locale__', {}, 'en_GB'),
		'Locale: en_GB'
	);
	// $@@ui_locale$ inside a resolved message resolves as well.
	const catalog = { where: { message: 'Browsing in $@@ui_locale$' } };
	assert.equal(localizeManifestField('__MSG_where__', catalog, 'fr_FR'), 'Browsing in fr_FR');
	// Without a uiLanguage it is left as the missing-key fallback text.
	assert.equal(localizeManifestField('__MSG_@@ui_locale__', {}), '@@ui_locale');
});
