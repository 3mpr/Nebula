import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import { JSDOM } from "jsdom";

// End-to-end fixture tests for real-world extension shapes. Each fixture is
// an inline file map driven through the REAL pipeline:
//   readUnpackedFiles -> parseExtensionManifest -> findMissingExtensionFiles
//   -> store.saveExtension (fake localforage) -> ExtensionHost.start()
// with a stubbed global Worker (jsdom/Node have none) and in-memory
// tabs/scripting callbacks.
//
// Harness notes (mirrors store.test.mjs / popup.test.mjs patterns):
// - store.ts and storageAreas.ts refuse to touch their backend without
//   IndexedDB, so modules are transpiled to CommonJS and handed an
//   in-memory fake localforage. One loader cache per "world" means the
//   store instance seeding fixtures is the same instance the host reads.
// - Worker blobs are captured through an overriding URL.createObjectURL
//   (blob:fake/<n> -> Blob registry). In "loaded" mode the fake Worker
//   only posts the __loaded marker; in "evaluate" mode it runs the
//   classic-worker script (shim + service worker) in a vm context and
//   routes postMessages both ways, like backgroundWorker.ts does.
// - Bug repros for production defects are named "BUG-REPRO ..." and are
//   expected to FAIL until the parent fixes production code. They assert
//   correct Chrome behavior on purpose; do not "fix" them by weakening
//   the assertions.

if (globalThis.indexedDB == null) globalThis.indexedDB = {};

const here = dirname(fileURLToPath(import.meta.url));
const settle = async () => {
	for (let i = 0; i < 30; i += 1) await Promise.resolve();
	await new Promise((r) => setTimeout(r, 0));
};

async function waitFor(fn, label, timeoutMs = 4000) {
	const deadline = Date.now() + timeoutMs;
	let last;
	while (Date.now() < deadline) {
		try {
			last = await fn();
			if (last) return last;
		} catch {
			// keep polling until deadline
		}
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`Timed out waiting for ${label}`);
}

function createFakeLocalForage() {
	const backends = new Map();
	const backendFor = (options = {}) => {
		const id = `${options.name ?? "localforage"}::${options.storeName ?? "keyvaluepairs"}`;
		if (!backends.has(id)) backends.set(id, new Map());
		return backends.get(id);
	};
	const makeInstance = (options = {}) => {
		const data = backendFor(options);
		return {
			ready: async () => {},
			config: () => {},
			getItem: async (key) => (data.has(key) ? data.get(key) : null),
			setItem: async (key, value) => {
				data.set(key, value);
				return value;
			},
			removeItem: async (key) => void data.delete(key),
			clear: async () => void data.clear(),
			keys: async () => [...data.keys()],
			length: async () => data.size,
			key: async (index) => [...data.keys()][index] ?? null,
			iterate: async (callback) => {
				let index = 0;
				for (const [key, value] of [...data.entries()]) {
					index += 1;
					const result = await callback(value, key, index);
					if (result !== undefined) return result;
				}
				return undefined;
			}
		};
	};
	const fake = {
		INDEXEDDB: "fake-indexeddb",
		LOCALSTORAGE: "fake-localstorage",
		WEBSQL: "fake-websql",
		createInstance: (options) => makeInstance(options),
		driver: async () => "fake-indexeddb",
		config: () => {},
		...makeInstance()
	};
	fake.default = fake;
	return fake;
}

function createLoader(fakeLocalForage) {
	const cache = new Map();
	const isFile = (path) => {
		try {
			return statSync(path).isFile();
		} catch {
			return false;
		}
	};
	const load = (absPath) => {
		if (cache.has(absPath)) return cache.get(absPath).exports;
		const compiled = ts.transpileModule(readFileSync(absPath, "utf8"), {
			compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
		}).outputText;
		const mod = { exports: {} };
		cache.set(absPath, mod);
		const localRequire = (name) => {
			if (name === "localforage") return fakeLocalForage;
			if (name.startsWith(".")) {
				const base = resolve(dirname(absPath), name);
				const candidates = [
					`${base}.ts`,
					`${base}.mjs`,
					`${base}.js`,
					base,
					join(base, "index.ts")
				];
				const found = candidates.find((c) => existsSync(c) && isFile(c));
				return found ? load(found) : {};
			}
			throw new Error(`Unexpected dependency ${name} required by ${absPath}`);
		};
		new Function("module", "exports", "require", compiled)(mod, mod.exports, localRequire);
		return mod.exports;
	};
	return load;
}

function cloneForBridge(data) {
	if (data === null || typeof data !== "object") return data;
	try {
		return structuredClone(data);
	} catch {
		try {
			return JSON.parse(JSON.stringify(data));
		} catch {
			return data;
		}
	}
}

function fakeFileFor(relPath, content, folder) {
	const name = relPath.split("/").pop() || relPath;
	const file = new File([content], name);
	Object.defineProperty(file, "webkitRelativePath", { value: `${folder}/${relPath}` });
	return file;
}

/**
 * One isolated world: fresh fake localforage + fresh module graph + fake
 * Worker + fake localStorage + captured blob URLs. Installs globals and
 * restores them in dispose(). Tests in this file run sequentially.
 */
