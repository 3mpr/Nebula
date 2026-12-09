import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

// Same injection pattern as browserWorkspace.test.mjs: transpile the module
// to CommonJS and run it with a custom require that hands it an in-memory
// fake localforage instead of a real IndexedDB-backed one. Relative imports
// (e.g. ./errors) are loaded recursively through the same transpiler.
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
const loadStorageAreas = () => loadModule(join(here, "storageAreas.ts"), createFakeLocalForage());

const jsonClone = (value) => JSON.parse(JSON.stringify(value));

test("exports the documented storage area functions and quota constant", () => {
    const areas = loadStorageAreas();
    for (const name of ["getStorage", "setStorage", "removeStorage", "clearStorage"]) {
        assert.equal(typeof areas[name], "function", `${name} should be a function`);
    }
    assert.equal(areas.SUPERFISSION_EXT_STORAGE_QUOTA_BYTES, 10 * 1024 * 1024);
});

test("set then get: all items, a single key, and a key list", async () => {
    const { getStorage, setStorage } = loadStorageAreas();
    const ext = "ext-alpha";
    await setStorage(ext, "local", { theme: "dark", count: 2, other: "x" });
    assert.deepEqual(jsonClone(await getStorage(ext, "local")), {
        theme: "dark",
        count: 2,
        other: "x"
    });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", null)), {
        theme: "dark",
        count: 2,
        other: "x"
    });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", "theme")), { theme: "dark" });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", ["count", "other"])), {
        count: 2,
        other: "x"
    });
});

test("missing keys are omitted, empty key lists return {}, defaults fill gaps", async () => {
    const { getStorage, setStorage } = loadStorageAreas();
    const ext = "ext-alpha";
    await setStorage(ext, "local", { present: "here", nullable: null });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", "absent")), {});
    assert.deepEqual(jsonClone(await getStorage(ext, "local", ["present", "absent"])), {
        present: "here"
    });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", [])), {});
    assert.deepEqual(
        jsonClone(
            await getStorage(ext, "local", {
                present: "fallback",
                absent: "filled",
                nullable: "fallback"
            })
        ),
        // A stored null is a real value, not a gap: it wins over the default.
        { present: "here", absent: "filled", nullable: null }
    );
});

test("overwriting a key replaces its value; JSON value types round-trip", async () => {
    const { getStorage, setStorage } = loadStorageAreas();
    const ext = "ext-alpha";
    await setStorage(ext, "local", { value: "first" });
    await setStorage(ext, "local", { value: "second" });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", "value")), { value: "second" });
    await setStorage(ext, "session", {
        text: "héllo ✓",
        number: 42.5,
        bool: false,
        nothing: null,
        list: [1, "two", { three: 3 }],
        nested: { deep: { leaf: true } }
    });
    assert.deepEqual(jsonClone(await getStorage(ext, "session")), {
        text: "héllo ✓",
        number: 42.5,
        bool: false,
        nothing: null,
        list: [1, "two", { three: 3 }],
        nested: { deep: { leaf: true } }
    });
});

test("keys containing colons or unicode round-trip", async () => {
    const { getStorage, setStorage } = loadStorageAreas();
    const ext = "ext-alpha";
    await setStorage(ext, "local", { "a:b:c": 1, "키:값": 2 });
    assert.deepEqual(jsonClone(await getStorage(ext, "local")), { "a:b:c": 1, "키:값": 2 });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", "a:b:c")), { "a:b:c": 1 });
});

test("removeStorage deletes single keys and lists, and tolerates missing keys", async () => {
    const { getStorage, setStorage, removeStorage } = loadStorageAreas();
    const ext = "ext-alpha";
    await setStorage(ext, "local", { a: 1, b: 2, c: 3, d: 4 });
    await removeStorage(ext, "local", "a");
    assert.deepEqual(jsonClone(await getStorage(ext, "local")), { b: 2, c: 3, d: 4 });
    await removeStorage(ext, "local", ["b", "c"]);
    assert.deepEqual(jsonClone(await getStorage(ext, "local")), { d: 4 });
    // Removing absent keys resolves without disturbing the rest.
    await removeStorage(ext, "local", "never-existed");
    await removeStorage(ext, "local", ["also-absent"]);
    assert.deepEqual(jsonClone(await getStorage(ext, "local")), { d: 4 });
    // A removed key can be set again.
    await setStorage(ext, "local", { a: 10 });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", "a")), { a: 10 });
});

