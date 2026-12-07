import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';

// Execute the page's actual client script with browser/storage fakes. Keeping
// this dependency-free lets validation and save guards run without Astro.
const page = readFileSync(new URL('./pr.astro', import.meta.url), 'utf8');
const script = stripTypeScriptTypes(
	page.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^\s*import .*;$/gm, '')
);

class Element {
	value = '';
	disabled = false;
	required = false;
	dataset = {};
	textContent = '';
	attributes = new Map();
	listeners = new Map();
	classes = new Set(['hidden']);
	focused = false;
	classList = {
		toggle: (name, enabled) => enabled ? this.classes.add(name) : this.classes.delete(name),
		contains: name => this.classes.has(name)
	};
	addEventListener(type, listener) {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type).add(listener);
	}
	removeEventListener(type, listener) {
		this.listeners.get(type)?.delete(listener);
	}
	dispatch(type) {
		return Promise.all([...this.listeners.get(type) ?? []].map(listener => listener()));
	}
	setAttribute(name, value) {
		this.attributes.set(name, value);
	}
	removeAttribute(name) {
		this.attributes.delete(name);
	}
	getAttribute(name) {
		return this.attributes.get(name) ?? null;
	}
	focus() {
		this.focused = true;
	}
}

function browser({ savedChoice = 'default', savedUrl = 'wss://saved.example/wisp/', isStatic = false, failWriteFor, constructorFails = false } = {}) {
	const values = new Map([['wispServer', savedChoice], ['customWispUrl', savedUrl]]);
	const writes = [];
	const toasts = [];
	const sockets = [];
	const timers = new Map();
	const events = {};
	let nextTimer = 1;
	let generated = 0;
	let now = 100;
	const store = {
		getVal: async key => values.get(key) ?? null,
		setVal: async (key, value) => {
			if (key === failWriteFor) throw new Error('storage unavailable');
			writes.push([key, value]);
			values.set(key, value);
		}
	};
	class Socket extends Element {
		closed = false;
		constructor(url) {
			super();
			if (constructorFails) throw new Error('browser blocked the connection');
			this.url = url;
			sockets.push(this);
		}
		close() {
			this.closed = true;
			void this.dispatch('close');
		}
	}
	const context = vm.createContext({
		URL,
		AbortController,
		performance: { now: () => now },
		window: {
			setTimeout: callback => {
				const id = nextTimer++;
				timers.set(id, callback);
				return id;
			},
			clearTimeout: id => timers.delete(id)
		},
		WebSocket: Socket,
		defaultStore: store,
		Settings: { proxy: { wisp: choice => store.setVal('wispServer', choice) } },
		SettingsVals: { proxy: { wispServer: 'wispServer' } },
		WispServers: { default: 'wss://nebula.example/wisp/' },
		genWispServer: () => `wss://generated-${++generated}.example/wisp/`,
		preferredWispServer: () => isStatic ? 'generated' : 'default',
		toast: name => toasts.push(name),
		Elements: {
			exists: result => {
				assert.ok(result.value);
				return result.value;
			},
			attachEvent: (element, type, listener) => element.addEventListener(type, listener)
		},
		EventHandler: class {
			constructor(options) {
				Object.assign(events, options.events);
			}
			bind() {}
		}
	});
	vm.runInContext(`${script}\nglobalThis.api = { parseCustomWispUrl, measureWispConnection, handleWispServers };`, context);
	const elements = {
		save: new Element(),
		select: new Element(),
		custom: new Element(),
		probe: new Element(),
		feedback: new Element()
	};
	return {
		...context.api, elements, values, writes, toasts, sockets, timers, events,
		setNow: value => { now = value; },
		fireTimeouts: () => { for (const callback of [...timers.values()]) callback(); },
		init: () => context.api.handleWispServers((async function* () { yield* Object.values(elements); })())
	};
}

const flush = () => new Promise(resolve => setImmediate(resolve));

test('custom URLs accept and normalize ws/wss, ports, paths and queries', () => {
	const { parseCustomWispUrl } = browser();
	assert.equal(parseCustomWispUrl('  WSS://EXAMPLE.org/wisp/?token=abc  '), 'wss://example.org/wisp/?token=abc');
	assert.equal(parseCustomWispUrl('ws://localhost:8080/wisp/'), 'ws://localhost:8080/wisp/');
	assert.equal(parseCustomWispUrl('ws://[::1]:8080/wisp/'), 'ws://[::1]:8080/wisp/');
	assert.equal(parseCustomWispUrl('wss://example.org'), 'wss://example.org/');
});