function createWorld({ workerMode = "loaded", uiLocale = "en" } = {}) {
	const fake = createFakeLocalForage();
	const load = createLoader(fake);

	const prev = {
		Worker: globalThis.Worker,
		localStorage: globalThis.localStorage,
		createObjectURL: URL.createObjectURL,
		revokeObjectURL: URL.revokeObjectURL,
		document: globalThis.document,
		window: globalThis.window
	};

	// alarms.ts persists to localStorage; install the fake before loading.
	const localStorageBacking = new Map();
	globalThis.localStorage = {
		getItem: (k) => (localStorageBacking.has(k) ? localStorageBacking.get(k) : null),
		setItem: (k, v) => void localStorageBacking.set(k, String(v)),
		removeItem: (k) => void localStorageBacking.delete(k),
		clear: () => void localStorageBacking.clear()
	};

	const blobRegistry = new Map();
	let blobCounter = 0;
	URL.createObjectURL = (blob) => {
		blobCounter += 1;
		const url = `blob:fake/${blobCounter}`;
		blobRegistry.set(url, blob);
		return url;
	};
	URL.revokeObjectURL = (url) => {
		blobRegistry.delete(url);
	};

	const workerInstances = [];
	class FakeWorker {
		constructor(url, options) {
			this.url = url;
			this.options = options;
			this.onmessage = null;
			this.onerror = null;
			this._listeners = [];
			this._errorListeners = [];
			this._terminated = false;
			this.vmHandlers = [];
			this.vmSandbox = null;
			this.bootError = null;
			workerInstances.push(this);
			const blob = blobRegistry.get(url);
			this.blobPromise = blob
				? blob.text().then((t) => {
						this.scriptText = t;
						return t;
					})
				: Promise.resolve("");
			// Handlers (onmessage/addEventListener) are assigned synchronously
			// by backgroundWorker right after construction, so a 0ms timer
			// boots after they are in place.
			this._bootTimer = setTimeout(() => void this._boot(), 0);
		}
		addEventListener(type, fn) {
			if (type === "message") this._listeners.push(fn);
			else if (type === "error") this._errorListeners.push(fn);
		}
		removeEventListener(type, fn) {
			if (type === "message") this._listeners = this._listeners.filter((f) => f !== fn);
			if (type === "error") this._errorListeners = this._errorListeners.filter((f) => f !== fn);
		}
		postMessage(msg) {
			if (this._terminated || !this.vmSandbox) return;
			// A real Worker boundary structured-clones payloads into the
			// receiving realm; pass cloned copies so vm-realm objects do
			// not leak host-realm prototype checks (e.g. storageAreas'
			// plain-object validation) across the bridge.
			const event = { data: cloneForBridge(msg) };
			for (const fn of [...this.vmHandlers]) {
				try {
					fn(event);
				} catch (error) {
					this._reportError(error);
				}
			}
		}
		terminate() {
			this._terminated = true;
			clearTimeout(this._bootTimer);
		}
		_deliverToHost(data) {
			if (this._terminated) return;
			// Same event object to onmessage and listeners: backgroundWorker
			// dedupes by identity, exactly like a real Worker dispatch.
			// The payload is structured-cloned across the boundary (see
			// postMessage) so the host sees host-realm plain objects.
			const event = { data: cloneForBridge(data) };
			if (typeof this.onmessage === "function") {
				try {
					this.onmessage(event);
				} catch {
					// host handler errors surface via its own logging
				}
			}
			for (const fn of [...this._listeners]) {
				try {
					fn(event);
				} catch {
					// see above
				}
			}
		}
		_reportError(error) {
			this.bootError = error;
			const event = { message: error instanceof Error ? error.message : String(error) };
			if (typeof this.onerror === "function") {
				try {
					this.onerror(event);
				} catch {
					// ignore
				}
			}
			for (const fn of [...this._errorListeners]) {
				try {
					fn(event);
				} catch {
					// ignore
				}
			}
		}
		async _boot() {
			if (this._terminated) return;
			let text;
			try {
				text = this.scriptText ?? (await this.blobPromise);
			} catch (error) {
				this._reportError(error);
				return;
			}
			this.scriptText = text;
			if (workerMode !== "evaluate") {
				this._deliverToHost({ kind: "__loaded" });
				return;
			}
			try {
				const worker = this;
				const sandbox = {};
				sandbox.self = sandbox;
				sandbox.globalThis = sandbox;
				sandbox.postMessage = (msg) => worker._deliverToHost(msg);
				sandbox.addEventListener = (type, fn) => {
					if (type === "message") worker.vmHandlers.push(fn);
				};
				sandbox.removeEventListener = (type, fn) => {
					if (type === "message") worker.vmHandlers = worker.vmHandlers.filter((f) => f !== fn);
				};
				sandbox.location = {
					href: "chrome-extension://fixture/sw.js",
					origin: "chrome-extension://fixture",
					protocol: "chrome-extension:"
				};
				sandbox.navigator = { userAgent: "node-fixture-worker" };
				sandbox.console = console;
				sandbox.setTimeout = setTimeout;
				sandbox.clearTimeout = clearTimeout;
				sandbox.setInterval = setInterval;
				sandbox.clearInterval = clearInterval;
				sandbox.queueMicrotask = queueMicrotask;
				sandbox.URL = URL;
				sandbox.Blob = Blob;
				sandbox.TextEncoder = TextEncoder;
				sandbox.TextDecoder = TextDecoder;
				sandbox.crypto = globalThis.crypto;
				sandbox.structuredClone = globalThis.structuredClone;
				sandbox.performance = globalThis.performance;
				sandbox.atob = globalThis.atob;
				sandbox.btoa = globalThis.btoa;
				sandbox.fetch = async () => {
					throw new Error("fetch is not available in the fixture VM worker");
				};
				sandbox.importScripts = (...args) => {
					throw new Error(`importScripts is not supported in the fixture VM worker: ${args.join(",")}`);
				};
				this.vmSandbox = sandbox;
				vm.createContext(sandbox);
				vm.runInContext(text, sandbox, {
					filename: "chrome-extension://fixture/sw.js",
					timeout: 10000
				});
			} catch (error) {
				this._reportError(error);
			}
		}
	}
	globalThis.Worker = FakeWorker;

	const store = load(join(here, "store.ts"));
	const manifestMod = load(join(here, "manifest.ts"));
	const unpacked = load(join(here, "unpackedLoader.ts"));
	const locales = load(join(here, "locales.ts"));
	const messaging = load(join(here, "messaging.ts"));
	const alarmsMod = load(join(here, "alarms.ts"));
	const bgWorkerMod = load(join(here, "backgroundWorker.ts"));
	const hostMod = load(join(here, "host.ts"));

	const hosts = [];
	let domGlobalsInstalled = false;

	const world = {
		fake,
		store,
		manifestMod,
		unpacked,
		locales,
		messaging,
		alarmsMod,
		bgWorkerMod,
		hostMod,
		blobRegistry,
		workerInstances,
		localStorageBacking,

		setDomGlobals(win) {
			globalThis.document = win.document;
			globalThis.window = win;
			domGlobalsInstalled = true;
		},

		/** Drive a fixture file map through loader -> parse -> store. */
		async installFixture(id, folder, files) {
			const fileObjs = Object.entries(files).map(([rel, content]) =>
				fakeFileFor(rel, content, folder)
			);
			const filesMap = await unpacked.readUnpackedFiles(fileObjs, { source: "folder" });
			const manifestText = await unpacked.findManifestFile(filesMap);
			const manifest = manifestMod.parseExtensionManifest(manifestText);
			const missing = unpacked.findMissingExtensionFiles(filesMap, manifest);
			const record = {
				id,
				name: manifestMod.extensionDisplayName(manifest),
				version: manifest.version,
				description: manifest.description ?? "",
				manifest,
				manifestVersion: manifest.manifest_version,
				enabled: true,
				createdAt: 1700000000000,
				updatedAt: 1700000000000
			};
			await store.saveExtension(record, filesMap);
			return { id, filesMap, manifestText, manifest, missing, record };
		},

		makeHost(tabs = []) {
			const state = {
				tabs: new Map(tabs.map((t) => [t.id, { ...t }])),
				openedPopups: [],
				executed: [],
				errors: [],
				insertedCss: []
			};
			const callbacks = {
				async queryTabs(info = {}) {
					let arr = [...state.tabs.values()].map((t) => ({ ...t }));
					if (info && info.id !== undefined && info.id !== null) {
						arr = arr.filter((t) => t.id === info.id);
					}
					if (info && typeof info.active === "boolean") {
						arr = arr.filter((t) => !!t.active === info.active);
					}
					return arr;
				},
				async createTab(props = {}) {
					const id = Math.max(0, ...state.tabs.keys()) + 1;
					const tab = { id, url: "", active: true, ...props };
					state.tabs.set(id, tab);
					return { ...tab };
				},
				async updateTab(id, props = {}) {
					const tab = state.tabs.get(id);
					if (!tab) return null;
					Object.assign(tab, props);
					return { ...tab };
				},
				async removeTab(id) {
					return state.tabs.delete(id);
				},
				openPopup(extId) {
					state.openedPopups.push(extId);
				},
				async executeInTab(tabId, code, frameId) {
					state.executed.push({ tabId, code, frameId });
					return { ok: true, value: 42 };
				},
				async insertCssInTab(tabId, cssTexts, frameId, origin) {
					state.insertedCss.push({ tabId, cssTexts, frameId, origin });
				},
				onError(extId, message) {
					state.errors.push({ extId, message });
				},
				uiLocale
			};
			const host = new hostMod.ExtensionHost(callbacks);
			hosts.push(host);
			return { host, state, callbacks };
		},

		/** handleExtMessage resolving with the first reply envelope. */
		callHost(host, msg, sourceDocument = null, opts = undefined) {
			return new Promise((resolvePromise, rejectPromise) => {
				const timer = setTimeout(
					() => rejectPromise(new Error(`handleExtMessage timed out for kind=${msg?.kind}`)),
					8000
				);
				Promise.resolve()
					.then(() => host.handleExtMessage(msg, (r) => {
						clearTimeout(timer);
						resolvePromise(r);
					}, sourceDocument, opts))
					.catch((error) => {
						clearTimeout(timer);
						rejectPromise(error);
					});
			});
		},

		dispose() {
			for (const host of hosts) {
				try {
					host.dispose();
				} catch {
					// best-effort cleanup
				}
			}
			for (const instance of workerInstances) {
				try {
					instance.terminate();
				} catch {
					// ignore
				}
			}
			URL.createObjectURL = prev.createObjectURL;
			URL.revokeObjectURL = prev.revokeObjectURL;
			if (prev.Worker === undefined) Reflect.deleteProperty(globalThis, "Worker");
			else globalThis.Worker = prev.Worker;
			if (prev.localStorage === undefined) Reflect.deleteProperty(globalThis, "localStorage");
			else globalThis.localStorage = prev.localStorage;
			if (domGlobalsInstalled) {
				if (prev.document === undefined) Reflect.deleteProperty(globalThis, "document");
				else globalThis.document = prev.document;
				if (prev.window === undefined) Reflect.deleteProperty(globalThis, "window");
				else globalThis.window = prev.window;
			}
		}
	};
	return world;
}

const json = (obj) => JSON.stringify(obj, null, 2);

// ---------------------------------------------------------------------------
// Fixture 1: MV3 popup + module SW + content script
// ---------------------------------------------------------------------------

const FIXTURE1_ID = "ext-fixture1-counter";
const FIXTURE1_FILES = {
	"manifest.json": json({
		manifest_version: 3,
		name: "Badge Counter",
		version: "1.0.0",
		description: "Counts clicks and badges them.",
		permissions: ["storage", "alarms", "scripting"],
		host_permissions: ["https://example.com/*"],
		background: { service_worker: "sw.js", type: "module" },
		action: {
			default_title: "Counter",
			default_popup: "popup.html",
			default_icon: { 16: "icons/icon16.png" }
		},
		content_scripts: [
			{
				matches: ["https://example.com/*"],
				js: ["./content.js"],
				run_at: "document_idle"
			}
		],
		icons: { 16: "icons/icon16.png", 128: "icons/icon128.png" }
	}),
	"sw.js": [
		"import { bump } from './lib.js';",
		"chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {",
		"  if (msg && msg.type === 'ping') sendResponse({ pong: bump(41) });",
		"});",
		"chrome.alarms.create('tick', { delayInMinutes: 5 });",
		""
	].join("\n"),
	"lib.js": "export const bump = (n) => n + 1;\nexport const label = 'counter';\n",
	// Single expression statement: see the multi-statement BUG-REPRO test.
	"content.js": "document.body.setAttribute('data-fixture1-content-script', 'applied')",
	"popup.html":
		"<!DOCTYPE html><html><head><title>Counter</title></head><body><p>Counter</p><script src=\"popup.js\"></script></body></html>",
	"popup.js": "document.querySelector('p').textContent = 'Counter popup';\n",
	"icons/icon16.png": "fake-png-16",
	"icons/icon128.png": "fake-png-128"
};

test("fixture1 MV3 popup+SW+content: loader+manifest+store integration, no missing files", async () => {
	const world = createWorld();
	try {
		const fx = await world.installFixture(FIXTURE1_ID, "badge-counter", FIXTURE1_FILES);

		assert.equal(fx.manifest.manifest_version, 3);
		assert.equal(fx.manifest.background.service_worker, "sw.js");
		assert.equal(fx.manifest.background.type, "module");
		assert.equal(fx.manifest.action.default_popup, "popup.html");
		assert.deepEqual(fx.manifest.content_scripts[0].js, ["./content.js"]);
		assert.deepEqual(fx.manifest.permissions, ["storage", "alarms", "scripting"]);
		assert.deepEqual(fx.manifest.host_permissions, ["https://example.com/*"]);

		// './content.js' must resolve against the stored 'content.js'.
		assert.deepEqual(fx.missing, []);

		assert.deepEqual(world.manifestMod.manifestWarnings(fx.manifest), []);

		const listed = (await world.store.listExtensionFiles(FIXTURE1_ID)).sort();
		assert.deepEqual(listed, [
			"content.js",
			"icons/icon128.png",
			"icons/icon16.png",
			"lib.js",
			"manifest.json",
			"popup.html",
			"popup.js",
			"sw.js"
		]);
		assert.match(await world.store.getExtensionFileText(FIXTURE1_ID, "sw.js"), /from '\.\/lib\.js'/);
		assert.equal(await world.store.getExtensionFileText(FIXTURE1_ID, "./content.js"), FIXTURE1_FILES["content.js"]);
		const loaded = await world.store.getExtension(FIXTURE1_ID);
		assert.equal(loaded.name, "Badge Counter");
		assert.equal(loaded.enabled, true);
	} finally {
		world.dispose();
	}
});

