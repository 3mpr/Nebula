import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// store.ts refuses to touch its backend when IndexedDB is missing
// (assertStorageAvailable). The fake localforage below ignores IndexedDB,
// so provide a sentinel global.
if (globalThis.indexedDB == null) globalThis.indexedDB = {};

// Same injection pattern as browserWorkspace.test.mjs: transpile the module
// to CommonJS and run it with a custom require that hands it an in-memory
// fake localforage instead of a real IndexedDB-backed one.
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
const loadStore = () => loadModule(join(here, "store.ts"), createFakeLocalForage());

const makeExt = (overrides = {}) => ({
    id: "ext-alpha",
    name: "Alpha Extension",
    version: "1.2.3",
    description: "Fixture extension",
    manifest: { manifest_version: 3, name: "Alpha Extension", version: "1.2.3" },
    enabled: true,
    createdAt: 1700000000000,
    updatedAt: 1700000000000,
    ...overrides
});

const textFile = (text, type = "text/javascript") => new Blob([text], { type });

test("exports the documented store functions", () => {
    const store = loadStore();
    for (const name of [
        "listExtensions",
        "getExtension",
        "saveExtension",
        "deleteExtension",
        "getExtensionFile",
        "getExtensionFileText",
        "listExtensionFiles",
        "setExtensionEnabled"
    ]) {
        assert.equal(typeof store[name], "function", `${name} should be a function`);
    }
});

test("empty store lists nothing and misses resolve null", async () => {
    const store = loadStore();
    assert.deepEqual(await store.listExtensions(), []);
    assert.equal(await store.getExtension("missing"), null);
    assert.deepEqual(await store.listExtensionFiles("missing"), []);
    assert.equal(await store.getExtensionFile("missing", "content.js"), null);
    assert.equal(await store.getExtensionFileText("missing", "content.js"), null);
});

test("saveExtension then getExtension round-trips the metadata", async () => {
    const store = loadStore();
    const ext = makeExt();
    await store.saveExtension(ext, new Map([["content.js", textFile("console.log(1)")]]));
    const loaded = await store.getExtension(ext.id);
    assert.ok(loaded, "extension should be retrievable after save");
    assert.equal(loaded.id, ext.id);
    assert.equal(loaded.name, ext.name);
    assert.equal(loaded.version, ext.version);
    assert.equal(loaded.description, ext.description);
    assert.equal(loaded.enabled, ext.enabled);
    assert.equal(loaded.createdAt, ext.createdAt);
    assert.equal(loaded.updatedAt, ext.updatedAt);
    assert.deepEqual(JSON.parse(JSON.stringify(loaded.manifest)), ext.manifest);
});

test("listExtensions returns every saved extension", async () => {
    const store = loadStore();
    await store.saveExtension(makeExt(), new Map());
    await store.saveExtension(makeExt({ id: "ext-beta", name: "Beta Extension" }), new Map());
    const listed = await store.listExtensions();
    assert.deepEqual(listed.map((ext) => ext.id).sort(), ["ext-alpha", "ext-beta"]);
});

test("saving again overwrites metadata without duplicating the extension", async () => {
    const store = loadStore();
    await store.saveExtension(makeExt(), new Map());
    await store.saveExtension(makeExt({ version: "2.0.0", name: "Alpha Renamed" }), new Map());
    const loaded = await store.getExtension("ext-alpha");
    assert.equal(loaded.version, "2.0.0");
    assert.equal(loaded.name, "Alpha Renamed");
    assert.equal((await store.listExtensions()).filter((ext) => ext.id === "ext-alpha").length, 1);
});

test("saved files are listed, readable as text, and readable as bytes", async () => {
    const store = loadStore();
    const binary = new Uint8Array([0, 137, 80, 78, 71, 255, 128]);
    await store.saveExtension(
        makeExt(),
        new Map([
            ["content.js", textFile('console.log("hello");')],
            ["manifest.json", textFile('{"manifest_version":3}', "application/json")],
            ["icons/icon.bin", new Blob([binary], { type: "application/octet-stream" })]
        ])
    );
    assert.deepEqual((await store.listExtensionFiles("ext-alpha")).sort(), [
        "content.js",
        "icons/icon.bin",
        "manifest.json"
    ]);
    assert.equal(
        await store.getExtensionFileText("ext-alpha", "content.js"),
        'console.log("hello");'
    );
    assert.equal(
        await store.getExtensionFileText("ext-alpha", "manifest.json"),
        '{"manifest_version":3}'
    );
    const binBlob = await store.getExtensionFile("ext-alpha", "icons/icon.bin");
    assert.ok(binBlob, "binary file should be retrievable");
    assert.deepEqual([...new Uint8Array(await binBlob.arrayBuffer())], [...binary]);
});

