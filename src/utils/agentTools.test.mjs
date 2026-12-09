import assert from 'node:assert/strict';
import test from 'node:test';
import {
	AGENT_TOOLS,
	parseToolCallArgs,
	summarizeToolCall,
	truncateToolOutput
} from './agentTools.ts';

function toolByName(name) {
	return AGENT_TOOLS.find(tool => tool.function.name === name);
}

test('AGENT_TOOLS defines exactly the five function tools in order', () => {
	assert.equal(AGENT_TOOLS.length, 5);
	assert.deepEqual(
		AGENT_TOOLS.map(tool => tool.function.name),
		['read_tab', 'click', 'fill', 'scroll', 'navigate']
	);
	for (const tool of AGENT_TOOLS) {
		assert.equal(tool.type, 'function');
		assert.equal(typeof tool.function.description, 'string');
		assert.ok(tool.function.description.length > 0);
		assert.equal(tool.function.parameters.type, 'object');
		assert.equal(tool.function.parameters.additionalProperties, false);
	}
});

test('read_tab takes no parameters', () => {
	const { function: fn } = toolByName('read_tab');
	assert.deepEqual(fn.parameters.properties, {});
	assert.deepEqual(fn.parameters.required, []);
});

test('click requires an integer ref from read_tab output', () => {
	const { function: fn } = toolByName('click');
	assert.deepEqual(fn.parameters.required, ['ref']);
	assert.equal(fn.parameters.properties.ref.type, 'integer');
	assert.match(fn.parameters.properties.ref.description, /read_tab/);
	assert.match(fn.description, /read_tab/);
});

test('fill requires an integer ref from read_tab output and a string value', () => {
	const { function: fn } = toolByName('fill');
	assert.deepEqual(fn.parameters.required, ['ref', 'value']);
	assert.equal(fn.parameters.properties.ref.type, 'integer');
	assert.equal(fn.parameters.properties.value.type, 'string');
	assert.match(fn.parameters.properties.ref.description, /read_tab/);
	assert.match(fn.description, /read_tab/);
});

test('scroll has an optional numeric amount defaulting to the viewport', () => {
	const { function: fn } = toolByName('scroll');
	assert.equal(fn.parameters.properties.amount.type, 'number');
	assert.deepEqual(fn.parameters.required, []);
	assert.match(fn.parameters.properties.amount.description, /viewport/);
	assert.match(fn.description, /viewport/);
});

test('navigate requires an absolute http(s) url string', () => {
	const { function: fn } = toolByName('navigate');
	assert.deepEqual(fn.parameters.required, ['url']);
	assert.equal(fn.parameters.properties.url.type, 'string');
	assert.match(fn.parameters.properties.url.description, /https?/i);
	assert.match(fn.parameters.properties.url.pattern, /https/);
	assert.match(fn.description, /https?/i);
});

test('parseToolCallArgs accepts objects and JSON strings', () => {
	assert.deepEqual(parseToolCallArgs({ ref: 3 }), { ref: 3 });
	assert.deepEqual(parseToolCallArgs('{"ref":3,"value":"hi"}'), {
		ref: 3,
		value: 'hi'
	});
	assert.deepEqual(parseToolCallArgs('  {"url":"https://example.com"}  '), {
		url: 'https://example.com'
	});
	assert.deepEqual(parseToolCallArgs('{}'), {});
});

test('parseToolCallArgs returns {} for malformed or empty input and never throws', () => {
	for (const raw of [
		undefined,
		null,
		42,
		true,
		10n,
		Symbol('x'),
		[],
		['ref'],
		'',
		'   ',
		'{bad',
		'null',
		'[]',
		'42',
		'"text"',
		'true'
	]) {
		assert.deepEqual(parseToolCallArgs(raw), {});
	}
	const hostile = {};
	Object.defineProperty(hostile, 'boom', {
		enumerable: true,
		get() {
			throw new Error('hostile getter');
		}
	});
	assert.deepEqual(parseToolCallArgs(hostile), {});
});