test("fixture1 MV3: host starts the module service worker with lib.js rewritten to blob URLs", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		await world.installFixture(FIXTURE1_ID, "badge-counter", FIXTURE1_FILES);
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();

		assert.equal(world.workerInstances.length, 1);
		const worker = world.workerInstances[0];
		assert.deepEqual(worker.options, { type: "module" });

		const ext = host.extensions.get(FIXTURE1_ID);
		assert.ok(ext, "extension should be loaded into the host registry");
		assert.equal(host.hasBackground(ext), true);
		assert.ok(host.workers.get(FIXTURE1_ID), "host should hold a live worker handle");

		const entryText = await worker.blobPromise;
		assert.match(entryText, /^import "blob:fake\/\d+";/);
		assert.ok(!entryText.includes("'./lib.js'") && !entryText.includes('"./lib.js"'),
			"entry blob must not retain the raw ./lib.js specifier");
		const libUrl = entryText.match(/from "(blob:fake\/\d+)"/)?.[1];
		assert.ok(libUrl, `entry should import lib.js from a blob URL, got:\n${entryText}`);
		// Dependency blobs carry the sourceURL footer appended by the builder.
		assert.match(await world.blobRegistry.get(libUrl).text(), /^export const bump = \(n\) => n \+ 1;/);

		const alarms = await world.alarmsMod.getAllAlarms(FIXTURE1_ID);
		assert.ok(Array.isArray(alarms));
	} finally {
		world.dispose();
	}
});

test("fixture1 MV3: alarms/storage/action route through handleExtMessage (not unknown-kind)", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		await world.installFixture(FIXTURE1_ID, "badge-counter", FIXTURE1_FILES);
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();
		const { makeExtMessage } = world.messaging;

		// alarms.create routes to the alarms domain, not "unknown kind".
		const alarmCreate = await world.callHost(
			host,
			makeExtMessage(FIXTURE1_ID, "alarms", { op: "create", name: "tick", alarmInfo: { delayInMinutes: 5 } })
		);
		assert.equal(alarmCreate.ok, true, `alarms.create failed: ${JSON.stringify(alarmCreate)}`);
		assert.doesNotMatch(String(alarmCreate.error ?? ""), /Unknown extension message kind/);
		const alarmGetAll = await world.callHost(host, makeExtMessage(FIXTURE1_ID, "alarms", { op: "getAll" }));
		assert.equal(alarmGetAll.ok, true);
		assert.equal(alarmGetAll.payload.length, 1);
		assert.equal(alarmGetAll.payload[0].name, "tick");

		// chrome.storage round-trip through the host router.
		const storageSet = await world.callHost(
			host,
			makeExtMessage(FIXTURE1_ID, "storage", { op: "set", area: "local", items: { counter: 7 } })
		);
		assert.equal(storageSet.ok, true, `storage.set failed: ${JSON.stringify(storageSet)}`);
		const storageGet = await world.callHost(
			host,
			makeExtMessage(FIXTURE1_ID, "storage", { op: "get", area: "local", keys: "counter" })
		);
		assert.equal(storageGet.ok, true);
		assert.deepEqual(JSON.parse(JSON.stringify(storageGet.payload)), { counter: 7 });

		// chrome.action.setBadgeText lands in host action state.
		const badge = await world.callHost(
			host,
			makeExtMessage(FIXTURE1_ID, "action", { op: "setBadgeText", details: { text: "7" } })
		);
		assert.equal(badge.ok, true, `action.setBadgeText failed: ${JSON.stringify(badge)}`);
		assert.equal(host.actionStateFor(FIXTURE1_ID).badgeText, "7");
		assert.equal(host.extensionActionPopupFor(FIXTURE1_ID), "popup.html");
	} finally {
		world.dispose();
	}
});

test("fixture1 MV3: scripting.executeScript permission gate (allowed with host access, denied without)", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		await world.installFixture(FIXTURE1_ID, "badge-counter", FIXTURE1_FILES);
		const { host, state } = world.makeHost([
			{ id: 1, url: "https://example.com/page", active: true },
			{ id: 2, url: "https://other.example/page", active: false }
		]);
		await host.start();
		const { makeExtMessage } = world.messaging;
		const execute = (tabId) =>
			world.callHost(
				host,
				makeExtMessage(FIXTURE1_ID, "scripting", {
					op: "executeScript",
					options: { target: { tabId }, funcSource: "() => 42" }
				})
			);

		const allowed = await execute(1);
		assert.equal(allowed.ok, true, `scripting on a granted host should succeed: ${JSON.stringify(allowed)}`);
		assert.equal(allowed.payload[0].result, 42);
		assert.equal(state.executed.length, 1);
		assert.match(state.executed[0].code, /\(\) => 42/);

		const denied = await execute(2);
		assert.equal(denied.ok, false);
		assert.match(denied.error, /scripting/);
		assert.match(denied.error, /host access/);
		assert.equal(state.executed.length, 1, "denied calls must not execute in the tab");
	} finally {
		world.dispose();
	}
});

test("fixture1 MV3: content script elements inject into a matching jsdom doc only, and senders are gated per-doc", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		await world.installFixture(FIXTURE1_ID, "badge-counter", FIXTURE1_FILES);
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();

		const matching = new JSDOM("<!DOCTYPE html><html><head></head><body><p>hi</p></body></html>", {
			url: "https://example.com/page",
			runScripts: "dangerously"
		});
		await host.applyContentScripts({
			url: "https://example.com/page",
			frameWindow: matching.window,
			frameDocument: matching.window.document
		});
		assert.ok(
			matching.window.document.querySelectorAll(`script[data-nebula-ext-id="${FIXTURE1_ID}"]`).length >= 1,
			"isolated shim marker should be present in the matching document (the content script itself runs in the isolated world, not as a page script — see the execution test below)"
		);

		const nonMatching = new JSDOM("<!DOCTYPE html><html><head></head><body><p>hi</p></body></html>", {
			url: "https://other.example/page",
			runScripts: "dangerously"
		});
		await host.applyContentScripts({
			url: "https://other.example/page",
			frameWindow: nonMatching.window,
			frameDocument: nonMatching.window.document
		});
		assert.equal(
			nonMatching.window.document.querySelectorAll(`script[data-nebula-ext-id="${FIXTURE1_ID}"]`).length,
			0,
			"no extension scripts should be injected into a non-matching document"
		);

		// A message claiming to come from the non-applied document is rejected.
		const { makeExtMessage } = world.messaging;
		const rejected = await world.callHost(
			host,
			makeExtMessage(FIXTURE1_ID, "storage", { op: "get", area: "local", keys: "counter" }),
			nonMatching.window.document
		);
		assert.equal(rejected.ok, false);
		assert.match(rejected.error, /not applied to this document/);

		matching.window.close();
		nonMatching.window.close();
	} finally {
		world.dispose();
	}
});

test("BUG-REPRO fixture1: the injected content script actually executes in the matching page (host.ts wrapper)", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		await world.installFixture(FIXTURE1_ID, "badge-counter", FIXTURE1_FILES);
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();

		const dom = new JSDOM("<!DOCTYPE html><html><head></head><body><p>hi</p></body></html>", {
			url: "https://example.com/page",
			runScripts: "dangerously"
		});
		await host.applyContentScripts({
			url: "https://example.com/page",
			frameWindow: dom.window,
			frameDocument: dom.window.document
		});
		// host.ts builds `(()=>{...;(${text})\n//# sourceURL=...})()` with no
		// newline before `})()`, so the line comment swallows the closing
		// parens and the page throws "SyntaxError: Unexpected end of input".
		assert.equal(
			dom.window.document.body.getAttribute("data-fixture1-content-script"),
			"applied",
			"content script should execute in the page (currently SyntaxError from the host wrapper)"
		);
		dom.window.close();
	} finally {
		world.dispose();
	}
});

// Classic-worker variant evaluated in a vm: the module entry (fixture1's
// real shape) cannot run under vm without --experimental-vm-modules, so
// the shim round-trip is proven here with a classic service worker that
// uses the same chrome.storage / chrome.alarms / chrome.action surface.
const FIXTURE1_CLASSIC_ID = "ext-fixture1-classic";
const FIXTURE1_CLASSIC_FILES = {
	"manifest.json": json({
		manifest_version: 3,
		name: "Badge Counter Classic",
		version: "1.0.0",
		permissions: ["storage", "alarms"],
		host_permissions: ["https://example.com/*"],
		background: { service_worker: "sw.js" },
		action: { default_title: "Counter", default_popup: "popup.html" }
	}),
	"sw.js": [
		"chrome.alarms.create('vm-tick', { delayInMinutes: 5 });",
		"(async function () {",
		"  await chrome.storage.local.set({ counter: 41 });",
		"  var result = await chrome.storage.local.get('counter');",
		"  globalThis.__fixtureProbeCounter = result ? result.counter : null;",
		"})();",
		"chrome.action.onClicked.addListener(async function () {",
		"  var current = await chrome.storage.local.get('counter');",
		"  var next = ((current && current.counter) || 0) + 1;",
		"  await chrome.storage.local.set({ counter: next });",
		"  await chrome.action.setBadgeText({ text: String(next) });",
		"  globalThis.__fixtureBadgeClicks = (globalThis.__fixtureBadgeClicks || 0) + 1;",
		"});",
		""
	].join("\n"),
	"popup.html": "<!DOCTYPE html><html><head><title>Counter</title></head><body></body></html>"
};

