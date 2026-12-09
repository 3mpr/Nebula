import assert from 'node:assert/strict';
import test from 'node:test';
import {
	AIChatError,
	createAIChatClient,
	fetchAIModels,
	requestAIChat,
	requestAIChatTurn
} from './aiChat.ts';

const connection = {
	baseUrl: 'https://provider.example/v1',
	apiKey: 'test-only-key',
	model: 'test-model'
};
const messages = [{ role: 'user', content: 'Hello' }];
const privateText = 'PRIVATE_TEST_SENTINEL_DO_NOT_ECHO';
const flush = () => new Promise(resolve => setImmediate(resolve));

function deferred() {
	let resolve;
	let reject;
	const promise = new Promise((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

function json(value, init = {}) {
	return new Response(JSON.stringify(value), {
		...init,
		headers: { 'content-type': 'application/json', ...init.headers }
	});
}

function modelResponse() {
	return json({ data: [{ id: 'test-model' }] });
}

function chatResponse(content = 'Hello back') {
	return json({ choices: [{ message: { role: 'assistant', content } }] });
}

function chatTurnResponse(content, toolCalls) {
	return json({
		choices: [{ message: { role: 'assistant', content, tool_calls: toolCalls } }]
	});
}

const sampleTools = [
	{
		type: 'function',
		function: {
			name: 'lookup',
			description: 'Look up the weather',
			parameters: {
				type: 'object',
				properties: { q: { type: 'string' } },
				required: ['q']
			}
		}
	}
];

function fakeWindow(client, ready = true) {
	return Object.assign(new EventTarget(), {
		client,
		controller: ready ? {} : undefined,
		setTimeout,
		clearTimeout
	});
}

function fixture(fetch = async () => modelResponse(), options = {}) {
	const calls = [];
	let closed = 0;
	const client = {
		transport: { close: () => closed++ },
		fetch(url, init) {
			assert.equal(this, client, 'preserve the BareCompatibleClient receiver');
			calls.push({ url, init });
			return fetch(url, init);
		}
	};
	const win = fakeWindow(client);
	const api = createAIChatClient({
		getWindow: () => win,
		readyTimeoutMs: 200,
		requestTimeoutMs: 1000,
		...options
	});
	return { api, win, calls, closed: () => closed };
}

function safeError(pattern, name = 'AIChatError') {
	return error => {
		assert.equal(error.name, name);
		assert.match(error.message, pattern);
		assert.doesNotMatch(error.message, new RegExp(privateText));
		assert.doesNotMatch(error.message, /test-only-key|<script|attacker\.example/);
		return true;
	};
}

function cancellableResponse(body = undefined, init = {}) {
	let cancels = 0;
	let reads = 0;
	const stream = new ReadableStream({
		start(controller) {
			if (body !== undefined) controller.enqueue(new TextEncoder().encode(body));
		},
		pull() {
			reads++;
		},
		cancel() {
			cancels++;
		}
	});
	return {
		response: new Response(stream, init),
		cancels: () => cancels,
		reads: () => reads
	};
}

test('default exports use the existing Wisp client, never native fetch', async () => {
	const oldWindow = globalThis.window;
	const oldFetch = globalThis.fetch;
	const { win, calls } = fixture(async (_url, init) =>
		init.method === 'POST' ? chatResponse() : modelResponse()
	);
	globalThis.window = win;
	globalThis.fetch = () => assert.fail('native fetch must never be called');
	try {
		assert.deepEqual(await fetchAIModels(connection), ['test-model']);
		assert.equal(await requestAIChat(connection, messages), 'Hello back');
		assert.equal(calls.length, 2);
		for (const { init } of calls) {
			assert.ok(Array.isArray(init.headers));
			assert.ok(init.headers.every(tuple => Array.isArray(tuple) && tuple.length === 2));
			assert.deepEqual(init.headers[0], ['Authorization', 'Bearer test-only-key']);
			assert.equal(init.redirect, 'error');
			assert.equal('signal' in init, false);
			assert.equal('maxRedirects' in init, false);
		}
	} finally {
		if (oldWindow === undefined) delete globalThis.window;
		else globalThis.window = oldWindow;
		globalThis.fetch = oldFetch;
	}
});

test('API paths preserve the supplied prefix and normalize only trailing slashes', async () => {
	for (const [baseUrl, prefix] of [
		['https://provider.example', ''],
		['https://provider.example/', ''],
		['https://provider.example/v1/', '/v1'],
		['https://provider.example/custom/prefix///', '/custom/prefix'],
		['https://provider.example:8443/custom/%41', ':8443/custom/%41']
	]) {
		const { api, calls } = fixture(async (_url, init) =>
			init.method === 'POST' ? chatResponse() : modelResponse()
		);
		await api.fetchAIModels({ ...connection, baseUrl });
		await api.requestAIChat({ ...connection, baseUrl }, messages);
		assert.equal(calls[0].url, `https://provider.example${prefix}/models`);
		assert.equal(calls[1].url, `https://provider.example${prefix}/chat/completions`);
	}
});

test('unsafe and parser-normalized base URLs fail before readiness or network access', async () => {
	let readiness = 0;
	const { api, calls } = fixture(undefined, {
		waitForController: () => {
			readiness++;
			return Promise.resolve({});
		}
	});
	for (const baseUrl of [
		undefined, null, 12, '', '/v1', '//provider.example/v1',
		'http://provider.example/v1', 'ftp://provider.example/v1',
		'https:provider.example/v1', 'https:/provider.example/v1',
		'https:///provider.example/v1',
		`https://user:${privateText}@provider.example/v1`,
		'https://@provider.example/v1',
		`https://provider.example/v1?api_key=${privateText}`,
		'https://provider.example/v1?', 'https://provider.example/v1#',
		`https://provider.example/v1#${privateText}`,
		' https://provider.example/v1', 'https://provider.example/v1 ',
		'https://provider.example/\nv1', 'https://provider.example/\rv1',
		'https://provider.example/\tv1', 'https://provider.example/\0v1',
		'https://provider.example/\x7fv1', 'https://provider.example\\v1',
		'https://provider.example/v1/../other',
		'https://provider.example/v1/./other',
		'https://provider.example/v1/%2e%2e/other',
		'https://provider.example/v1/%0a', 'https://provider.example/v1/%zz',
		'https://%70rovider.example/v1', 'https://127.1/v1',
		'https://PROVIDER.example/v1', 'https://provider.example:443/v1',
		`https://provider.example/${'x'.repeat(4096)}`
	]) {
		await assert.rejects(
			api.fetchAIModels({ ...connection, baseUrl }),
			safeError(/absolute HTTPS API base URL/)
		);
	}
	assert.equal(readiness, 0);
	assert.equal(calls.length, 0);
});

test('keys are trimmed, validated before requests, and sent only in Authorization', async () => {
	const { api, calls } = fixture(async () => chatResponse());
	for (const apiKey of [
		undefined, null, 1, '', '   ', 'test key', 'test\nkey', '\rtest',
		'test\tkey', 'test\0key', 'test\x7fkey', 'test\x85key', '非ASCII',
		'x'.repeat(8193)
	]) {
		await assert.rejects(
			api.requestAIChat({ ...connection, apiKey }, messages),
			safeError(/API key/)
		);
	}
	assert.equal(calls.length, 0);
	await api.requestAIChat({ ...connection, apiKey: '  test-only-key  ' }, messages);
	const { url, init } = calls[0];
	assert.equal(init.headers[0][1], 'Bearer test-only-key');
	assert.equal(url.includes(connection.apiKey), false);
	assert.equal(init.body.includes(connection.apiKey), false);
});

test('chat sends only a trimmed model, role/content messages, and stream:false', async () => {
	const { api, calls } = fixture(async () => chatResponse('  **Hello**\n'));
	const result = await api.requestAIChat(
		{ ...connection, model: '  test-model  ', extra: privateText },
		[
			{ role: 'user', content: '  Hello  ', name: privateText, apiKey: privateText },
			{
				role: 'assistant',
				content: 'Previous answer',
				extra: privateText,
				tool_calls: [
					{
						id: 'call_previous',
						type: 'function',
						extra: privateText,
						function: { name: 'lookup', arguments: '{"q":"x"}', extra: privateText }
					}
				]
			}
		]
	);
	assert.equal(result, '  **Hello**\n');
	assert.equal(calls.length, 1);
	assert.equal(calls[0].init.method, 'POST');
	assert.deepEqual(calls[0].init.headers, [
		['Authorization', 'Bearer test-only-key'],
		['Accept', 'application/json'],
		['Content-Type', 'application/json']
	]);
	assert.deepEqual(JSON.parse(calls[0].init.body), {
		model: 'test-model',
		messages: [
			{ role: 'user', content: '  Hello  ' },
			{
				role: 'assistant',
				content: 'Previous answer',
				tool_calls: [
					{
						id: 'call_previous',
						type: 'function',
						function: { name: 'lookup', arguments: '{"q":"x"}' }
					}
				]
			}
		],
		stream: false
	});
	assert.equal(calls[0].init.body.includes(privateText), false);
});

test('chat sends validated image parts and rejects malformed image data', async () => {
	const { api, calls } = fixture(async () => chatResponse('Seen.'));
	const result = await api.requestAIChat(connection, [
		{
			role: 'user',
			content: [
				{ type: 'text', text: 'What is this?' },
				{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }
			]
		}
	]);
	assert.equal(result, 'Seen.');
	assert.deepEqual(JSON.parse(calls[0].init.body).messages, [
		{
			role: 'user',
			content: [
				{ type: 'text', text: 'What is this?' },
				{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }
			]
		}
	]);
	for (const bad of [
		[{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://evil.example/x.png' } }] }],
		[{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' } }] }],
		[{ role: 'user', content: [{ type: 'bogus', text: 'x' }] }]
	]) {
		await assert.rejects(api.requestAIChat(connection, bad), safeError(/user or assistant messages/));
	}
	assert.equal(calls.length, 1);
});

test('invalid models and message shapes/limits never reach the proxy', async () => {
	const { api, calls } = fixture();
	for (const model of [undefined, null, 1, '', ' ', '\ntest', 'x'.repeat(257)]) {
		await assert.rejects(
			api.requestAIChat({ ...connection, model }, messages),
			safeError(/model name/)
		);
	}
	for (const invalid of [
		undefined, null, {}, [], [null], [{}], new Array(1),
		[{ role: 'system', content: '' }],
		[{ role: 'tool', content: 'tool' }],
		[{ role: 'user', content: 1 }],
		[{ role: 'assistant', content: '' }],
		[{ role: 'user', content: ' \n ' }],
		[{ role: 'user', content: 'x'.repeat(100_001) }],
		Array.from({ length: 101 }, () => messages[0]),
		Array.from({ length: 6 }, () => ({ role: 'user', content: 'x'.repeat(100_000) }))
	]) {
		await assert.rejects(
			api.requestAIChat(connection, invalid),
			safeError(/user or assistant messages/)
		);
	}
	await assert.rejects(api.fetchAIModels(null), safeError(/HTTPS/));
	assert.equal(calls.length, 0);
});

test('waits for proxy-context-host-ready before checking window.client', async () => {
	const { api, win, calls } = fixture();
	const client = win.client;
	win.controller = undefined;
	win.client = undefined;
	const pending = api.fetchAIModels(connection);
	await flush();
	assert.equal(calls.length, 0);
	win.client = client;
	win.controller = {};
	win.dispatchEvent(new Event('proxy-context-host-ready'));
	assert.deepEqual(await pending, ['test-model']);
	assert.equal(calls.length, 1);
});

test('missing window or missing Wisp client fails without any fallback', async () => {
	for (const win of [undefined, fakeWindow(undefined), fakeWindow({ fetch: false })]) {
		const api = createAIChatClient({ getWindow: () => win });
		await assert.rejects(api.fetchAIModels(connection), safeError(/Wisp proxy client is unavailable/));
	}
});

test('readiness has a deadline even if the readiness dependency never settles', async () => {
	const { api, calls } = fixture(undefined, {
		readyTimeoutMs: 15,
		waitForController: () => new Promise(() => {})
	});
	await assert.rejects(api.fetchAIModels(connection), safeError(/Wisp proxy timed out/));
	assert.equal(calls.length, 0);
});

test('the actual readiness helper times out and does not start a late request', async () => {
	const { api, win, calls } = fixture(undefined, { readyTimeoutMs: 15 });
	win.controller = undefined;
	await assert.rejects(api.fetchAIModels(connection), safeError(/Wisp proxy.*(?:timed out|did not become ready)/));
	win.controller = {};
	win.dispatchEvent(new Event('proxy-context-host-ready'));
	await flush();
	assert.equal(calls.length, 0);
});

test('readiness failures cannot echo dependency error text', async () => {
	const { api } = fixture(undefined, {
		waitForController: async () => { throw new Error(privateText); }
	});
	await assert.rejects(api.fetchAIModels(connection), safeError(/Wisp proxy did not become ready/));
});

test('HTTP failures have actionable status-only errors, no body reads, and no retries', async () => {
	for (const [status, pattern] of [
		[400, /HTTP 400.*API base URL/],
		[401, /HTTP 401.*API key/],
		[403, /HTTP 403.*API key and model permissions/],
		[404, /HTTP 404.*API base URL/],
		[418, /HTTP 418/],
		[429, /HTTP 429.*quota/],
		[500, /HTTP 500.*Try again later/],
		[503, /HTTP 503.*Try again later/]
	]) {
		const tracked = cancellableResponse(`<script>${privateText}</script>`, {
			status, statusText: privateText
		});
		const { api, calls, closed } = fixture(async () => tracked.response);
		await assert.rejects(api.fetchAIModels(connection), safeError(pattern));
		assert.equal(calls.length, 1);
		assert.equal(tracked.response.bodyUsed, true, 'cancel rejected response bodies');
		assert.equal(tracked.cancels(), 1);
		assert.equal(closed(), 0);
	}
});

test('all redirect statuses are refused without following a Location or retrying', async () => {
	for (const status of [301, 302, 303, 307, 308]) {
		const tracked = cancellableResponse(privateText, {
			status,
			headers: { location: `https://attacker.example/${privateText}` }
		});
		const { api, calls } = fixture(async () => tracked.response);
		await assert.rejects(api.fetchAIModels(connection), safeError(/returned a redirect/));
		assert.equal(calls.length, 1);
		assert.equal(calls[0].init.redirect, 'error');
		assert.equal(tracked.cancels(), 1);
	}
	const response = modelResponse();
	Object.defineProperty(response, 'redirected', { value: true });
	const { api } = fixture(async () => response);
	await assert.rejects(api.fetchAIModels(connection), safeError(/returned a redirect/));
});

test('network failures and transport redirect rejections are sanitized and never retried', async () => {
	for (const error of [
		new Error(`${privateText} test-only-key`), new AIChatError(privateText),
		privateText, { message: privateText }
	]) {
		const { api, calls } = fixture(async () => { throw error; });
		await assert.rejects(api.fetchAIModels(connection), safeError(/could not be completed through Wisp/));
		assert.equal(calls.length, 1);
	}
});

test('model IDs are unique bounded strings, including prototype-like names', async () => {
	const { api, calls } = fixture(async () => json({ data: [
		{ id: 'first' }, { id: ' first ' }, { id: '__proto__' },
		{ id: 'constructor' }, { id: 'toString' }, { id: 'org/model:latest', unused: privateText }
	] }));
	assert.deepEqual(await api.fetchAIModels(connection), [
		'first', '__proto__', 'constructor', 'toString', 'org/model:latest'
	]);
	assert.equal(calls[0].init.method, 'GET');
	assert.equal('body' in calls[0].init, false);
});

test('empty or malformed model lists are rejected rather than treated as success', async () => {
	for (const value of [
		null, [], {}, { data: null }, { data: {} }, { data: [] },
		{ data: [null] }, { data: [{}] }, { data: [{ id: 1 }] },
		{ data: [{ id: '' }] }, { data: [{ id: '  ' }] },
		{ data: [{ id: '\nmodel' }] }, { data: [{ id: 'x'.repeat(257) }] },
		{ data: [{ id: 'valid' }, { id: null }] },
		{ data: Array.from({ length: 2001 }, () => ({ id: 'model' })) }
	]) {
		const { api } = fixture(async () => json(value));
		await assert.rejects(api.fetchAIModels(connection), safeError(/(?:invalid model list|returned no models)/));
	}
});

test('chat parses common string and text-part assistant content without interpreting markup', async () => {
	for (const [content, expected] of [
		['Answer', 'Answer'],
		['<script>literal model text</script>', '<script>literal model text</script>'],
		[[{ type: 'text', text: 'Hello' }, { type: 'output_text', text: ' world' }], 'Hello world']
	]) {
		const { api } = fixture(async () => chatResponse(content));
		assert.equal(await api.requestAIChat(connection, messages), expected);
	}
});

test('chat rejects absent, empty, or malformed choices/message/content', async () => {
	for (const value of [
		null, [], {}, { choices: null }, { choices: [] }, { choices: [null] },
		{ choices: [{}] }, { choices: [{ message: null }] },
		...[
			undefined, null, 1, {}, '', ' \n ', [],
			[null], [{ type: 'image_url', text: 'not text' }],
			[{ type: 'text', text: 1 }], [{ type: 'text', text: { value: 'nested' } }],
			[{ type: 'text', text: '' }],
			Array.from({ length: 1001 }, () => ({ type: 'text', text: 'x' }))
		].map(content => ({ choices: [{ message: { content } }] }))
	]) {
		const { api } = fixture(async () => json(value));
		await assert.rejects(api.requestAIChat(connection, messages), safeError(/no usable assistant text/));
	}
});

test('non-JSON, HTML, empty, and invalid UTF-8 responses fail with safe errors', async () => {
	for (const makeResponse of [
		() => new Response(`not json ${privateText}`),
		() => new Response(`<html>${privateText}</html>`),
		() => new Response(null),
		() => new Response(''),
		() => new Response('{"data":['),
		() => json({ data: [{ id: 'model' }] }, { headers: { 'content-type': 'text/html' } }),
		() => new Response(new Uint8Array([0xff, 0xfe]))
	]) {
		const { api } = fixture(async () => makeResponse());
		await assert.rejects(api.fetchAIModels(connection), safeError(/invalid JSON response/));
	}
});

test('JSON is decoded across arbitrary UTF-8 stream boundaries without response.json/text', async () => {
	const bytes = new TextEncoder().encode(JSON.stringify({ data: [{ id: '模型' }] }));
	const response = new Response(new ReadableStream({
		start(controller) {
			for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
			controller.close();
		}
	}));
	response.json = () => assert.fail('unbounded json()');
	response.text = () => assert.fail('unbounded text()');
	const { api } = fixture(async () => response);
	assert.deepEqual(await api.fetchAIModels(connection), ['模型']);
});

test('response bodies are bounded by actual streamed bytes and oversized streams are canceled', async () => {
	let cancels = 0;
	const response = new Response(new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array(1024 * 1024));
			controller.enqueue(new Uint8Array(1024 * 1024));
			controller.enqueue(new Uint8Array(1));
		},
		cancel() { cancels++; }
	}), { headers: { 'content-length': '1' } });
	const { api } = fixture(async () => response);
	await assert.rejects(api.fetchAIModels(connection), safeError(/exceeded the 2 MB limit/));
	assert.equal(cancels, 1);
});

test('an oversized Content-Length is rejected without buffering the body', async () => {
	const tracked = cancellableResponse(undefined, { headers: { 'content-length': '2097153' } });
	const { api } = fixture(async () => tracked.response);
	await assert.rejects(api.fetchAIModels(connection), safeError(/exceeded the 2 MB limit/));
	assert.equal(tracked.cancels(), 1);
});

test('pre-aborted signals reject safely before validation, readiness, or requests', async () => {
	const abort = new AbortController();
	abort.abort(new Error(privateText));
	let readiness = 0;
	const { api, calls } = fixture(undefined, {
		waitForController: async () => { readiness++; }
	});
	await assert.rejects(api.fetchAIModels(null, abort.signal), safeError(/stopped/, 'AbortError'));
	await assert.rejects(api.requestAIChat(null, null, abort.signal), safeError(/stopped/, 'AbortError'));
	assert.equal(readiness, 0);
	assert.equal(calls.length, 0);
});

test('aborting pending readiness rejects promptly and late readiness cannot start a request', async () => {
	const ready = deferred();
	const abort = new AbortController();
	const { api, calls } = fixture(undefined, { waitForController: () => ready.promise });
	const pending = api.fetchAIModels(connection, abort.signal);
	await flush();
	abort.abort(privateText);
	await assert.rejects(pending, safeError(/stopped/, 'AbortError'));
	ready.resolve({});
	await flush();
	assert.equal(calls.length, 0);
});

test('aborting pending fetch rejects stale work and cancels a late response without closing Wisp', async () => {
	const fetch = deferred();
	const abort = new AbortController();
	const { api, calls, closed } = fixture(() => fetch.promise);
	const pending = api.requestAIChat(connection, messages, abort.signal);
	await flush();
	abort.abort(new Error(privateText));
	await assert.rejects(pending, safeError(/provider may still finish/, 'AbortError'));
	const late = cancellableResponse('late result');
	fetch.resolve(late.response);
	await flush();
	assert.equal(late.cancels(), 1);
	assert.equal(calls.length, 1);
	assert.equal(closed(), 0);
});

test('abort during a pending body read cancels the reader and ignores partial content', async () => {
	const tracked = cancellableResponse('{"choices":');
	const abort = new AbortController();
	const { api, closed } = fixture(async () => tracked.response);
	const pending = api.requestAIChat(connection, messages, abort.signal);
	await flush();
	assert.ok(tracked.response.body.locked);
	abort.abort(privateText);
	await assert.rejects(pending, safeError(/stopped/, 'AbortError'));
	assert.equal(tracked.cancels(), 1);
	assert.equal(closed(), 0);
});

test('a response resolved in the same turn as abort is canceled rather than returned', async () => {
	const abort = new AbortController();
	const tracked = cancellableResponse('{"data":[{"id":"stale"}]}');
	const { api } = fixture(async () => {
		abort.abort(privateText);
		return tracked.response;
	});
	await assert.rejects(api.fetchAIModels(connection, abort.signal), safeError(/stopped/, 'AbortError'));
	await flush();
	assert.equal(tracked.cancels(), 1);
});

test('fetch deadline rejects and cancels responses that arrive after timeout', async () => {
	const fetch = deferred();
	const { api, calls, closed } = fixture(() => fetch.promise, { requestTimeoutMs: 15 });
	await assert.rejects(api.fetchAIModels(connection), safeError(/AI request timed out/));
	const tracked = cancellableResponse('late body');
	fetch.resolve(tracked.response);
	await flush();
	assert.equal(tracked.cancels(), 1);
	assert.equal(calls.length, 1);
	assert.equal(closed(), 0);
});

test('the request deadline covers the entire response body, not just response headers', async () => {
	const tracked = cancellableResponse('{"data":');
	const { api, closed } = fixture(async () => tracked.response, { requestTimeoutMs: 15 });
	await assert.rejects(api.fetchAIModels(connection), safeError(/AI request timed out/));
	assert.equal(tracked.cancels(), 1);
	assert.equal(closed(), 0);
});

test('stream errors and failures of best-effort cancellation never leak raw errors', async () => {
	for (const error of [new Error(privateText), new AIChatError(privateText)]) {
		const response = new Response(new ReadableStream({
			pull(controller) { controller.error(error); },
			cancel() { throw new Error(privateText); }
		}));
		const { api } = fixture(async () => response);
		await assert.rejects(api.fetchAIModels(connection), safeError(/could not be completed through Wisp/));
	}
	const badCancel = new Response(new ReadableStream({
		cancel() { return Promise.reject(new Error(privateText)); }
	}), { status: 401 });
	const second = fixture(async () => badCancel);
	await assert.rejects(second.api.fetchAIModels(connection), safeError(/HTTP 401/));
	await flush();
});

test('abort listeners are removed after success, HTTP failure, and cancellation', async () => {
	for (const outcome of ['success', 'failure', 'abort']) {
		const abort = new AbortController();
		const added = new Set();
		const add = abort.signal.addEventListener.bind(abort.signal);
		const remove = abort.signal.removeEventListener.bind(abort.signal);
		abort.signal.addEventListener = (type, listener, options) => {
			if (type === 'abort') added.add(listener);
			add(type, listener, options);
		};
		abort.signal.removeEventListener = (type, listener, options) => {
			if (type === 'abort') added.delete(listener);
			remove(type, listener, options);
		};
		const { api } = fixture(async () => {
			if (outcome === 'abort') return new Promise(() => {});
			return outcome === 'failure' ? json({}, { status: 401 }) : modelResponse();
		});
		const pending = api.fetchAIModels(connection, abort.signal);
		if (outcome === 'abort') {
			await flush();
			abort.abort();
		}
		if (outcome === 'success') await pending;
		else await assert.rejects(pending);
		assert.equal(added.size, 0);
	}
});

test('invalid injected deadlines fail safely instead of creating indefinite waits', () => {
	for (const value of [0, -1, NaN, Infinity, 2_147_483_648]) {
		assert.throws(() => createAIChatClient({ readyTimeoutMs: value }), AIChatError);
		assert.throws(() => createAIChatClient({ requestTimeoutMs: value }), AIChatError);
	}
});

test('turn payload includes tools and tool_choice only when tools are provided', async () => {
	const toolCall = {
		id: 'call_1',
		type: 'function',
		function: { name: 'lookup', arguments: '{"q":"weather"}' }
	};
	const { api, calls } = fixture(async () => chatTurnResponse(null, [toolCall]));
	const turn = await api.requestAIChatTurn(connection, messages, sampleTools);
	assert.deepEqual(turn, {
		content: null,
		toolCalls: [{ id: 'call_1', name: 'lookup', args: { q: 'weather' } }]
	});
	const withTools = JSON.parse(calls[0].init.body);
	assert.deepEqual(withTools.tools, sampleTools);
	assert.equal(withTools.tool_choice, 'auto');
	assert.equal(withTools.model, 'test-model');
	assert.deepEqual(withTools.messages, messages);
	assert.equal(withTools.stream, false);

	// The legacy string API maps a tool-call-only turn to ''.
	assert.equal(await api.requestAIChat(connection, messages), '');

	const plain = fixture(async () => chatResponse('Plain answer'));
	assert.deepEqual(await plain.api.requestAIChatTurn(connection, messages), {
		content: 'Plain answer',
		toolCalls: []
	});
	const withoutTools = JSON.parse(plain.calls[0].init.body);
	assert.equal('tools' in withoutTools, false);
	assert.equal('tool_choice' in withoutTools, false);

	const emptyTools = fixture(async () => chatResponse('Plain answer'));
	await emptyTools.api.requestAIChatTurn(connection, messages, []);
	const emptyBody = JSON.parse(emptyTools.calls[0].init.body);
	assert.equal('tools' in emptyBody, false);
	assert.equal('tool_choice' in emptyBody, false);

	const nullTools = fixture(async () => chatResponse('Plain answer'));
	await nullTools.api.requestAIChatTurn(connection, messages, null);
	const nullBody = JSON.parse(nullTools.calls[0].init.body);
	assert.equal('tools' in nullBody, false);
	assert.equal('tool_choice' in nullBody, false);
});

test('default requestAIChatTurn export parses tool calls through the Wisp client', async () => {
	const oldWindow = globalThis.window;
	const { win, calls } = fixture(async () =>
		chatTurnResponse('Checking…', [
			{
				id: 'call_9',
				type: 'function',
				function: { name: 'lookup', arguments: '{"q":"news"}' }
			}
		])
	);
	globalThis.window = win;
	try {
		assert.equal(typeof requestAIChatTurn, 'function');
		const turn = await requestAIChatTurn(connection, messages, sampleTools);
		assert.deepEqual(turn, {
			content: 'Checking…',
			toolCalls: [{ id: 'call_9', name: 'lookup', args: { q: 'news' } }]
		});
		assert.deepEqual(JSON.parse(calls[0].init.body).tools, sampleTools);
	} finally {
		if (oldWindow === undefined) delete globalThis.window;
		else globalThis.window = oldWindow;
	}
});

test('turn parsing keeps valid calls, skips malformed entries, and falls back args to {}', async () => {
	const response = chatTurnResponse('Working on it', [
		null,
		'not-a-call',
		{},
		{ id: 'no-fn', type: 'function' },
		{ id: 'no-name', type: 'function', function: { arguments: '{}' } },
		{ id: 'numeric-name', type: 'function', function: { name: 42, arguments: '{}' } },
		{ id: 'empty-name', type: 'function', function: { name: '  ', arguments: '{}' } },
		{
			type: 'function',
			function: { name: 'lookup', arguments: '{"q":"weather"}' }
		},
		{
			id: 'call_bad_json',
			type: 'function',
			function: { name: 'lookup', arguments: 'not json' }
		},
		{
			id: 'call_truncated',
			type: 'function',
			function: { name: 'lookup', arguments: '{"q":' }
		},
		{
			id: 'call_array_args',
			type: 'function',
			function: { name: 'lookup', arguments: '[1,2]' }
		},
		{
			id: 'call_empty_args',
			type: 'function',
			function: { name: 'lookup', arguments: '' }
		},
		{
			id: 'call_numeric_args',
			type: 'function',
			function: { name: 'lookup', arguments: 123 }
		},
		{
			id: 'call_object_args',
			type: 'function',
			function: { name: 'lookup', arguments: { q: 'already-parsed' } }
		}
	]);
	const { api } = fixture(async () => response);
	const turn = await api.requestAIChatTurn(connection, messages, sampleTools);
	assert.equal(turn.content, 'Working on it');
	assert.equal(turn.toolCalls.length, 7);
	// The entry without an id gets a generated fallback.
	assert.equal(typeof turn.toolCalls[0].id, 'string');
	assert.match(turn.toolCalls[0].id, /call_generated_/);
	assert.equal(turn.toolCalls[0].name, 'lookup');
	assert.deepEqual(turn.toolCalls[0].args, { q: 'weather' });
	assert.deepEqual(turn.toolCalls[1], {
		id: 'call_bad_json',
		name: 'lookup',
		args: {}
	});
	assert.deepEqual(turn.toolCalls[2], {
		id: 'call_truncated',
		name: 'lookup',
		args: {}
	});
	assert.deepEqual(turn.toolCalls[3], {
		id: 'call_array_args',
		name: 'lookup',
		args: {}
	});
	assert.deepEqual(turn.toolCalls[4], {
		id: 'call_empty_args',
		name: 'lookup',
		args: {}
	});
	assert.deepEqual(turn.toolCalls[5], {
		id: 'call_numeric_args',
		name: 'lookup',
		args: {}
	});
	assert.deepEqual(turn.toolCalls[6], {
		id: 'call_object_args',
		name: 'lookup',
		args: { q: 'already-parsed' }
	});
});

test('turn parsing returns null content for tool-call-only turns and rejects empty turns', async () => {
	const onlyCalls = fixture(async () =>
		chatTurnResponse('', [
			{
				id: 'call_1',
				type: 'function',
				function: { name: 'lookup', arguments: '{"q":"x"}' }
			}
		])
	);
	assert.deepEqual(await onlyCalls.api.requestAIChatTurn(connection, messages, sampleTools), {
		content: null,
		toolCalls: [{ id: 'call_1', name: 'lookup', args: { q: 'x' } }]
	});

	for (const value of [
		{ choices: [{ message: { role: 'assistant', content: null } }] },
		{ choices: [{ message: { role: 'assistant', content: '' } }] },
		{
			choices: [
				{
					message: {
						role: 'assistant',
						content: null,
						tool_calls: [{ id: 'x', type: 'function', function: { arguments: '{}' } }]
					}
				}
			]
		},
		null,
		{},
		{ choices: [] },
		{ choices: [{ message: null }] }
	]) {
		const { api } = fixture(async () => json(value));
		await assert.rejects(
			api.requestAIChatTurn(connection, messages, sampleTools),
			safeError(/no usable assistant text/)
		);
	}
});

test('assistant tool_calls and tool results validate and serialize stripped', async () => {
	const { api, calls } = fixture(async () => chatResponse('All done'));
	const result = await api.requestAIChatTurn(connection, [
		{ role: 'user', content: 'What is the weather?', extra: privateText },
		{
			role: 'assistant',
			content: null,
			extra: privateText,
			tool_calls: [
				{
					id: 'call_1',
					type: 'function',
					extra: privateText,
					function: { name: 'lookup', arguments: '{"q":"weather"}', extra: privateText }
				}
			]
		},
		{
			role: 'tool',
			tool_call_id: 'call_1',
			content: '{"temp":72}',
			extra: privateText,
			tool_calls: [privateText]
		},
		{
			role: 'assistant',
			content: '',
			tool_calls: [
				{
					id: 'call_2',
					type: 'function',
					function: { name: 'lookup', arguments: '{"q":"tomorrow"}' }
				}
			]
		},
		{ role: 'tool', tool_call_id: 'call_2', content: '' },
		{
			role: 'assistant',
			tool_calls: [
				{
					id: 'call_3',
					type: 'function',
					function: { name: 'lookup', arguments: '{"q":"weekend"}' }
				}
			]
		},
		{
			role: 'assistant',
			content: 'Let me check',
			tool_calls: [
				{
					id: 'call_4',
					type: 'function',
					function: { name: 'lookup', arguments: '{"q":"hourly"}' }
				}
			]
		}
	]);
	assert.deepEqual(result, { content: 'All done', toolCalls: [] });
	assert.equal(calls.length, 1);
	assert.deepEqual(JSON.parse(calls[0].init.body).messages, [
		{ role: 'user', content: 'What is the weather?' },
		{
			role: 'assistant',
			content: '',
			tool_calls: [
				{
					id: 'call_1',
					type: 'function',
					function: { name: 'lookup', arguments: '{"q":"weather"}' }
				}
			]
		},
		{ role: 'tool', content: '{"temp":72}', tool_call_id: 'call_1' },
		{
			role: 'assistant',
			content: '',
			tool_calls: [
				{
					id: 'call_2',
					type: 'function',
					function: { name: 'lookup', arguments: '{"q":"tomorrow"}' }
				}
			]
		},
		{ role: 'tool', content: '', tool_call_id: 'call_2' },
		{
			role: 'assistant',
			content: '',
			tool_calls: [
				{
					id: 'call_3',
					type: 'function',
					function: { name: 'lookup', arguments: '{"q":"weekend"}' }
				}
			]
		},
		{
			role: 'assistant',
			content: 'Let me check',
			tool_calls: [
				{
					id: 'call_4',
					type: 'function',
					function: { name: 'lookup', arguments: '{"q":"hourly"}' }
				}
			]
		}
	]);
	assert.equal(calls[0].init.body.includes(privateText), false);
});

test('invalid tool messages and assistant tool_calls are rejected before any request', async () => {
	const { api, calls } = fixture(async () => chatResponse('never sent'));
	const validCall = {
		id: 'call_1',
		type: 'function',
		function: { name: 'lookup', arguments: '{"q":"x"}' }
	};
	for (const invalid of [
		[{ role: 'tool', content: 'result' }],
		[{ role: 'tool', tool_call_id: 123, content: 'result' }],
		[{ role: 'tool', tool_call_id: '', content: 'result' }],
		[{ role: 'tool', tool_call_id: '   ', content: 'result' }],
		[{ role: 'tool', tool_call_id: null, content: 'result' }],
		[{ role: 'tool', tool_call_id: 'call_1' }],
		[{ role: 'tool', tool_call_id: 'call_1', content: null }],
		[{ role: 'tool', tool_call_id: 'call_1', content: 123 }],
		[{ role: 'tool', tool_call_id: 'call_1', content: [{ type: 'text', text: 'x' }] }],
		[{ role: 'tool', tool_call_id: 'call_1', content: 'x'.repeat(100_001) }],
		[{ role: 'assistant', content: 'hi', tool_calls: 'nope' }],
		[{ role: 'assistant', content: 'hi', tool_calls: [privateText] }],
		[{ role: 'assistant', content: 'hi', tool_calls: [null] }],
		[{ role: 'assistant', content: '', tool_calls: [] }],
		[{ role: 'assistant', content: null, tool_calls: [validCall] }, { role: 'user', content: '' }],
		[
			{
				role: 'assistant',
				content: 'hi',
				tool_calls: [
					{ type: 'function', function: { name: 'lookup', arguments: '{}' } }
				]
			}
		],
		[
			{
				role: 'assistant',
				content: 'hi',
				tool_calls: [
					{ id: '', type: 'function', function: { name: 'lookup', arguments: '{}' } }
				]
			}
		],
		[
			{
				role: 'assistant',
				content: 'hi',
				tool_calls: [{ id: 'call_1', type: 'function', function: { arguments: '{}' } }]
			}
		],
		[
			{
				role: 'assistant',
				content: 'hi',
				tool_calls: [
					{ id: 'call_1', type: 'function', function: { name: '', arguments: '{}' } }
				]
			}
		],
		[
			{
				role: 'assistant',
				content: 'hi',
				tool_calls: [
					{ id: 'call_1', type: 'function', function: { name: 42, arguments: '{}' } }
				]
			}
		],
		[
			{
				role: 'assistant',
				content: 'hi',
				tool_calls: [
					{
						id: 'call_1',
						type: 'function',
						function: { name: 'lookup', arguments: { q: 'x' } }
					}
				]
			}
		],
		[
			{
				role: 'assistant',
				content: 'hi',
				tool_calls: [
					{
						id: 'call_1',
						type: 'function',
						function: { name: 'lookup', arguments: 'x'.repeat(20_001) }
					}
				]
			}
		],
		[
			{
				role: 'assistant',
				content: 'hi',
				tool_calls: [
					{ id: 'call_1', type: 'function', function: { name: 'lookup' } }
				]
			}
		],
		[{ role: 'assistant', content: null }],
		[{ role: 'assistant' }]
	]) {
		await assert.rejects(
			api.requestAIChatTurn(connection, invalid, sampleTools),
			safeError(/user or assistant messages/)
		);
	}
	assert.equal(calls.length, 0);
});