test('summarizeToolCall shows the tool name and key args on one line', () => {
	assert.equal(summarizeToolCall({ id: '1', name: 'read_tab', args: {} }), 'read_tab');
	assert.equal(
		summarizeToolCall({ id: '2', name: 'click', args: { ref: 3 } }),
		'click(ref=3)'
	);
	assert.match(
		summarizeToolCall({
			id: '3',
			name: 'navigate',
			args: { url: 'https://example.com/path?a=1' }
		}),
		/^navigate\(url=https:\/\/example\.com\/path\?a=1\)$/
	);
	assert.equal(
		summarizeToolCall({ id: '4', name: 'scroll', args: { amount: 480 } }),
		'scroll(amount=480)'
	);
	assert.equal(
		summarizeToolCall({ id: '5', name: 'fill', args: { ref: 2, value: 'hello' } }),
		'fill(ref=2, value=hello)'
	);
});

test('summarizeToolCall truncates text previews to 60 chars and stays one line', () => {
	const long = 'a'.repeat(70);
	const summary = summarizeToolCall({
		id: '1',
		name: 'fill',
		args: { ref: 1, value: long }
	});
	assert.doesNotMatch(summary, new RegExp('a'.repeat(70)));
	assert.ok(summary.includes('a'.repeat(60)));
	assert.ok(summary.endsWith('…)'));
	const multiline = summarizeToolCall({
		id: '2',
		name: 'fill',
		args: { ref: 1, value: 'line1\nline2\r\nline3' }
	});
	assert.doesNotMatch(multiline, /\n/);
	assert.ok(multiline.includes('line1 line2 line3'));
});

test('summarizeToolCall redacts sensitive values by key, including nested ones', () => {
	const summary = summarizeToolCall({
		id: '1',
		name: 'fill',
		args: {
			ref: 1,
			value: 'visible',
			password: 'supersecretpassword',
			apiKey: 'sk-live-123456',
			api_key: 'key-with-underscore-secret',
			token: 'token-value-secret',
			client_secret: 'nested-top-secret',
			passphrase: 'passphrase-secret',
			options: { password: 'deeply-nested-secret', note: 'ok' }
		}
	});
	for (const secret of [
		'supersecretpassword',
		'sk-live-123456',
		'key-with-underscore-secret',
		'token-value-secret',
		'nested-top-secret',
		'passphrase-secret',
		'deeply-nested-secret'
	]) {
		assert.ok(!summary.includes(secret), `summary must not contain ${secret}`);
	}
	assert.ok(summary.includes('password=•••'));
	assert.ok(summary.includes('apiKey=•••'));
	assert.ok(summary.includes('api_key=•••'));
	assert.ok(summary.includes('token=•••'));
	assert.ok(summary.includes('client_secret=•••'));
	assert.ok(summary.includes('passphrase=•••'));
	assert.ok(summary.includes('visible'));
	assert.doesNotMatch(summary, /\n/);
});

test('truncateToolOutput JSON-stringifies values within the limit', () => {
	assert.equal(truncateToolOutput({ a: 1 }), '{"a":1}');
	assert.equal(truncateToolOutput('hello'), '"hello"');
	assert.equal(truncateToolOutput(42), '42');
	assert.equal(truncateToolOutput(null), 'null');
	assert.equal(truncateToolOutput(undefined), 'undefined');
	assert.equal(truncateToolOutput({ a: 1 }, 100), '{"a":1}');
});

test('truncateToolOutput hard-truncates with an ellipsis marker within max', () => {
	const text = 'abcdefghij';
	const result = truncateToolOutput(text, 5);
	assert.equal(result.length, 5);
	assert.ok(result.endsWith('…'));
	assert.ok(result.startsWith('"abc'));
	assert.ok(!result.includes('abcdefghij'));
});

test('truncateToolOutput defaults to 12000 chars', () => {
	const result = truncateToolOutput('x'.repeat(20000));
	assert.equal(result.length, 12000);
	assert.ok(result.endsWith('…'));
	assert.ok(result.startsWith('"xxx'));
});

test('truncateToolOutput falls back to String() for non-JSON values', () => {
	assert.equal(truncateToolOutput(10n), '10');
	const circular = { name: 'loop' };
	circular.self = circular;
	assert.equal(truncateToolOutput(circular), '[object Object]');
	const throwing = {
		toJSON() {
			throw new Error('nope');
		},
		toString() {
			return 'string-fallback';
		}
	};
	assert.equal(truncateToolOutput(throwing), 'string-fallback');
});

test('truncateToolOutput handles tiny limits', () => {
	assert.equal(truncateToolOutput('hello', 1), '…');
	assert.equal(truncateToolOutput('hello', 3), '"h…');
	assert.equal(truncateToolOutput('hello', 0), '');
});