test("fixture1b classic SW in vm: storage+alarms round-trip through real shim, action.onClicked badge counter", async () => {
	const world = createWorld({ workerMode: "evaluate" });
	try {
		await world.installFixture(FIXTURE1_CLASSIC_ID, "badge-counter-classic", FIXTURE1_CLASSIC_FILES);
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();

		assert.equal(world.workerInstances.length, 1);
		const worker = world.workerInstances[0];
		assert.equal(worker.bootError, null, `worker boot failed: ${worker.bootError?.stack ?? worker.bootError}`);
		assert.ok(worker.vmSandbox, "classic worker script should have been evaluated in the vm");

		await waitFor(
			() => worker.vmSandbox.__fixtureProbeCounter === 41,
			"VM service worker storage probe to reach 41"
		);

		const alarms = await world.alarmsMod.getAllAlarms(FIXTURE1_CLASSIC_ID);
		assert.deepEqual(alarms.map((a) => a.name), ["vm-tick"]);

		const { makeExtMessage } = world.messaging;
		const stored = await world.callHost(
			host,
			makeExtMessage(FIXTURE1_CLASSIC_ID, "storage", { op: "get", area: "local", keys: "counter" })
		);
		assert.deepEqual(JSON.parse(JSON.stringify(stored.payload)), { counter: 41 });

		// Badge-counter click: host dispatch -> shim onClicked -> storage+1.
		// (The badge half of this flow is covered by the BUG-REPRO below:
		// the MV3 background shim never forwards setBadgeText to the host.)
		const delivered = await host.dispatchActionClicked(FIXTURE1_CLASSIC_ID, {
			id: 1,
			url: "https://example.com/page",
			active: true,
			title: "Example"
		});
		assert.equal(delivered, true);
		await waitFor(
			() => worker.vmSandbox.__fixtureBadgeClicks === 1,
			"VM onClicked handler to run"
		);
		const afterClick = await world.callHost(
			host,
			makeExtMessage(FIXTURE1_CLASSIC_ID, "storage", { op: "get", area: "local", keys: "counter" })
		);
		assert.deepEqual(JSON.parse(JSON.stringify(afterClick.payload)), { counter: 42 });
	} finally {
		world.dispose();
	}
});

test("BUG-REPRO fixture1b: chrome.action.setBadgeText from an MV3 service worker reaches host action state", async () => {
	const world = createWorld({ workerMode: "evaluate" });
	try {
		await world.installFixture(FIXTURE1_CLASSIC_ID, "badge-counter-classic", FIXTURE1_CLASSIC_FILES);
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();
		const worker = world.workerInstances[0];
		await waitFor(
			() => worker.vmSandbox.__fixtureProbeCounter === 41,
			"VM service worker storage probe to reach 41"
		);
		await host.dispatchActionClicked(FIXTURE1_CLASSIC_ID, {
			id: 1,
			url: "https://example.com/page",
			active: true,
			title: "Example"
		});
		await waitFor(
			() => worker.vmSandbox.__fixtureBadgeClicks === 1,
			"VM onClicked handler to run"
		);
		// backgroundShim.ts setBadgeText/setBadgeBackgroundColor/
		// setBadgeTextColor (lines 1034-1069) only write a shim-local
		// cache and never post to the host, unlike contentShim.ts and
		// mv2/backgroundPageShim.ts which forward. The host route exists
		// (direct handleExtMessage setBadgeText works above), so the
		// badge text must land in host action state after the click.
		assert.equal(host.actionStateFor(FIXTURE1_CLASSIC_ID).badgeText, "42");
	} finally {
		world.dispose();
	}
});

test("BUG-REPRO fixture1: disposing a started MV3 host does not recurse through the onDead wiring", async () => {
	const world = createWorld({ workerMode: "loaded" });
	const originalConsoleError = console.error;
	const captured = [];
	try {
		await world.installFixture(FIXTURE1_ID, "badge-counter", FIXTURE1_FILES);
		const { host, state } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();
		assert.ok(host.workers.get(FIXTURE1_ID));
		assert.equal(state.errors.length, 0, "a clean start should not record worker errors");

		console.error = (...args) => {
			captured.push(args.map(String).join(" "));
		};
		try {
			host.dispose();
		} finally {
			console.error = originalConsoleError;
		}
		// Correct wiring reports the single termination once. The host
		// death-watcher wraps the backgroundWorker handle's dual-purpose
		// onDead, whose invokeDeadCallbacks re-invokes the wrapper,
		// recursing until RangeError (observed:
		// "[extensions] Background worker onDead callback ... failed:
		// Maximum call stack size exceeded"). Count assertions are used
		// instead of log text alone because the overflow surfaces
		// differently depending on remaining stack depth.
		const errorCount = state.errors.filter((e) => e.extId === FIXTURE1_ID).length;
		assert.equal(
			errorCount,
			1,
			`dispose should report the worker termination exactly once, got ${errorCount} onError calls; ` +
				`captured logs: ${captured.slice(0, 3).join(" | ")}`
		);
		assert.ok(
			!captured.some((line) => /Maximum call stack/.test(line)),
			`dispose should not log stack-overflow failures, got: ${captured.join(" | ")}`
		);
	} finally {
		console.error = originalConsoleError;
		world.dispose();
	}
});

test("BUG-REPRO fixture1: a multi-statement content script executes in the page (host.ts paren-wraps file text)", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		const id = "ext-fixture1-multistmt";
		await world.installFixture(id, "multistmt", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Multi Statement",
				version: "1.0.0",
				permissions: ["storage"],
				host_permissions: ["https://example.com/*"],
				content_scripts: [{ matches: ["https://example.com/*"], js: ["content.js"] }]
			}),
			// Real-world content scripts are statement lists, not single
			// expressions. host.ts wraps each file as `(${text})`, which is
			// a SyntaxError for any text containing a top-level `;`.
			"content.js":
				"document.body.setAttribute('data-multistmt', 'ran');\ndocument.title = 'multi';\n"
		});
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();

		const dom = new JSDOM("<!DOCTYPE html><html><head><title>x</title></head><body></body></html>", {
			url: "https://example.com/page",
			runScripts: "dangerously"
		});
		await host.applyContentScripts({
			url: "https://example.com/page",
			frameWindow: dom.window,
			frameDocument: dom.window.document
		});
		assert.equal(
			dom.window.document.body.getAttribute("data-multistmt"),
			"ran",
			"multi-statement content script should execute (currently SyntaxError from host wrapping)"
		);
		assert.equal(dom.window.document.title, "multi");
		dom.window.close();
	} finally {
		world.dispose();
	}
});

// ---------------------------------------------------------------------------
// Fixture 2: MV2 uBlock-shape (background page)
// ---------------------------------------------------------------------------

const FIXTURE2_ID = "ext-fixture2-blocker";
const FIXTURE2_BG_JS = "window.__fixture2BgLoaded = true;\n";
const FIXTURE2_FILES = {
	"manifest.json": json({
		manifest_version: 2,
		name: "Fixture Blocker",
		version: "2.0.0",
		description: "Blocks ads, MV2 style.",
		permissions: ["tabs", "webRequest", "<all_urls>", "storage"],
		background: { page: "background.html", persistent: false },
		browser_action: { default_popup: "popup.html", default_title: "Blocker" },
		web_accessible_resources: ["img/block.png", "data/rules.txt"],
		options_page: "options.html",
		icons: { 16: "icons/icon16.png" }
	}),
	"background.html":
		"<!DOCTYPE html><html><head><title>bg</title></head><body><script src=\"bg.js\"></script></body></html>",
	"bg.js": FIXTURE2_BG_JS,
	"popup.html": "<!DOCTYPE html><html><head><title>Blocker</title></head><body></body></html>",
	"options.html": "<!DOCTYPE html><html><head><title>Options</title></head><body></body></html>",
	"img/block.png": "fake-png-block",
	"data/rules.txt": "||ads.example^\n",
	"icons/icon16.png": "fake-png-16"
};

test("fixture2 MV2 uBlock-shape: parse preserves page, normalizes WAR/permissions/action, no missing files", async () => {
	const world = createWorld();
	try {
		const fx = await world.installFixture(FIXTURE2_ID, "fixture-blocker", FIXTURE2_FILES);

		assert.equal(fx.manifest.manifest_version, 2);
		assert.equal(fx.manifest.background.page, "background.html");
		assert.equal(fx.manifest.background.persistent, false);
		assert.equal(fx.manifest.action.default_popup, "popup.html");
		assert.deepEqual(fx.manifest.action, fx.manifest.browser_action);
		assert.deepEqual(fx.manifest.permissions, ["tabs", "webRequest", "storage"]);
		assert.deepEqual(fx.manifest.host_permissions, ["<all_urls>"]);
		assert.deepEqual(fx.manifest.web_accessible_resources, [
			{ resources: ["img/block.png", "data/rules.txt"], matches: ["<all_urls>"] }
		]);
		assert.equal(fx.manifest.options_page, "options.html");

		assert.deepEqual(fx.missing, []);

		const warnings = world.manifestMod.manifestWarnings(fx.manifest);
		assert.ok(
			!warnings.some((w) => w.includes("<all_urls>")),
			`MV2 host patterns in permissions must not warn, got ${JSON.stringify(warnings)}`
		);
		assert.deepEqual(warnings, []);

		assert.equal(await world.store.getExtensionFileText(FIXTURE2_ID, "background.html"), FIXTURE2_FILES["background.html"]);
		assert.equal(await world.store.getExtensionFileText(FIXTURE2_ID, "data/rules.txt"), "||ads.example^\n");
	} finally {
		world.dispose();
	}
});