test("missing files resolve null while the extension exists", async () => {
    const store = loadStore();
    await store.saveExtension(makeExt(), new Map([["content.js", textFile("x")]]));
    assert.equal(await store.getExtensionFile("ext-alpha", "nope.js"), null);
    assert.equal(await store.getExtensionFileText("ext-alpha", "nope.js"), null);
});

test("re-saving replaces the file set: stale files are removed, kept files updated", async () => {
    const store = loadStore();
    await store.saveExtension(
        makeExt(),
        new Map([
            ["keep.js", textFile("v1")],
            ["drop.js", textFile("gone")]
        ])
    );
    await store.saveExtension(makeExt(), new Map([["keep.js", textFile("v2")]]));
    assert.equal(await store.getExtensionFileText("ext-alpha", "keep.js"), "v2");
    assert.equal(await store.getExtensionFileText("ext-alpha", "drop.js"), null);
    assert.deepEqual(await store.listExtensionFiles("ext-alpha"), ["keep.js"]);
});

test("deleteExtension removes metadata and files, leaving other extensions intact", async () => {
    const store = loadStore();
    await store.saveExtension(makeExt(), new Map([["content.js", textFile("alpha")]]));
    await store.saveExtension(
        makeExt({ id: "ext-beta" }),
        new Map([["content.js", textFile("beta")]])
    );
    await store.deleteExtension("ext-alpha");
    assert.equal(await store.getExtension("ext-alpha"), null);
    assert.deepEqual(await store.listExtensionFiles("ext-alpha"), []);
    assert.equal(await store.getExtensionFileText("ext-alpha", "content.js"), null);
    assert.deepEqual(
        (await store.listExtensions()).map((ext) => ext.id),
        ["ext-beta"]
    );
    assert.equal(await store.getExtensionFileText("ext-beta", "content.js"), "beta");
});

test("files are isolated between extensions sharing a filename", async () => {
    const store = loadStore();
    await store.saveExtension(makeExt(), new Map([["content.js", textFile("from alpha")]]));
    await store.saveExtension(
        makeExt({ id: "ext-beta" }),
        new Map([["content.js", textFile("from beta")]])
    );
    assert.equal(await store.getExtensionFileText("ext-alpha", "content.js"), "from alpha");
    assert.equal(await store.getExtensionFileText("ext-beta", "content.js"), "from beta");
});

test("setExtensionEnabled persists the flag both ways", async () => {
    const store = loadStore();
    await store.saveExtension(makeExt(), new Map());
    await store.setExtensionEnabled("ext-alpha", false);
    assert.equal((await store.getExtension("ext-alpha")).enabled, false);
    assert.equal(
        (await store.listExtensions()).find((ext) => ext.id === "ext-alpha").enabled,
        false
    );
    await store.setExtensionEnabled("ext-alpha", true);
    assert.equal((await store.getExtension("ext-alpha")).enabled, true);
});

test("setExtensionEnabled on a missing extension rejects and creates nothing", async () => {
    const store = loadStore();
    await assert.rejects(store.setExtensionEnabled("missing", false), /not found/i);
    assert.equal(await store.getExtension("missing"), null);
    assert.deepEqual(await store.listExtensions(), []);
});

test("operations reject with storage-unavailable when IndexedDB is absent", async () => {
    const store = loadStore();
    const sentinel = globalThis.indexedDB;
    Reflect.deleteProperty(globalThis, "indexedDB");
    try {
        await assert.rejects(
            store.listExtensions(),
            (error) => error?.code === "storage-unavailable"
        );
        await assert.rejects(
            store.saveExtension(makeExt(), new Map()),
            (error) => error?.code === "storage-unavailable"
        );
    } finally {
        globalThis.indexedDB = sentinel;
    }
    assert.deepEqual(await store.listExtensions(), []);
});