for (const invalid of ['', 'example.org', '//example.org/wisp/', '/wisp/', 'ws:example.org', 'https://example.org/wisp/', 'http://example.org', 'ftp://example.org', 'javascript:alert(1)', 'wss://', 'wss://bad host/wisp/', 'ws://example.org:65536/', 'wss://example.org:abc/', 'wss://user:secret@example.org/', 'wss://example.org/#fragment', 'wss://example.org/#']) {
	test(`rejects invalid custom Wisp URL ${JSON.stringify(invalid)}`, () => {
		assert.throws(() => browser().parseCustomWispUrl(invalid));
	});
}

for (const savedChoice of ['default', 'generated', 'custom']) {
	test(`restores ${savedChoice} selection and custom draft without saving`, async () => {
		const h = browser({ savedChoice, isStatic: true });
		await h.init();
		assert.equal(h.elements.select.value, savedChoice);
		assert.equal(h.elements.custom.value, 'wss://saved.example/wisp/');
		assert.equal(h.elements.custom.classList.contains('hidden'), savedChoice !== 'custom');
		assert.equal(h.elements.custom.disabled, savedChoice !== 'custom');
		assert.equal(h.elements.custom.required, savedChoice === 'custom');
		assert.deepEqual(h.writes, []);
	});
}

test('a first static visit displays the generated default without writing settings', async () => {
	const h = browser({ savedChoice: null, isStatic: true });
	await h.init();
	assert.equal(h.elements.select.value, 'generated');
	assert.deepEqual(h.writes, []);
});

test('changing selections reveals custom input immediately and preserves its draft', async () => {
	const h = browser();
	await h.init();
	h.elements.select.value = 'custom';
	await h.elements.select.dispatch('change');
	assert.equal(h.elements.custom.classList.contains('hidden'), false);
	h.elements.custom.value = 'wss://draft.example/wisp/';
	h.elements.select.value = 'generated';
	await h.elements.select.dispatch('change');
	h.elements.select.value = 'custom';
	await h.elements.select.dispatch('change');
	assert.equal(h.elements.custom.value, 'wss://draft.example/wisp/');
	assert.deepEqual(h.writes, []);
});