test("fixture2 MV2: host.hasBackground is true and startBackgroundPage creates a srcdoc iframe in jsdom", async () => {
	const world = createWorld();
	let dom;
	try {
		await world.installFixture(FIXTURE2_ID, "fixture-blocker", FIXTURE2_FILES);
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);

		dom = new JSDOM("<!DOCTYPE html><html><head></head><body></body></html>", {
			url: "https://host.example/",
			runScripts: "outside-only"
		});
		world.setDomGlobals(dom.window);

		await host.start();

		const ext = host.extensions.get(FIXTURE2_ID);
		assert.ok(ext, "MV2 extension should be loaded into the host registry");
		assert.equal(host.hasBackground(ext), true);
		assert.ok(host.workers.get(FIXTURE2_ID), "MV2 background page handle should be registered as the worker");

		const iframes = dom.window.document.querySelectorAll("iframe");
		assert.ok(iframes.length >= 1, "a background-page iframe should be appended to the host document");
		const srcdoc = iframes[0].getAttribute("srcdoc") ?? iframes[0].srcdoc ?? "";
		assert.match(srcdoc, /superfission-mv2-background/);
		assert.match(srcdoc, /__fixture2BgLoaded/);
		assert.match(srcdoc, /chrome/);
		assert.match(iframes[0].getAttribute("sandbox") ?? "", /allow-scripts/);

		host.dispose();
		assert.equal(
			dom.window.document.querySelectorAll("iframe").length,
			0,
			"disposing the host should remove the background iframe"
		);
	} finally {
		dom?.window.close();
		world.dispose();
	}
});

test("fixture2 MV2: tabs.executeScript / scripting is allowed with <all_urls> host permission and denied without host access", async () => {
	const world = createWorld();
	let dom;
	try {
		await world.installFixture(FIXTURE2_ID, "fixture-blocker", FIXTURE2_FILES);
		const restrictedId = "ext-fixture2-no-host";
		await world.installFixture(restrictedId, "restricted-mv2", {
			"manifest.json": json({
				manifest_version: 2,
				name: "Restricted MV2",
				version: "1.0.0",
				permissions: ["tabs"],
				background: { scripts: ["bg.js"] }
			}),
			"bg.js": "self.__ok = true;"
		});
		const { host, state } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		dom = new JSDOM("<!DOCTYPE html><html><head></head><body></body></html>", {
			url: "https://host.example/",
			runScripts: "outside-only"
		});
		world.setDomGlobals(dom.window);
		await host.start();

		const { makeExtMessage } = world.messaging;
		// MV2 with <all_urls> host permission succeeds without MV3-only 'scripting'.
		const allowed = await world.callHost(
			host,
			makeExtMessage(FIXTURE2_ID, "scripting", {
				op: "executeScript",
				options: { target: { tabId: 1 }, funcSource: "() => 1" }
			})
		);
		assert.equal(allowed.ok, true, `MV2 executeScript with <all_urls> should succeed: ${allowed.error}`);
		assert.equal(state.executed.length, 1);

		// MV2 without matching host permission (and without activeTab) is still denied.
		const denied = await world.callHost(
			host,
			makeExtMessage(restrictedId, "scripting", {
				op: "executeScript",
				options: { target: { tabId: 1 }, funcSource: "() => 1" }
			})
		);
		assert.equal(denied.ok, false);
		assert.equal(state.executed.length, 1);
	} finally {
		dom?.window.close();
		world.dispose();
	}
});

// ---------------------------------------------------------------------------
// Fixture 3: MV3 declarative_net_request static ruleset
// ---------------------------------------------------------------------------

const FIXTURE3_ID = "ext-fixture3-dnr";
const FIXTURE3_RULES = [
	{
		id: 1,
		priority: 1,
		action: { type: "block" },
		condition: { urlFilter: "ads.example" }
	},
	{
		id: 2,
		priority: 2,
		action: { type: "redirect", redirect: { url: "https://example.com/redirected" } },
		condition: { urlFilter: "tracker.example" }
	}
];
const FIXTURE3_FILES = {
	"manifest.json": json({
		manifest_version: 3,
		name: "Filter List",
		version: "1.0.0",
		permissions: ["declarativeNetRequest", "declarativeNetRequestWithHostAccess", "storage"],
		host_permissions: ["<all_urls>"],
		background: { service_worker: "sw.js" },
		declarative_net_request: {
			rule_resources: [{ id: "ruleset_1", enabled: true, path: "rules.json" }]
		}
	}),
	"sw.js": "console.log('dnr fixture');\n",
	"rules.json": json(FIXTURE3_RULES)
};

test("fixture3 MV3 DNR: manifest and rules.json parse/store, declarative_net_request preserved", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		const fx = await world.installFixture(FIXTURE3_ID, "filter-list", FIXTURE3_FILES);

		assert.equal(fx.manifest.declarative_net_request.rule_resources[0].id, "ruleset_1");
		assert.equal(fx.manifest.declarative_net_request.rule_resources[0].enabled, true);
		assert.equal(fx.manifest.declarative_net_request.rule_resources[0].path, "rules.json");
		assert.deepEqual(fx.missing, []);

		const rulesText = await world.store.getExtensionFileText(FIXTURE3_ID, "rules.json");
		assert.deepEqual(JSON.parse(rulesText), FIXTURE3_RULES);

		const { host } = world.makeHost([]);
		await host.start();
		assert.ok(host.workers.get(FIXTURE3_ID));
	} finally {
		world.dispose();
	}
});

test("fixture3 MV3 DNR: host.shouldBlockRequest evaluates the static ruleset (block ads.example, redirect tracker)", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		await world.installFixture(FIXTURE3_ID, "filter-list", FIXTURE3_FILES);
		const { host } = world.makeHost([]);
		await host.start();

		assert.equal(typeof host.shouldBlockRequest, "function");
		assert.deepEqual(host.shouldBlockRequest("https://ads.example/banner.js", "script"), { blocked: true });
		assert.deepEqual(host.shouldBlockRequest("https://tracker.example/pixel.gif", "image"), {
			blocked: true,
			redirectUrl: "https://example.com/redirected"
		});
		assert.deepEqual(host.shouldBlockRequest("https://example.com/page", "main_frame"), { blocked: false });
	} finally {
		world.dispose();
	}
});

test("BUG-REPRO fixture3: manifestWarnings must not claim declarative_net_request is unsupported while the host engine honors it", async () => {
	const world = createWorld();
	try {
		const fx = await world.installFixture(FIXTURE3_ID, "filter-list", FIXTURE3_FILES);
		const warnings = world.manifestMod.manifestWarnings(fx.manifest);
		// host.ts loadStaticRequestRules + shouldBlockRequest implement the
		// static-ruleset surface, but manifest.ts still warns that both the
		// `declarativeNetRequest` permission and the
		// `declarative_net_request` key are "not supported".
		assert.ok(
			!warnings.some((w) => /declarative/.test(w) && /not supported/.test(w)),
			`warnings should not claim DNR is unsupported, got ${JSON.stringify(warnings)}`
		);
	} finally {
		world.dispose();
	}
});

// ---------------------------------------------------------------------------
// Fixture 4: MV3 i18n (__MSG__ name, _locales en + ja)
// ---------------------------------------------------------------------------

const FIXTURE4_ID = "ext-fixture4-i18n";
const FIXTURE4_FILES = {
	"manifest.json": json({
		manifest_version: 3,
		name: "__MSG_appName__",
		version: "1.0.0",
		description: "__MSG_appDesc__",
		default_locale: "en",
		permissions: ["storage"]
	}),
	"_locales/en/messages.json": json({
		appName: { message: "Fixture English" },
		appDesc: { message: "English description" }
	}),
	"_locales/ja/messages.json": json({
		appName: { message: "Fixture Japanese" }
	})
};

test("fixture4 MV3 i18n: loader+store keep locales, warnings clean, catalogs resolve en and ja names", async () => {
	const world = createWorld();
	try {
		const fx = await world.installFixture(FIXTURE4_ID, "localized", FIXTURE4_FILES);

		assert.equal(fx.manifest.name, "__MSG_appName__");
		assert.equal(fx.manifest.default_locale, "en");
		assert.deepEqual(fx.missing, []);
		assert.deepEqual(world.manifestMod.manifestWarnings(fx.manifest), []);

		const listed = (await world.store.listExtensionFiles(FIXTURE4_ID)).sort();
		assert.deepEqual(listed, [
			"_locales/en/messages.json",
			"_locales/ja/messages.json",
			"manifest.json"
		]);
		assert.match(
			await world.store.getExtensionFileText(FIXTURE4_ID, "_locales/ja/messages.json"),
			/Fixture Japanese/
		);

		const readText = (path) => world.store.getExtensionFileText(FIXTURE4_ID, path);

		const en = await world.locales.loadExtensionCatalogs(readText, "en", "en");
		assert.equal(
			world.manifestMod.extensionDisplayName(fx.manifest, en.messages, en.uiLanguage),
			"Fixture English"
		);
		assert.equal(en.localize("__MSG_appDesc__"), "English description");

		const ja = await world.locales.loadExtensionCatalogs(readText, "en", "ja");
		assert.equal(
			world.manifestMod.extensionDisplayName(fx.manifest, ja.messages, ja.uiLanguage),
			"Fixture Japanese"
		);
		// Keys missing from ja fall back to the default (en) catalog.
		assert.equal(ja.localize("__MSG_appDesc__"), "English description");
		assert.equal(ja.uiLanguage, "ja");
	} finally {
		world.dispose();
	}
});

test("fixture4 MV3 i18n: host catalog loading prefers the uiLocale (ja) over the default (en)", async () => {
	const world = createWorld({ uiLocale: "ja" });
	try {
		await world.installFixture(FIXTURE4_ID, "localized", FIXTURE4_FILES);
		const { host } = world.makeHost([]);
		await host.start();

		const ext = host.extensions.get(FIXTURE4_ID);
		assert.ok(ext);
		const catalogs = await host.loadI18nCatalogs(ext);
		assert.ok(catalogs, "host should load i18n catalogs for the extension");
		assert.equal(catalogs.uiLanguage, "ja");
		assert.equal(catalogs.messages.appname.message, "Fixture Japanese");
		assert.equal(catalogs.messages.appdesc.message, "English description");
	} finally {
		world.dispose();
	}
});

// ---------------------------------------------------------------------------
// Fixture 5: MV3 ESM service worker (top-level await + dynamic import)
// ---------------------------------------------------------------------------

