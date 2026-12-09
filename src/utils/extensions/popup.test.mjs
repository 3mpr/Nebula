import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { JSDOM } from "jsdom";

// popup.ts reads files through store.ts, which refuses to touch its
// backend when IndexedDB is missing. As in store.test.mjs, transpile the
// modules to CommonJS and hand them an in-memory fake localforage; the
// popup pipeline also uses the global DOMParser / document, which jsdom
// provides here.
if (globalThis.indexedDB == null) globalThis.indexedDB = {};

const jsdom = new JSDOM("<!DOCTYPE html><html><head></head><body></body></html>", {
    url: "https://example.com/",
    runScripts: "dangerously"
});
globalThis.DOMParser = jsdom.window.DOMParser;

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

function loadModule(entryPath, fakeLocalForage) {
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
                const found = candidates.find(
                    (candidate) => existsSync(candidate) && isFile(candidate)
                );
                return found ? load(found) : {};
            }
            throw new Error(`Unexpected dependency ${name} required by ${absPath}`);
        };
        new Function("module", "exports", "require", compiled)(mod, mod.exports, localRequire);
        return mod.exports;
    };
    return load(entryPath);
}

const here = dirname(fileURLToPath(import.meta.url));

// A fresh fake backend per harness: the store used to seed files and the
// store inside popup.ts share that one backend (separate module
// instances, same fake localforage), so saves are visible to the popup.
function makeHarness() {
    const fake = createFakeLocalForage();
    const store = loadModule(join(here, "store.ts"), fake);
    const popup = loadModule(join(here, "popup.ts"), fake);
    return { store, popup, fake };
}

const makeExt = (overrides = {}) => ({
    id: "ext-alpha",
    name: "Alpha Extension",
    version: "1.2.3",
    description: "Fixture extension",
    manifest: {
        manifest_version: 3,
        name: "Alpha Extension",
        version: "1.2.3",
        action: { default_popup: "popup.html", default_title: "Alpha popup" }
    },
    enabled: true,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides
});

const textFile = (text, type = "text/html") => new Blob([text], { type });

const POPUP_HTML =
    "<!DOCTYPE html><html><head><title>Hi</title>" +
    '<link rel="stylesheet" href="style.css"></head>' +
    '<body><h1>Hi</h1><script src="popup.js"></script></body></html>';
const POPUP_JS = "window.__popupScriptRan = true; console.log('popup js');";
const POPUP_CSS = "h1 { color: blue; }";

async function savePopupExt(store, ext = makeExt()) {
    await store.saveExtension(
        ext,
        new Map([
            ["popup.html", textFile(POPUP_HTML)],
            ["popup.js", textFile(POPUP_JS, "text/javascript")],
            ["style.css", textFile(POPUP_CSS, "text/css")]
        ])
    );
    return ext;
}

test("resolveLocalRef resolves relative, root-absolute, and clamped references", async () => {
    const { popup } = makeHarness();
    const { resolveLocalRef } = popup;
    assert.equal(typeof resolveLocalRef, "function");
    assert.equal(resolveLocalRef("", "popup.js"), "popup.js");
    assert.equal(resolveLocalRef("pages", "./popup.js"), "pages/popup.js");
    assert.equal(resolveLocalRef("pages/sub", "../shared.js"), "pages/shared.js");
    assert.equal(resolveLocalRef("pages", "/root.js"), "root.js");
    assert.equal(resolveLocalRef("a/b", "../../x.js"), "x.js");
    // '..' past the root is clamped, not an error.
    assert.equal(resolveLocalRef("", "../x.js"), "x.js");
    assert.equal(resolveLocalRef("pages", "..\\shared.js"), "shared.js");
    assert.equal(resolveLocalRef("pages", "sub\\deep.js"), "pages/sub/deep.js");
    // Query/fragment are stripped for lookup; percent-escapes decode.
    assert.equal(resolveLocalRef("", "app.js?v=2#top"), "app.js");
    assert.equal(resolveLocalRef("", "hello%20world.js"), "hello world.js");
    assert.equal(resolveLocalRef("dir", "a/./b.js"), "dir/a/b.js");
});

test("resolveLocalRef returns null for references that must be left alone", async () => {
    const { popup } = makeHarness();
    const { resolveLocalRef } = popup;
    for (const ref of [
        "",
        "   ",
        "https://example.com/x.js",
        "http://example.com/x.js",
        "//cdn.example.com/x.js",
        "data:text/javascript,alert(1)",
        "blob:https://example.com/1234",
        "chrome-extension://abcdefgh/x.js",
        "/"
    ]) {
        assert.equal(resolveLocalRef("pages", ref), null, JSON.stringify(ref));
    }
    // A bare './' from the package root names no file either.
    assert.equal(resolveLocalRef("", "./"), null);
    assert.equal(resolveLocalRef("pages", null), null);
    assert.equal(resolveLocalRef("pages", undefined), null);
});