test('invalid custom input never saves either setting and exposes accessible feedback', async () => {
	const h = browser();
	await h.init();
	h.elements.select.value = 'custom';
	await h.elements.select.dispatch('change');
	h.elements.custom.value = 'https://not-a-websocket.example/wisp/';
	await h.elements.save.dispatch('click');
	assert.deepEqual(h.writes, []);
	assert.deepEqual(h.toasts, []);
	assert.equal(h.values.get('wispServer'), 'default');
	assert.equal(h.values.get('customWispUrl'), 'wss://saved.example/wisp/');
	assert.equal(h.elements.custom.getAttribute('aria-invalid'), 'true');
	assert.match(h.elements.custom.getAttribute('aria-describedby'), /wispFeedback/);
	assert.equal(h.elements.custom.focused, true);
	assert.equal(h.elements.feedback.dataset.state, 'error');
	assert.match(h.elements.feedback.textContent, /ws:\/\/ or wss:\/\//);
	await h.elements.probe.dispatch('click');
	assert.equal(h.sockets.length, 0);
	assert.deepEqual(h.writes, []);
});

test('valid custom settings save the normalized URL before selecting custom', async () => {
	const h = browser({ savedChoice: 'custom' });
	await h.init();
	h.elements.custom.value = ' WSS://EXAMPLE.org/wisp/ ';
	await h.elements.save.dispatch('click');
	assert.deepEqual(h.writes, [['customWispUrl', 'wss://example.org/wisp/'], ['wispServer', 'custom']]);
	assert.deepEqual(h.toasts, ['.wispUrlMessage']);
	assert.equal(h.elements.feedback.dataset.state, 'success');
	assert.equal(h.elements.custom.value, 'wss://example.org/wisp/');
	assert.equal(h.elements.save.disabled, false);
	assert.equal(h.elements.custom.disabled, false);
	assert.equal(h.sockets.length, 0);
});

test('saving non-custom selections keeps the previous custom URL', async () => {
	const h = browser({ savedChoice: 'custom' });
	await h.init();
	h.elements.custom.value = 'invalid unsaved draft';
	h.elements.select.value = 'generated';
	await h.elements.select.dispatch('change');
	await h.elements.save.dispatch('click');
	assert.deepEqual(h.writes, [['wispServer', 'generated']]);
	assert.equal(h.values.get('customWispUrl'), 'wss://saved.example/wisp/');
});

test('failed custom URL persistence never commits the new selection or shows success', async () => {
	const h = browser({ failWriteFor: 'customWispUrl' });
	await h.init();
	h.elements.select.value = 'custom';
	await h.elements.select.dispatch('change');
	h.elements.custom.value = 'wss://new.example/wisp/';
	await h.elements.save.dispatch('click');
	assert.deepEqual(h.writes, []);
	assert.deepEqual(h.toasts, []);
	assert.equal(h.values.get('wispServer'), 'default');
	assert.equal(h.elements.feedback.dataset.state, 'error');
	assert.match(h.elements.feedback.textContent, /Could not save/);
	assert.equal(h.elements.save.disabled, false);
	assert.equal(h.elements.probe.disabled, false);
});

test('unsupported selection keys cannot be saved or tested', async () => {
	const h = browser();
	await h.init();
	h.elements.select.value = '';
	await h.elements.save.dispatch('click');
	await h.elements.probe.dispatch('click');
	assert.deepEqual(h.writes, []);
	assert.equal(h.sockets.length, 0);
	assert.equal(h.elements.feedback.dataset.state, 'error');
});

test('default connectivity test reports handshake latency and cleans up without saving', async () => {
	const h = browser();
	await h.init();
	const testing = h.elements.probe.dispatch('click');
	assert.equal(h.elements.probe.disabled, true);
	assert.equal(h.elements.probe.getAttribute('aria-busy'), 'true');
	assert.equal(h.sockets[0].url, 'wss://nebula.example/wisp/');
	h.setNow(118.6);
	await h.sockets[0].dispatch('open');
	await testing;
	assert.match(h.elements.feedback.textContent, /WebSocket handshake: 19 ms/);
	assert.equal(h.elements.feedback.dataset.state, 'success');
	assert.equal(h.sockets[0].closed, true);
	assert.equal(h.timers.size, 0);
	assert.equal(h.elements.probe.disabled, false);
	assert.equal(h.elements.probe.getAttribute('aria-busy'), null);
	assert.deepEqual(h.writes, []);
	assert.deepEqual(h.toasts, []);
});

test('custom tests use the unsaved input rather than overwriting the saved URL', async () => {
	const h = browser({ savedChoice: 'custom' });
	await h.init();
	h.elements.custom.value = ' WSS://DRAFT.example/wisp/ ';
	const testing = h.elements.probe.dispatch('click');
	assert.equal(h.sockets[0].url, 'wss://draft.example/wisp/');
	await h.sockets[0].dispatch('open');
	await testing;
	assert.equal(h.values.get('customWispUrl'), 'wss://saved.example/wisp/');
	assert.deepEqual(h.writes, []);
});

for (const failure of ['error', 'close', 'timeout']) {
	test(`connection ${failure} produces feedback and closes the probe`, async () => {
		const h = browser();
		await h.init();
		const testing = h.elements.probe.dispatch('click');
		if (failure === 'timeout') h.fireTimeouts();
		else await h.sockets[0].dispatch(failure);
		await testing;
		assert.equal(h.elements.feedback.dataset.state, 'error');
		assert.match(h.elements.feedback.textContent, /Check the URL and server availability/);
		assert.equal(h.sockets[0].closed, true);
		assert.equal(h.timers.size, 0);
		assert.equal(h.elements.probe.disabled, false);
		assert.deepEqual(h.writes, []);
	});
}

test('browser WebSocket constructor failures leave the test retryable', async () => {
	const h = browser({ constructorFails: true });
	await h.init();
	await h.elements.probe.dispatch('click');
	assert.equal(h.elements.feedback.dataset.state, 'error');
	assert.match(h.elements.feedback.textContent, /browser could not open/);
	assert.equal(h.elements.probe.disabled, false);
	assert.equal(h.timers.size, 0);
});

test('generated connectivity testing retries candidates without changing the stored selection', async () => {
	const h = browser();
	await h.init();
	h.elements.select.value = 'generated';
	const testing = h.elements.probe.dispatch('click');
	await h.sockets[0].dispatch('error');
	await flush();
	assert.equal(h.sockets.length, 2);
	assert.equal(h.sockets[1].url, 'wss://generated-2.example/wisp/');
	await h.sockets[1].dispatch('open');
	await testing;
	assert.equal(h.elements.feedback.dataset.state, 'success');
	assert.equal(h.values.get('wispServer'), 'default');
	assert.deepEqual(h.writes, []);
	assert.equal(h.timers.size, 0);
});

test('generated server tests stop after five failed attempts', async () => {
	const h = browser({ savedChoice: 'generated' });
	await h.init();
	const testing = h.elements.probe.dispatch('click');
	for (let attempt = 0; attempt < 5; attempt++) {
		await h.sockets[attempt].dispatch('error');
		await flush();
	}
	await testing;
	assert.equal(h.sockets.length, 5);
	assert.equal(h.elements.feedback.dataset.state, 'error');
	assert.equal(h.timers.size, 0);
	assert.deepEqual(h.writes, []);
});

test('editing a custom URL cancels the pending test and clears validation errors', async () => {
	const h = browser({ savedChoice: 'custom' });
	await h.init();
	h.elements.custom.value = 'https://invalid.example/';
	await h.elements.save.dispatch('click');
	assert.equal(h.elements.custom.getAttribute('aria-invalid'), 'true');
	h.elements.custom.value = 'wss://draft.example/wisp/';
	await h.elements.custom.dispatch('input');
	assert.equal(h.elements.custom.getAttribute('aria-invalid'), null);
	const testing = h.elements.probe.dispatch('click');
	h.elements.custom.value = 'wss://edited.example/wisp/';
	await h.elements.custom.dispatch('input');
	await h.sockets[0].dispatch('open');
	await testing;
	assert.match(h.elements.feedback.textContent, /Custom URL changed/);
	assert.equal(h.elements.custom.getAttribute('aria-invalid'), null);
	assert.equal(h.sockets[0].closed, true);
	assert.equal(h.timers.size, 0);
	assert.deepEqual(h.writes, []);
});

test('changing selection cancels the old test without clobbering a newer result', async () => {
	const h = browser();
	await h.init();
	const oldTest = h.elements.probe.dispatch('click');
	h.elements.select.value = 'custom';
	await h.elements.select.dispatch('change');
	const newTest = h.elements.probe.dispatch('click');
	await oldTest;
	assert.equal(h.sockets[0].closed, true);
	assert.equal(h.elements.probe.disabled, true);
	assert.equal(h.sockets[1].url, 'wss://saved.example/wisp/');
	await h.sockets[1].dispatch('open');
	await newTest;
	assert.equal(h.elements.feedback.dataset.state, 'success');
	assert.equal(h.timers.size, 0);
});

test('Astro navigation aborts a pending probe and releases its timer', async () => {
	const h = browser();
	await h.init();
	const testing = h.elements.probe.dispatch('click');
	h.events['astro:before-swap']();
	await testing;
	assert.equal(h.sockets[0].closed, true);
	assert.equal(h.timers.size, 0);
	assert.deepEqual(h.writes, []);
});

test('an already-aborted probe never opens a connection', async () => {
	const h = browser();
	const controller = new AbortController();
	controller.abort();
	await assert.rejects(h.measureWispConnection('wss://example.org/', controller.signal), /cancelled/);
	assert.equal(h.sockets.length, 0);
	assert.equal(h.timers.size, 0);
});

test('feedback and field labels are accessible in the page markup', () => {
	assert.match(page, /for="wispurl"/);
	assert.match(page, /for="inputOnSelectValuecustom"/);
	assert.match(page, /id="wispFeedback"[\s\S]*?role="status"[\s\S]*?aria-live="polite"[\s\S]*?aria-atomic="true"/);
	assert.match(page, /Tests do not save settings/);
});