const FIXTURE5_ID = "ext-fixture5-esm";
const FIXTURE5_CHUNK = "export const chunkValue = 99;\n";
const FIXTURE5_FILES = {
	"manifest.json": json({
		manifest_version: 3,
		name: "ESM Worker",
		version: "1.0.0",
		permissions: ["storage"],
		background: { service_worker: "sw.js", type: "module" }
	}),
	"sw.js": [
		"import { chunkValue } from './chunk.js';",
		"const mod = await import('./chunk.js');",
		"globalThis.__fixtureChunk = mod.chunkValue ?? chunkValue;",
		""
	].join("\n"),
	"chunk.js": FIXTURE5_CHUNK
};

test("fixture5 MV3 ESM SW: top-level await + dynamic import('./chunk.js') yields a module worker with rewritten specifiers", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		const fx = await world.installFixture(FIXTURE5_ID, "esm-worker", FIXTURE5_FILES);
		assert.deepEqual(fx.missing, []);

		const runtimeCalls = [];
		const extRecord = {
			id: FIXTURE5_ID,
			name: fx.manifest.name,
			version: fx.manifest.version,
			manifest: fx.manifest,
			getFileText: (extId, path) => world.store.getExtensionFileText(extId, path)
		};
		const runtime = {
			onMessage(extId, msg, reply) {
				runtimeCalls.push({ extId, msg });
				if (typeof reply === "function") reply({ ok: true });
			}
		};

		const handle = await world.bgWorkerMod.startBackgroundWorker(extRecord, runtime);
		try {
			assert.ok(handle, "startBackgroundWorker should resolve a handle");
			assert.equal(handle.extId, FIXTURE5_ID);

			assert.equal(world.workerInstances.length, 1);
			const worker = world.workerInstances[0];
			assert.deepEqual(
				worker.options,
				{ type: "module" },
				"ESM service workers (top-level await + dynamic import) must start as module workers"
			);

			const entryText = await worker.blobPromise;
			assert.match(entryText, /^import "blob:fake\/\d+";/, "entry should import the shim first");
			assert.match(entryText, /await import\(/, "top-level await dynamic import must be preserved");
			assert.ok(
				!entryText.includes("./chunk.js"),
				`raw ./chunk.js specifiers must be rewritten to blob URLs, got:\n${entryText}`
			);
			const chunkUrls = [...entryText.matchAll(/"(blob:fake\/\d+)"/g)].map((m) => m[1]);
			const chunkUrl = chunkUrls.find((url) => entryText.includes(`await import(${JSON.stringify(url)})`));
			assert.ok(chunkUrl, `dynamic import should target a chunk blob URL, got:\n${entryText}`);
			// Dependency blobs carry the sourceURL footer appended by the builder.
			assert.match(await world.blobRegistry.get(chunkUrl).text(), /^export const chunkValue = 99;/);
			assert.match(entryText, /from "blob:fake\/\d+"/, "static chunk import should also be rewritten");
		} finally {
			handle?.terminate();
		}
	} finally {
		world.dispose();
	}
});

test("fixture6 MV3: dynamic DNR rules, session setAccessLevel, contextMenus, windows, tabs.getCurrent, and compat namespaces work end-to-end", async () => {
	const world = createWorld({ workerMode: "evaluate" });
	const extId = "ext-fixture6-compat";
	try {
		await world.installFixture(extId, "compat-ext", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Compat Extension",
				version: "1.0.0",
				permissions: ["storage", "tabs", "declarativeNetRequest", "contextMenus", "notifications", "webNavigation"],
				host_permissions: ["https://example.com/*"],
				background: { service_worker: "sw.js" }
			}),
			"sw.js": `
				var tgEvents = [];
				chrome.tabGroups.onCreated.addListener((g) => tgEvents.push({ name: "created", id: g && g.id, title: g && g.title }));
				chrome.tabGroups.onUpdated.addListener((g) => tgEvents.push({ name: "updated", id: g && g.id, title: g && g.title }));
				chrome.tabGroups.onRemoved.addListener((g) => tgEvents.push({ name: "removed", id: g && g.id, title: g && g.title }));
				chrome.tabGroups.onMoved.addListener((g) => tgEvents.push({ name: "moved", id: g && g.id, title: g && g.title }));
				chrome.runtime.onMessage.addListener(async (msg) => {
					if (msg && msg.op === "probe") {
						await chrome.declarativeNetRequest.updateDynamicRules({
							addRules: [{ id: 9, priority: 1, action: { type: "block" }, condition: { urlFilter: "tracker.bad" } }]
						});
						const dyn = await chrome.declarativeNetRequest.getDynamicRules();
						await chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" });
						await chrome.storage.session.set({ tok: "abc" });
						const menuId = await chrome.contextMenus.create({ id: "m1", title: "Inspect", contexts: ["page"] });
						const wins = await chrome.windows.getAll({ populate: true });
						const selfInfo = await chrome.management.getSelf();
						const groups = await chrome.tabGroups.query({});
						let tgGetErr = "";
						try { await chrome.tabGroups.get(9999); } catch (e) { tgGetErr = String((e && e.message) || e); }
						const tgUpdated = await chrome.tabGroups.update(7, { title: "Work", color: "red", collapsed: true });
						const tgMoved = await chrome.tabGroups.move(7, { index: -1 });
						let tgMoveErr = "";
						try { await chrome.tabGroups.move(9999, { index: 0 }); } catch (e) { tgMoveErr = String((e && e.message) || e); }
						const idleState = await chrome.idle.queryState(60);
						const top = await chrome.topSites.get();
						const cpu = await chrome.system.cpu.getInfo();
						const notifId = await chrome.notifications.create("n1", { title: "Hi", message: "Body" });
						return {
							dynCount: dyn.length,
							menuId,
							winCount: wins.length,
							tabCount: wins[0] && Array.isArray(wins[0].tabs) ? wins[0].tabs.length : 0,
							selfId: selfInfo.id,
							groupsLen: groups.length,
							tgGetErr,
							tgUpdatedTitle: tgUpdated && tgUpdated.title,
							tgUpdatedColor: tgUpdated && tgUpdated.color,
							tgUpdatedCollapsed: tgUpdated && tgUpdated.collapsed,
							tgMovedId: tgMoved && tgMoved.id,
							tgMoveErr,
							tgEvents: tgEvents,
							idleState,
							topLen: top.length,
							cpus: cpu.numOfProcessors,
							notifId
						};
					}
				});
			`
		});
		const shownNotifs = [];
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		host.callbacks.showNotification = (id, details) => shownNotifs.push({ id, details });
		let sampleGroup = { id: 7, windowId: 1, title: "", color: "blue", collapsed: false };
		host.callbacks.queryTabGroups = async (info = {}) => (info.color === "red" ? [] : [{ ...sampleGroup }]);
		host.callbacks.getTabGroup = async (id) => {
			if (id !== 7) throw new Error(`No tab group with id: ${id}.`);
			return { ...sampleGroup };
		};
		host.callbacks.updateTabGroup = async (id, props = {}) => {
			if (id !== 7) throw new Error(`No tab group with id: ${id}.`);
			sampleGroup = {
				...sampleGroup,
				title: typeof props.title === "string" ? props.title : sampleGroup.title,
				color: typeof props.color === "string" ? props.color : sampleGroup.color,
				collapsed: typeof props.collapsed === "boolean" ? props.collapsed : sampleGroup.collapsed
			};
			return { ...sampleGroup };
		};
		const movedGroups = [];
		host.callbacks.moveTabGroup = async (id, props = {}) => {
			if (id !== 7) throw new Error(`No tab group with id: ${id}.`);
			movedGroups.push({ id, index: props.index });
			return { ...sampleGroup };
		};
		await host.start();
		for (const name of ["created", "updated", "removed", "moved"]) {
			host.broadcastTabGroupsEvent({ name, group: { id: 9, windowId: 1, title: "X", color: "red", collapsed: false } });
		}
		await settle();
		await settle();

		const { makeExtMessage } = world.messaging;
		const resp = await world.callHost(host, makeExtMessage(extId, "runtime-message", { op: "probe" }));
		assert.equal(resp.ok, true, `probe should succeed: ${resp.error}`);
		assert.equal(resp.payload.dynCount, 1);
		assert.equal(resp.payload.menuId, "m1");
		assert.equal(resp.payload.winCount, 1);
		assert.equal(resp.payload.tabCount, 1);
		assert.equal(resp.payload.selfId, extId);
		assert.equal(resp.payload.groupsLen, 1);
		assert.match(resp.payload.tgGetErr, /No tab group with id: 9999/);
		assert.equal(resp.payload.tgUpdatedTitle, "Work");
		assert.equal(resp.payload.tgUpdatedColor, "red");
		assert.equal(resp.payload.tgUpdatedCollapsed, true);
		assert.equal(resp.payload.tgMovedId, 7);
		assert.deepEqual(movedGroups, [{ id: 7, index: -1 }]);
		assert.match(resp.payload.tgMoveErr, /No tab group with id: 9999/);
		assert.deepEqual(resp.payload.tgEvents, [
			{ name: "created", id: 9, title: "X" },
			{ name: "updated", id: 9, title: "X" },
			{ name: "removed", id: 9, title: "X" },
			{ name: "moved", id: 9, title: "X" }
		]);
		assert.equal(resp.payload.idleState, "active");
		assert.equal(resp.payload.topLen, 0);
		assert.ok(resp.payload.cpus >= 1);
		assert.equal(resp.payload.notifId, "n1");
		assert.equal(shownNotifs.length, 1);

		// Dynamic DNR rule set from worker is enforced synchronously by host.
		assert.equal(host.shouldBlockRequest("https://tracker.bad/pixel.js").blocked, true);
		assert.equal(host.shouldBlockRequest("https://example.com/ok").blocked, false);

		// Context menu item registered in host registry.
		assert.ok(host.getContextMenus().some((item) => item.extId === extId && item.id === "m1"));

		// Content script can now read session storage after TRUSTED_AND_UNTRUSTED_CONTEXTS!
		const sessionResp = await new Promise((resolve) => {
			host.handleExtMessage(
				makeExtMessage(extId, "storage", { area: "session", op: "get", keys: "tok" }),
				resolve,
				undefined,
				{ fallbackExtId: extId, fromRegisteredFrame: true }
			);
		});
		assert.equal(sessionResp.ok, true);
		assert.equal(sessionResp.payload.tok, "abc");

		// tabs.getCurrent resolves the sender's tab.
		const curResp = await new Promise((resolve) => {
			host.handleExtMessage(
				makeExtMessage(extId, "tabs", { op: "getCurrent" }),
				resolve,
				undefined,
				{ fallbackExtId: extId, fromRegisteredFrame: true, senderHint: { tabId: 1, url: "https://example.com/page", frameId: 0 } }
			);
		});
		assert.equal(curResp.ok, true);
		assert.equal(curResp.payload.id, 1);

		// Key-derived extension IDs are deterministic 32-char Chrome a..p IDs.
		const derived1 = await world.manifestMod.deriveExtensionIdFromKey("MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A");
		const derived2 = await world.manifestMod.deriveExtensionIdFromKey("MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A");
		assert.equal(derived1, derived2);
		assert.match(derived1, /^[a-p]{32}$/);
	} finally {
		world.dispose();
	}
});

