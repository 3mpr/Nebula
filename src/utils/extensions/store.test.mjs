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
function createFakeLocalForage(control = {}) {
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
                // Quota/failure injection for rollback tests: when the
                // control predicate matches (key, storeName, value), the
                // write fails before anything is stored.
                if (
                    typeof control.failSetItem === "function" &&
                    control.failSetItem(key, options.storeName, value)
                ) {
                    const error = new Error("Fake quota exceeded");
                    error.name = "QuotaExceededError";
                    throw error;
                }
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
    // Exposed for tests that seed legacy/corrupt raw records directly.
    fake.__backends = backends;
    fake.__control = control;
    return fake;
}

function backendMapFor(fake, storeName) {
    const id = `superfission-extensions::${storeName}`;
    if (!fake.__backends.has(id)) fake.__backends.set(id, new Map());
    return fake.__backends.get(id);
}

function seedRaw(fake, storeName, key, value) {
    backendMapFor(fake, storeName).set(key, value);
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
const loadStore = (fake) =>
    loadModule(join(here, "store.ts"), fake ?? createFakeLocalForage());

function loadStoreWithControl(control) {
    const fake = createFakeLocalForage(control);
    return { store: loadStore(fake), fake };
}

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
        "setExtensionEnabled",
        "normalizeExtPath",
        "recordExtensionError",
        "clearExtensionError",
        "setExtensionLifecycle",
        "setGrantedPermissions"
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

test("normalizeExtPath normalizes package-relative paths", () => {
    const store = loadStore();
    const cases = [
        ["content.js", "content.js"],
        ["  icons/icon.png  ", "icons/icon.png"],
        ["./content.js", "content.js"],
        ["/content.js", "content.js"],
        ["a//b///c.js", "a/b/c.js"],
        ["a/./b.js", "a/b.js"],
        ["a/../b.js", "b.js"],
        ["../escape.js", "escape.js"],
        ["a/../../b.js", "b.js"],
        ["icons\\icon.png", "icons/icon.png"],
        ["hello%20world.js", "hello world.js"],
        ["dir/file%2Ejs", "dir/file.js"],
        ["", ""],
        ["   ", ""],
        ["/", ""],
        ["./", ""]
    ];
    for (const [input, expected] of cases) {
        assert.equal(store.normalizeExtPath(input), expected, JSON.stringify(input));
    }
});

test("saveExtension rolls back to the previous files and metadata on a quota failure", async () => {
    const control = {
        failSetItem: (key, storeName) => storeName === "files" && key === "ext-alpha:new.js"
    };
    const { store } = loadStoreWithControl(control);
    await store.saveExtension(
        makeExt(),
        new Map([
            ["keep.js", textFile("v1")],
            ["drop.js", textFile("gone")]
        ])
    );

    // The write of new.js fails with a quota error mid-save; keep.js has
    // already been overwritten by then, so rollback must restore it.
    await assert.rejects(
        store.saveExtension(
            makeExt({ version: "2.0.0", name: "Alpha Renamed" }),
            new Map([
                ["keep.js", textFile("v2")],
                ["new.js", textFile("brand new")]
            ])
        ),
        (error) => error?.code === "quota-exceeded"
    );

    assert.equal(await store.getExtensionFileText("ext-alpha", "keep.js"), "v1");
    assert.equal(await store.getExtensionFileText("ext-alpha", "drop.js"), "gone");
    assert.equal(await store.getExtensionFileText("ext-alpha", "new.js"), null);
    const loaded = await store.getExtension("ext-alpha");
    assert.equal(loaded.version, "1.2.3");
    assert.equal(loaded.name, "Alpha Extension");
});

test("legacy stored file shapes ({bytes,type}, {data:...}, raw Blob) are readable", async () => {
    const fake = createFakeLocalForage();
    const store = loadStore(fake);
    await store.saveExtension(makeExt(), new Map([["good.js", textFile("good")]]));

    const encoder = new TextEncoder();
    seedRaw(fake, "files", "ext-alpha:legacy-bytes.txt", {
        bytes: encoder.encode("bytes text").buffer,
        type: "text/plain"
    });
    seedRaw(fake, "files", "ext-alpha:legacy-bytearray.js", {
        bytes: [...encoder.encode("array bytes")],
        type: "text/javascript"
    });
    seedRaw(fake, "files", "ext-alpha:legacy-data.txt", {
        data: "data text",
        type: "text/plain"
    });
    seedRaw(fake, "files", "ext-alpha:legacy-data-blob.js", {
        data: new Blob(["blob data text"], { type: "text/javascript" }),
        type: "text/javascript"
    });
    seedRaw(
        fake,
        "files",
        "ext-alpha:legacy-raw-blob.js",
        new Blob(["raw blob text"], { type: "text/javascript" })
    );

    assert.equal(await store.getExtensionFileText("ext-alpha", "good.js"), "good");
    assert.equal(await store.getExtensionFileText("ext-alpha", "legacy-bytes.txt"), "bytes text");
    assert.equal(
        await store.getExtensionFileText("ext-alpha", "legacy-bytearray.js"),
        "array bytes"
    );
    assert.equal(await store.getExtensionFileText("ext-alpha", "legacy-data.txt"), "data text");
    assert.equal(
        await store.getExtensionFileText("ext-alpha", "legacy-data-blob.js"),
        "blob data text"
    );
    assert.equal(
        await store.getExtensionFileText("ext-alpha", "legacy-raw-blob.js"),
        "raw blob text"
    );
    const bytesBlob = await store.getExtensionFile("ext-alpha", "legacy-bytes.txt");
    assert.equal(bytesBlob.type, "text/plain");
});

test("file lookup falls back to a unique case-insensitive match", async () => {
    const store = loadStore();
    await store.saveExtension(
        makeExt(),
        new Map([["Scripts/Content.JS", textFile("shouty content")]])
    );
    assert.equal(await store.getExtensionFileText("ext-alpha", "scripts/content.js"), "shouty content");
    assert.equal(
        await store.getExtensionFileText("ext-alpha", "./SCRIPTS//CONTENT.JS"),
        "shouty content"
    );
    const blob = await store.getExtensionFile("ext-alpha", "scripts/content.js");
    assert.ok(blob);
    assert.equal(await blob.text(), "shouty content");
});

test("recordExtensionError, setExtensionLifecycle and setGrantedPermissions persist and survive re-save", async () => {
    const store = loadStore();
    await store.saveExtension(makeExt(), new Map());

    const before = Date.now();
    await store.recordExtensionError("ext-alpha", "boom happened");
    let loaded = await store.getExtension("ext-alpha");
    assert.equal(loaded.lastError.message, "boom happened");
    assert.ok(typeof loaded.lastError.at === "number");
    assert.ok(loaded.lastError.at >= before && loaded.lastError.at <= Date.now());

    await store.setExtensionLifecycle("ext-alpha", "lifecycle-v2");
    assert.equal((await store.getExtension("ext-alpha")).lifecycleVersion, "lifecycle-v2");

    // Granted permissions/hosts use replace semantics: the caller passes
    // the full intended lists (deduped), so a revocation in the second
    // call does not leave the old grant behind to resurrect.
    await store.setGrantedPermissions(
        "ext-alpha",
        ["storage", "tabs"],
        ["https://example.com/*"]
    );
    loaded = await store.getExtension("ext-alpha");
    assert.deepEqual(loaded.grantedPermissions, ["storage", "tabs"]);
    assert.deepEqual(loaded.grantedHostPatterns, ["https://example.com/*"]);

    await store.setGrantedPermissions(
        "ext-alpha",
        ["tabs", "cookies", "tabs"],
        ["https://example.com/*", "<all_urls>", "https://example.com/*"]
    );
    loaded = await store.getExtension("ext-alpha");
    assert.deepEqual(loaded.grantedPermissions, ["tabs", "cookies"]);
    assert.deepEqual(loaded.grantedHostPatterns, ["https://example.com/*", "<all_urls>"]);

    // Lifecycle state survives a re-save with a fresh record (which
    // carries enabled:true and none of the lifecycle fields).
    await store.setExtensionEnabled("ext-alpha", false);
    await store.saveExtension(makeExt({ version: "2.0.0" }), new Map());
    loaded = await store.getExtension("ext-alpha");
    assert.equal(loaded.version, "2.0.0");
    assert.equal(loaded.enabled, false);
    assert.equal(loaded.lifecycleVersion, "lifecycle-v2");
    assert.deepEqual(loaded.grantedPermissions, ["tabs", "cookies"]);
    assert.deepEqual(loaded.grantedHostPatterns, ["https://example.com/*", "<all_urls>"]);
    assert.equal(loaded.lastError.message, "boom happened");

    await store.clearExtensionError("ext-alpha");
    assert.equal((await store.getExtension("ext-alpha")).lastError, null);
});

test("lifecycle/error/grant updates on a missing extension create nothing", async () => {
    const store = loadStore();
    await store.recordExtensionError("missing", "boom");
    await store.setExtensionLifecycle("missing", "v9");
    await store.setGrantedPermissions("missing", ["storage"], ["<all_urls>"]);
    await store.clearExtensionError("missing");
    assert.equal(await store.getExtension("missing"), null);
    assert.deepEqual(await store.listExtensions(), []);
});

test("corrupt extension records are skipped by listExtensions", async () => {
    const fake = createFakeLocalForage();
    const store = loadStore(fake);
    await store.saveExtension(makeExt(), new Map());

    seedRaw(fake, "meta", "bad-string", "not a record");
    seedRaw(fake, "meta", "bad-null", null);
    seedRaw(fake, "meta", "bad-array", [1, 2, 3]);
    seedRaw(fake, "meta", "bad-id", { id: 42, manifest: { manifest_version: 3 } });
    seedRaw(fake, "meta", "bad-no-manifest", { id: "bad-no-manifest" });
    seedRaw(fake, "meta", "bad-manifest-shape", { id: "bad-manifest-shape", manifest: "x" });

    const listed = await store.listExtensions();
    assert.deepEqual(
        listed.map((ext) => ext.id),
        ["ext-alpha"]
    );
    assert.equal(await store.getExtension("bad-string"), null);
});