test("clearStorage empties only the target extension and area", async () => {
    const { getStorage, setStorage, clearStorage } = loadStorageAreas();
    await setStorage("ext-alpha", "local", { k: "alpha-local" });
    await setStorage("ext-alpha", "session", { k: "alpha-session" });
    await setStorage("ext-beta", "local", { k: "beta-local" });
    await clearStorage("ext-alpha", "local");
    assert.deepEqual(jsonClone(await getStorage("ext-alpha", "local")), {});
    assert.deepEqual(jsonClone(await getStorage("ext-alpha", "session")), { k: "alpha-session" });
    assert.deepEqual(jsonClone(await getStorage("ext-beta", "local")), { k: "beta-local" });
});

test("areas local, session and sync are isolated for one extension", async () => {
    const { getStorage, setStorage } = loadStorageAreas();
    const ext = "ext-alpha";
    await setStorage(ext, "local", { same: "local-value" });
    await setStorage(ext, "session", { same: "session-value" });
    await setStorage(ext, "sync", { same: "sync-value" });
    assert.deepEqual(jsonClone(await getStorage(ext, "local")), { same: "local-value" });
    assert.deepEqual(jsonClone(await getStorage(ext, "session")), { same: "session-value" });
    assert.deepEqual(jsonClone(await getStorage(ext, "sync")), { same: "sync-value" });
});

test("extensions are isolated within the same area", async () => {
    const { getStorage, setStorage } = loadStorageAreas();
    await setStorage("ext-alpha", "local", { token: "alpha-token" });
    await setStorage("ext-beta", "local", { token: "beta-token" });
    assert.deepEqual(jsonClone(await getStorage("ext-alpha", "local")), { token: "alpha-token" });
    assert.deepEqual(jsonClone(await getStorage("ext-beta", "local")), { token: "beta-token" });
    assert.deepEqual(jsonClone(await getStorage("ext-unknown", "local")), {});
});

test("setting an empty object is a no-op", async () => {
    const { getStorage, setStorage } = loadStorageAreas();
    await setStorage("ext-alpha", "local", {});
    assert.deepEqual(jsonClone(await getStorage("ext-alpha", "local")), {});
    await setStorage("ext-alpha", "local", { k: "v" });
    await setStorage("ext-alpha", "local", {});
    assert.deepEqual(jsonClone(await getStorage("ext-alpha", "local")), { k: "v" });
});

test("local quota: a payload over the limit rejects and writes nothing", async () => {
    const {
        getStorage,
        setStorage,
        SUPERFISSION_EXT_STORAGE_QUOTA_BYTES: quota
    } = loadStorageAreas();
    const ext = "ext-alpha";
    await setStorage(ext, "local", { small: "kept" });
    // Serialized {"big":"..."} adds a handful of bytes over the raw string.
    const oversized = "x".repeat(quota);
    await assert.rejects(setStorage(ext, "local", { big: oversized }), /quota/i);
    assert.deepEqual(jsonClone(await getStorage(ext, "local")), { small: "kept" });
    assert.deepEqual(jsonClone(await getStorage(ext, "local", "big")), {});
});

test("local quota counts the merged prospective area, not just the new items", async () => {
    const {
        getStorage,
        setStorage,
        SUPERFISSION_EXT_STORAGE_QUOTA_BYTES: quota
    } = loadStorageAreas();
    const ext = "ext-alpha";
    // Just under the limit once serialized with its key and braces.
    await setStorage(ext, "local", { big: "x".repeat(quota - 64) });
    // This small write would push the merged area over the quota.
    await assert.rejects(setStorage(ext, "local", { more: "y".repeat(128) }), /quota/i);
    assert.deepEqual(jsonClone(await getStorage(ext, "local", "more")), {});
    const kept = await getStorage(ext, "local", "big");
    assert.equal(kept.big.length, quota - 64);
});

test("unserializable (circular) values reject in local without disturbing stored data", async () => {
    const { getStorage, setStorage } = loadStorageAreas();
    const ext = "ext-alpha";
    await setStorage(ext, "local", { good: "value" });
    const circular = { name: "loop" };
    circular.self = circular;
    await assert.rejects(setStorage(ext, "local", { bad: circular }), /serializ/i);
    assert.deepEqual(jsonClone(await getStorage(ext, "local")), { good: "value" });
});