test("fixture7 sidePanel: per-tab options, open validation, openPanelOnActionClick gate", async () => {
	const world = createWorld({ workerMode: "evaluate" });
	try {
		const extId = await world.installFixture("ext-sidepanel", "sidepanel", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Panel Ext",
				version: "1.0.0",
				permissions: ["sidePanel"],
				background: { service_worker: "sw.js" },
				action: { default_title: "Panel" },
				side_panel: { default_path: "panel.html" }
			}),
			"sw.js": [
				"chrome.action.onClicked.addListener(function () {",
				"  globalThis.__spClicks = (globalThis.__spClicks || 0) + 1;",
				"});",
				"chrome.runtime.onMessage.addListener(async function (msg) {",
				"  if (msg && msg.op === 'lang-probe') {",
				"    var byId = await chrome.tabs.detectLanguage(4);",
				"    var active = await chrome.tabs.detectLanguage();",
				"    return { byId: byId, active: active };",
				"  }",
				"});",
				""
			].join("\n"),
			"panel.html": "<!DOCTYPE html><html><head><title>Panel</title></head><body>panel</body></html>"
		});
		const extKey = extId.id ?? extId;
		const { host } = world.makeHost([
			{ id: 3, url: "https://example.com/a", active: true },
			{ id: 4, url: "https://example.com/b", active: false }
		]);
		const opened = [];
		host.callbacks.openSidePanel = (id, tabId) => opened.push({ id, tabId });
		const langCalls = [];
		host.callbacks.detectLanguageInTab = async (tabId) => {
			langCalls.push(tabId);
			return { isReliable: true, languages: [{ language: "ja", percentage: 92 }] };
		};
		await host.start();
		const worker = world.workerInstances[0];
		assert.equal(worker.bootError, null, `worker boot failed: ${worker.bootError?.stack ?? worker.bootError}`);

		const { makeExtMessage } = world.messaging;
		const call = (payload) => world.callHost(host, makeExtMessage(extKey, "side-panel", payload));

		let resp = await call({ op: "setOptions", options: { path: "alt.html", tabId: 3 } });
		assert.equal(resp.ok, true, JSON.stringify(resp));
		resp = await call({ op: "getOptions", options: { tabId: 3 } });
		assert.equal(resp.payload.path, "alt.html");
		resp = await call({ op: "getOptions", options: {} });
		assert.equal(resp.payload.path, "panel.html", "global options fall back to the manifest path");
		assert.equal(resp.payload.enabled, true);

		resp = await call({ op: "setOptions", options: { enabled: false, tabId: 3 } });
		assert.equal(resp.ok, true);
		resp = await call({ op: "open", options: { tabId: 3 } });
		assert.equal(resp.ok, false);
		assert.match(resp.error, /no side panel is available/);
		assert.equal(opened.length, 0);

		resp = await call({ op: "open", options: { tabId: 4 } });
		assert.equal(resp.ok, true, JSON.stringify(resp));
		assert.deepEqual(opened, [{ id: extKey, tabId: 4 }]);

		resp = await call({ op: "open", options: { tabId: "x" } });
		assert.equal(resp.ok, false);
		assert.match(resp.error, /tabId must be a number/);

		assert.deepEqual(host.extensionSidePanelFor(extKey, 3), { path: "alt.html", enabled: false });
		assert.deepEqual(host.extensionSidePanelFor(extKey, 4), { path: "panel.html", enabled: true });

		// openPanelOnActionClick suppresses action.onClicked and opens the panel.
		resp = await call({ op: "setPanelBehavior", options: { openPanelOnActionClick: true } });
		assert.equal(resp.ok, true);
		const gated = await host.dispatchActionClicked(extKey, { id: 4, url: "https://example.com/b", active: false });
		assert.equal(gated, true);
		assert.equal(opened.length, 2);
		assert.deepEqual(opened[1], { id: extKey, tabId: 4 });
		assert.equal(worker.vmSandbox.__spClicks, undefined, "onClicked suppressed by the panel gate");

		resp = await call({ op: "setPanelBehavior", options: { openPanelOnActionClick: false } });
		assert.equal(resp.ok, true);
		const delivered = await host.dispatchActionClicked(extKey, { id: 4, url: "https://example.com/b", active: false });
		assert.equal(delivered, true);
		await waitFor(() => worker.vmSandbox.__spClicks === 1, "onClicked fires when the gate is off");

		const langResp = await world.callHost(host, makeExtMessage(extKey, "runtime-message", { op: "lang-probe" }));
		assert.equal(langResp.ok, true, JSON.stringify(langResp));
		assert.deepEqual(langCalls, [4, undefined]);
		assert.equal(langResp.payload.byId.languages[0].language, "ja");
		assert.equal(langResp.payload.active.languages[0].language, "ja");
	} finally {
		world.dispose();
	}
});

test("fixture8 detectLanguage: content-script sampling detects Japanese from page text and i18n argument text", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		const extId = "ext-detect-language";
		await world.installFixture(extId, "detect-language", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Lang Detector",
				version: "1.0.0",
				permissions: ["tabs"],
				content_scripts: [
					{
						matches: ["https://example.com/*"],
						js: ["./content.js"],
						run_at: "document_idle"
					}
				]
			}),
			"content.js": [
				"chrome.i18n.detectLanguage().then(function (r) { document.body.setAttribute('data-detect-tabs', JSON.stringify(r)); });",
				"chrome.i18n.detectLanguage('これは日本語のテキストです。これは日本語の文章です。日本語を検出します。').then(function (r) { document.body.setAttribute('data-detect-i18n', JSON.stringify(r)); });",
				""
			].join("\n")
		});
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();
		const jaText = "これは日本語のページです。日本語の文章がここにあります。".repeat(4);
		const dom = new JSDOM(`<!DOCTYPE html><html><head></head><body><p>${jaText}</p></body></html>`, {
			url: "https://example.com/page",
			runScripts: "dangerously"
		});
		await host.applyContentScripts({
			url: "https://example.com/page",
			frameWindow: dom.window,
			frameDocument: dom.window.document
		});
		await waitFor(
			() => dom.window.document.body.getAttribute("data-detect-tabs"),
			"tabs.detectLanguage result stamped on body"
		);
		const tabsResult = JSON.parse(dom.window.document.body.getAttribute("data-detect-tabs"));
		assert.equal(tabsResult.languages[0].language, "ja");
		assert.equal(tabsResult.isReliable, true);
		await waitFor(
			() => dom.window.document.body.getAttribute("data-detect-i18n"),
			"i18n.detectLanguage result stamped on body"
		);
		const i18nResult = JSON.parse(dom.window.document.body.getAttribute("data-detect-i18n"));
		assert.equal(i18nResult.languages[0].language, "ja");
		dom.window.close();
	} finally {
		world.dispose();
	}
});

// ---------------------------------------------------------------------------
// Live network interception + virtual CDP + isolated worlds
// ---------------------------------------------------------------------------

test("webRequest live blocking: a registered MV3 listener cancels through host.handleLiveWebRequest", async () => {
	const world = createWorld({ workerMode: "evaluate" });
	try {
		await world.installFixture("ext-webreq", "webreq", {
			"manifest.json": json({
				manifest_version: 3,
				name: "WebRequest Blocker",
				version: "1.0.0",
				permissions: ["webRequest"],
				background: { service_worker: "sw.js" }
			}),
			"sw.js": [
				"chrome.webRequest.onBeforeRequest.addListener(function (details) {",
				"  if (details.url.indexOf('ads.example') !== -1) return { cancel: true };",
				"  return {};",
				"}, { urls: ['*://*.example/*'] }, ['blocking']);",
				""
			].join("\n")
		});
		const { host } = world.makeHost([]);
		await host.start();

		const decision = await waitFor(
			async () => {
				const d = await host.handleLiveWebRequest(
					{ url: "https://ads.example/banner.js", method: "GET", resourceType: "script" },
					"onBeforeRequest"
				);
				return d?.cancel ? d : null;
			},
			"webRequest listener cancels ads.example"
		);
		assert.equal(decision.cancel, true);
		assert.deepEqual(
			await host.handleLiveWebRequest(
				{ url: "https://www.example.com/ok.js", method: "GET", resourceType: "script" },
				"onBeforeRequest"
			),
			{},
			"non-matching listener result yields no decision"
		);
		assert.deepEqual(
			await host.handleLiveWebRequest(
				{ url: "https://unrelated.test/x.js", method: "GET" },
				"onBeforeRequest"
			),
			{},
			"filter miss never reaches the listener"
		);
	} finally {
		world.dispose();
	}
});