test("extensionActionPopupDetailed reports no-popup when none is declared (or override clears it)", async () => {
    const { store, popup } = makeHarness();
    const noPopup = makeExt({
        manifest: { manifest_version: 3, name: "Alpha Extension", version: "1.2.3" }
    });
    await store.saveExtension(noPopup, new Map());
    assert.deepEqual(await popup.extensionActionPopupDetailed(noPopup), { status: "no-popup" });

    const withPopup = await savePopupExt(store);
    assert.deepEqual(await popup.extensionActionPopupDetailed(withPopup, { popupOverride: "" }), {
        status: "no-popup"
    });
    assert.deepEqual(await popup.extensionActionPopupDetailed(null), { status: "no-popup" });
});

test("extensionActionPopupDetailed reports missing-file with the normalized path", async () => {
    const { store, popup } = makeHarness();
    const ext = await savePopupExt(store);
    const missing = makeExt({
        manifest: {
            manifest_version: 3,
            name: "Alpha Extension",
            version: "1.2.3",
            action: { default_popup: "no/such/popup.html" }
        }
    });
    await store.saveExtension(missing, new Map([["other.js", textFile("x")]]));
    assert.deepEqual(await popup.extensionActionPopupDetailed(missing), {
        status: "missing-file",
        path: "no/such/popup.html"
    });
    assert.ok(ext);
});

test("extensionActionPopupDetailed reports empty for a whitespace-only popup file", async () => {
    const { store, popup } = makeHarness();
    const ext = makeExt();
    await store.saveExtension(ext, new Map([["popup.html", textFile("  \n\t  ")]]));
    assert.deepEqual(await popup.extensionActionPopupDetailed(ext), { status: "empty" });
});

test("extensionActionPopupDetailed inlines local script and stylesheet into a doctype document", async () => {
    const { store, popup } = makeHarness();
    const ext = await savePopupExt(store);
    const result = await popup.extensionActionPopupDetailed(ext);
    assert.equal(result.status, "ok");
    assert.equal(result.title, "Alpha popup");
    assert.ok(result.html.startsWith("<!DOCTYPE html>"), result.html.slice(0, 80));
    // The local script body is inlined and its src reference is gone.
    assert.ok(result.html.includes(POPUP_JS), "inlined popup.js body should be present");
    assert.ok(!result.html.includes('src="popup.js"'));
    // The stylesheet is inlined as a <style> and the <link> is gone.
    assert.ok(result.html.includes(POPUP_CSS));
    assert.ok(!result.html.includes('href="style.css"'));
    assert.ok(result.html.includes("<h1>Hi</h1>"));
});

test("renderExtensionPopup renders a srcdoc iframe with the CSP meta first in head", async () => {
    const { store, popup } = makeHarness();
    const ext = await savePopupExt(store);
    const document = jsdom.window.document;
    const container = document.createElement("div");
    document.body.appendChild(container);

    const rendered = await popup.renderExtensionPopup(container, ext);
    assert.equal(rendered, true);

    const iframe = container.querySelector("iframe");
    assert.ok(iframe, "an iframe should be appended to the container");
    assert.ok((iframe.getAttribute("sandbox") ?? "").includes("allow-scripts"));

    const srcdoc = iframe.getAttribute("srcdoc") ?? iframe.srcdoc ?? "";
    assert.ok(srcdoc.startsWith("<!DOCTYPE html>"), srcdoc.slice(0, 80));
    assert.ok(srcdoc.includes("default-src 'none'"), "popup CSP should be present");
    assert.ok(srcdoc.includes(POPUP_JS), "inlined popup.js body should be present");

    // The CSP meta is the first element inside <head>, ahead of the
    // injected chrome.* shim script and the page's own content.
    const headOpen = srcdoc.indexOf("<head");
    assert.notEqual(headOpen, -1);
    const afterHead = srcdoc.slice(srcdoc.indexOf(">", headOpen) + 1);
    assert.ok(
        afterHead.trimStart().startsWith("<meta"),
        `expected <meta as first head child, got: ${afterHead.slice(0, 120)}`
    );
    const metaIndex = srcdoc.toLowerCase().indexOf("content-security-policy");
    assert.ok(metaIndex > headOpen);
    const shimIndex = srcdoc.indexOf("__superfissionExtShim");
    if (shimIndex !== -1) assert.ok(metaIndex < shimIndex, "CSP meta should precede the shim");
});

test("renderExtensionPopup returns false and leaves the container untouched without a popup", async () => {
    const { store, popup } = makeHarness();
    const ext = makeExt({
        manifest: { manifest_version: 3, name: "Alpha Extension", version: "1.2.3" }
    });
    await store.saveExtension(ext, new Map());
    const document = jsdom.window.document;
    const container = document.createElement("div");
    container.innerHTML = "<p>untouched</p>";
    document.body.appendChild(container);

    assert.equal(await popup.renderExtensionPopup(container, ext), false);
    assert.equal(container.querySelector("iframe"), null);
    assert.equal(container.innerHTML, "<p>untouched</p>");
});