test("chrome.debugger: attach + Runtime/DOM/Page commands over the virtual CDP router", async () => {
	const world = createWorld({ workerMode: "evaluate" });
	try {
		await world.installFixture("ext-dbg", "dbg", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Debugger Fixture",
				version: "1.0.0",
				permissions: ["debugger"],
				background: { service_worker: "sw.js" }
			}),
			"sw.js": ""
		});
		const { host, callbacks } = world.makeHost([{ id: 7, url: "https://example.com/page", active: true }]);
		const dom = new JSDOM("<!DOCTYPE html><html><head></head><body><div id=\"app\">Hi</div></body></html>", {
			url: "https://example.com/page",
			runScripts: "dangerously"
		});
		const ids = new WeakMap();
		const byId = new Map();
		let nextId = 1;
		callbacks.debuggerTargetForTab = (tabId) => tabId === 7 ? {
			targetId: String(tabId),
			url: () => "https://example.com/page",
			title: () => "Page",
			evaluateMain: (expr) => dom.window.eval(expr),
			evaluateIsolated: async (expr) => dom.window.eval(expr),
			documentRoot: () => dom.window.document.documentElement,
			nodeIdFor: (node) => {
				if (!ids.has(node)) { const id = nextId++; ids.set(node, id); byId.set(id, node); }
				return ids.get(node);
			},
			nodeForId: (id) => byId.get(id) ?? null,
			navigate: (url) => { dom.__sfNav = url; },
			reload: () => { dom.__sfReload = true; },
			layoutMetrics: () => ({ contentWidth: 800, contentHeight: 1200, viewportWidth: 800, viewportHeight: 600 }),
			networkEntries: () => [],
			consoleEntries: () => []
		} : null;
		await host.start();

		const call = (kind, payload) => world.callHost(
			host,
			{ kind, id: `t-${kind}`, extId: "ext-dbg", payload },
			null,
			{ fallbackExtId: "ext-dbg" }
		);

		const attached = await call("debugger-attach", { target: { tabId: 7 } });
		assert.equal(attached.ok, true, JSON.stringify(attached));

		const targets = await call("debugger-getTargets", {});
		assert.equal(Array.isArray(targets.result), true, JSON.stringify(targets));
		assert.equal(targets.result.length, 1);
		assert.equal(targets.result[0].tabId, 7);

		const evaluated = await call("debugger-command", {
			target: { tabId: 7 },
			method: "Runtime.evaluate",
			params: { expression: "1 + 1", returnByValue: true }
		});
		assert.equal(evaluated.result?.result?.value, 2, JSON.stringify(evaluated));

		const docReply = await call("debugger-command", {
			target: { tabId: 7 },
			method: "DOM.getDocument",
			params: { depth: 4 }
		});
		const rootId = docReply.result?.root?.nodeId;
		assert.equal(typeof rootId, "number", JSON.stringify(docReply));

		const queried = await call("debugger-command", {
			target: { tabId: 7 },
			method: "DOM.querySelector",
			params: { nodeId: rootId, selector: "#app" }
		});
		assert.ok(queried.result?.nodeId > 0, JSON.stringify(queried));

		const html = await call("debugger-command", {
			target: { tabId: 7 },
			method: "DOM.getOuterHTML",
			params: { nodeId: queried.result.nodeId }
		});
		assert.match(html.result?.outerHTML ?? "", /Hi/);

		const nav = await call("debugger-command", {
			target: { tabId: 7 },
			method: "Page.navigate",
			params: { url: "https://example.com/next" }
		});
		assert.equal(nav.result?.frameId, "sf-main", JSON.stringify(nav));
		assert.equal(dom.__sfNav, "https://example.com/next");

		const detached = await call("debugger-detach", { target: { tabId: 7 } });
		assert.equal(detached.ok, true);
		const afterDetach = await call("debugger-command", {
			target: { tabId: 7 },
			method: "Runtime.evaluate",
			params: { expression: "1" }
		});
		assert.match(String(afterDetach.error ?? ""), /not attached/);
		dom.window.close();
	} finally {
		world.dispose();
	}
});

test("isolated world content scripts: extension globals stay out of the page, DOM effects apply", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		await world.installFixture("ext-iso", "iso", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Isolated Probe",
				version: "1.0.0",
				permissions: ["storage"],
				content_scripts: [
					{
						matches: ["https://example.com/*"],
						js: ["content.js"],
						run_at: "document_idle"
					}
				]
			}),
			"content.js": [
				"window.__isoProbe = 41;",
				"document.body.setAttribute('data-iso-ran', 'yes');",
				"var el = document.createElement('p');",
				"el.id = 'from-iso';",
				"document.body.appendChild(el);",
				""
			].join("\n")
		});
		const { host } = world.makeHost([{ id: 1, url: "https://example.com/page", active: true }]);
		await host.start();

		const dom = new JSDOM("<!DOCTYPE html><html><head></head><body><p>hi</p></body></html>", {
			url: "https://example.com/page",
			runScripts: "dangerously"
		});
		await host.applyContentScripts({
			url: "https://example.com/page",
			frameWindow: dom.window,
			frameDocument: dom.window.document
		});
		assert.equal(dom.window.__isoProbe, undefined, "extension global must not leak into the page window");
		assert.equal(dom.window.document.body.getAttribute("data-iso-ran"), "yes", "content script ran against the host DOM");
		assert.ok(dom.window.document.querySelector("#from-iso"), "created element is in the host document");
		dom.window.close();
	} finally {
		world.dispose();
	}
});

// ---------------------------------------------------------------------------
// tabCapture / desktopCapture stream ids + connectNative emulation
// ---------------------------------------------------------------------------

test("tabCapture.getMediaStreamId + desktopCapture.chooseDesktopMedia mint decodable stream ids (permission-gated)", async () => {
	const world = createWorld({ workerMode: "loaded" });
	try {
		await world.installFixture("ext-capture", "capture", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Capture Fixture",
				version: "1.0.0",
				permissions: ["activeTab"],
				background: { service_worker: "sw.js" }
			}),
			"sw.js": ""
		});
		const { host } = world.makeHost([
			{ id: 7, url: "https://example.com/page", active: true },
			{ id: 8, url: "https://other.example/page", active: false }
		]);
		await host.start();
		const { decodeMediaStreamId } = await import("./mediaCapture.ts");
		const call = (kind, payload) => world.callHost(
			host,
			{ kind, id: `t-${kind}`, extId: "ext-capture", payload },
			null,
			{ fallbackExtId: "ext-capture" }
		);

		const minted = await call("tabCapture-getMediaStreamId", { tabId: 7 });
		assert.equal(typeof minted.result, "string", JSON.stringify(minted));
		assert.deepEqual(
			(() => { const d = decodeMediaStreamId(minted.result); return d && { tabId: d.tabId, kind: d.kind }; })(),
			{ tabId: 7, kind: "tab" }
		);

		const denied = await call("tabCapture-getMediaStreamId", { tabId: 8 });
		assert.match(String(denied.error ?? ""), /tabCapture requires/, JSON.stringify(denied));

		const chosen = await call("desktopCapture-choose", { sources: ["tab"], tabId: 7 });
		assert.equal(chosen.result?.streamId?.startsWith("sfmc1."), true, JSON.stringify(chosen));
		assert.equal(decodeMediaStreamId(chosen.result.streamId)?.tabId, 7);

		const captured = await call("tabCapture-capture", {});
		assert.equal(captured.result?.streamId?.startsWith("sfmc1."), true, JSON.stringify(captured));
		assert.equal(decodeMediaStreamId(captured.result.streamId)?.tabId, 7, "capture() defaults to the active tab");
	} finally {
		world.dispose();
	}
});

test("connectNative to an unregistered host disconnects the port with the Chrome-style error", async () => {
	const world = createWorld({ workerMode: "evaluate" });
	try {
		await world.installFixture("ext-native-miss", "native-miss", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Native Miss",
				version: "1.0.0",
				permissions: [],
				background: { service_worker: "sw.js" }
			}),
			"sw.js": [
				"var __port = chrome.runtime.connectNative('com.unknown.host');",
				"globalThis.__disc = '';",
				"__port.onDisconnect.addListener(function () { globalThis.__disc = 'yes'; });",
				""
			].join("\n")
		});
		const { host } = world.makeHost([]);
		await host.start();
		const sandbox = world.workerInstances[0]?.vmSandbox;
		assert.ok(sandbox, "evaluate-mode worker sandbox available");
		await waitFor(() => sandbox.__disc === "yes" && sandbox, "connectNative disconnect fired for unknown host");
	} finally {
		world.dispose();
	}
});

test("connectNative echoes through a registered WebSocket daemon bridge", async () => {
	const world = createWorld({ workerMode: "evaluate" });
	try {
		await world.installFixture("ext-native-echo", "native-echo", {
			"manifest.json": json({
				manifest_version: 3,
				name: "Native Echo",
				version: "1.0.0",
				permissions: [],
				background: { service_worker: "sw.js" }
			}),
			"sw.js": [
				"var __port = chrome.runtime.connectNative('com.echo.host');",
				"__port.onMessage.addListener(function (msg) { globalThis.__reply = JSON.stringify(msg); });",
				"__port.postMessage({ hello: 1 });",
				""
			].join("\n")
		});
		const { host, callbacks } = world.makeHost([]);
		class FakeSocket {
			constructor() {
				this.sent = [];
				queueMicrotask(() => this.onopen?.());
			}
			send(data) {
				this.sent.push(data);
				const parsed = JSON.parse(data);
				queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ echo: parsed }) }));
			}
			close() {}
		}
		callbacks.nativeHostRegistry = () => [
			{ application: "com.echo.host", wsUrl: "ws://127.0.0.1:9/echo" }
		];
		callbacks.nativeWebSocketFactory = () => new FakeSocket();
		await host.start();
		const sandbox = world.workerInstances[0]?.vmSandbox;
		assert.ok(sandbox, "evaluate-mode worker sandbox available");
		const reply = await waitFor(
			() => (typeof sandbox.__reply === "string" && sandbox.__reply.includes("hello") ? sandbox.__reply : null),
			"native echo reply reached the extension port"
		);
		assert.match(reply, /echo/);
	} finally {
		world.dispose();
	}
});
