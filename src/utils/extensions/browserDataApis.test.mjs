import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runInContext, createContext } from "node:vm";
import ts from "typescript";

// browserDataApis.ts persists through localforage. Same harness style as
// store.test.mjs: transpile to CommonJS and run with a custom require
// that hands the module an in-memory fake localforage.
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
    fake.__backends = backends;
    fake.__control = control;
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
const DB_NAME = "superfission-ext-browserdata";
const loadApiModule = (fake) => loadModule(join(here, "browserDataApis.ts"), fake);
const apiModule = loadApiModule(createFakeLocalForage());

function makeClock(start = 1_700_000_000_000) {
    let current = start;
    return {
        now: () => (current += 1000),
        peek: () => current
    };
}

function makeApi(fake, options = {}) {
    const clock = options.clock ?? makeClock();
    const storage = fake.createInstance({ name: DB_NAME });
    const api = new apiModule.ExtensionBrowserData(storage, {
        now: clock.now,
        triggerDownload: options.triggerDownload ?? (async () => 42),
        ...(options.extra ?? {})
    });
    return { api, storage, clock };
}

function freshStorage(fake) {
    return fake.createInstance({ name: DB_NAME });
}

test("exports ExtensionBrowserData with flat, namespaced, and dispatch APIs", () => {
    assert.equal(typeof apiModule.ExtensionBrowserData, "function");
    const fake = createFakeLocalForage();
    const { api } = makeApi(fake);
    for (const name of [
        "cookiesGet",
        "cookiesGetAll",
        "cookiesSet",
        "cookiesRemove",
        "cookiesGetAllCookieStores",
        "downloadsDownload",
        "downloadsSearch",
        "downloadsCancel",
        "downloadsPause",
        "downloadsResume",
        "downloadsShow",
        "downloadsErase",
        "downloadsRemoveFile",
        "downloadsGetFileIcon",
        "historySearch",
        "historyGetVisits",
        "historyAddUrl",
        "historyDeleteUrl",
        "historyDeleteRange",
        "bookmarksGetTree",
        "bookmarksGet",
        "bookmarksGetRecent",
        "bookmarksGetSubTree",
        "bookmarksGetChildren",
        "bookmarksSearch",
        "bookmarksCreate",
        "bookmarksUpdate",
        "bookmarksMove",
        "bookmarksRemove",
        "bookmarksRemoveTree",
        "drainEvents",
        "dispatch",
        "clearExtensionData"
    ]) {
        assert.equal(typeof api[name], "function", `${name} should be a function`);
    }
    assert.equal(typeof api.cookies.get, "function");
    assert.equal(typeof api.cookies.getAllCookieStores, "function");
    assert.equal(typeof api.downloads.download, "function");
    assert.equal(typeof api.downloads.getFileIcon, "function");
    assert.equal(typeof api.history.search, "function");
    assert.equal(typeof api.bookmarks.getTree, "function");
    assert.equal(typeof api.bookmarks.removeTree, "function");
});

test("cookies set/get match on domain, path, secure, and expiry", async () => {
    const fake = createFakeLocalForage();
    const { api, clock } = makeApi(fake);
    const futureSeconds = Math.floor(clock.peek() / 1000) + 3600;

    const set = await api.cookiesSet("ext-a", {
        url: "https://sub.example.com/app/page",
        name: "sid",
        value: "abc",
        path: "/app",
        secure: true,
        expirationDate: futureSeconds
    });
    assert.equal(set.name, "sid");
    assert.equal(set.value, "abc");
    assert.equal(set.domain, "sub.example.com");
    assert.equal(set.hostOnly, true);
    assert.equal(set.secure, true);
    assert.equal(set.session, false);

    const got = await api.cookiesGet("ext-a", {
        url: "https://sub.example.com/app/other",
        name: "sid"
    });
    assert.equal(got.value, "abc");

    // Secure cookies are not returned for plain http.
    assert.equal(
        await api.cookiesGet("ext-a", { url: "http://sub.example.com/app/other", name: "sid" }),
        null
    );
    // Path must match.
    assert.equal(
        await api.cookiesGet("ext-a", { url: "https://sub.example.com/other", name: "sid" }),
        null
    );
    // A different subdomain does not match a host-only cookie.
    assert.equal(
        await api.cookiesGet("ext-a", {
            url: "https://other.example.com/app/other",
            name: "sid"
        }),
        null
    );

    // Domain-cookie (explicit domain) matches subdomains and renders
    // with the leading dot in Chrome shape.
    const domainCookie = await api.cookiesSet("ext-a", {
        url: "https://example.com/",
        domain: "example.com",
        name: "shared",
        value: "1",
        expirationDate: futureSeconds
    });
    assert.equal(domainCookie.domain, ".example.com");
    assert.equal(domainCookie.hostOnly, false);
    const viaSub = await api.cookiesGet("ext-a", {
        url: "https://deep.example.com/anything",
        name: "shared"
    });
    assert.equal(viaSub.value, "1");

    const byDomain = await api.cookiesGetAll("ext-a", { domain: "example.com" });
    assert.deepEqual(byDomain.map((cookie) => cookie.name).sort(), ["shared", "sid"]);

    const stores = await api.cookiesGetAllCookieStores("ext-a");
    assert.deepEqual(stores, [{ id: "0", tabIds: [] }]);
});

test("cookies: setting an expired cookie deletes it; remove reports info and queues events", async () => {
    const fake = createFakeLocalForage();
    const { api, clock } = makeApi(fake);
    const futureSeconds = Math.floor(clock.peek() / 1000) + 3600;
    const pastSeconds = Math.floor(clock.peek() / 1000) - 3600;

    await api.cookiesSet("ext-a", {
        url: "https://example.com/",
        name: "gone",
        value: "x",
        expirationDate: futureSeconds
    });
    const expiredResult = await api.cookiesSet("ext-a", {
        url: "https://example.com/",
        name: "gone",
        value: "x",
        expirationDate: pastSeconds
    });
    assert.equal(expiredResult, null);
    assert.equal(
        await api.cookiesGet("ext-a", { url: "https://example.com/", name: "gone" }),
        null
    );

    await api.cookiesSet("ext-a", {
        url: "https://example.com/inner",
        name: "temp",
        value: "y",
        expirationDate: futureSeconds
    });
    const removed = await api.cookiesRemove("ext-a", {
        url: "https://example.com/inner",
        name: "temp"
    });
    assert.equal(removed.name, "temp");
    assert.equal(removed.path, "/");
    assert.equal(removed.hostOnly, true);
    assert.equal(removed.storeId, "0");
    assert.ok(removed.url.startsWith("http://example.com"));

    const events = api.drainEvents("ext-a");
    const changed = events.filter((event) => event.event === "onChanged");
    assert.ok(
        changed.some((event) => event.payload.removed === false && event.payload.name === "temp")
    );
    assert.ok(
        changed.some((event) => event.payload.removed === true && event.payload.name === "temp")
    );
    assert.ok(
        changed.some((event) => event.payload.removed === true && event.payload.name === "gone")
    );
    assert.deepEqual(api.drainEvents("ext-a"), []);
    assert.deepEqual(api.drainEvents("ext-other"), []);
});

test("cookies persist per extension; session cookies stay in memory only", async () => {
    const fake = createFakeLocalForage();
    const { api, clock } = makeApi(fake);
    const futureSeconds = Math.floor(clock.peek() / 1000) + 3600;

    await api.cookiesSet("ext-a", {
        url: "https://example.com/",
        name: "perm",
        value: "p",
        expirationDate: futureSeconds
    });
    await api.cookiesSet("ext-a", {
        url: "https://example.com/",
        name: "sess",
        value: "s"
    });
    await api.cookiesSet("ext-b", {
        url: "https://example.com/",
        name: "perm",
        value: "other-ext",
        expirationDate: futureSeconds
    });

    // A fresh instance over the same backend sees persistent cookies
    // only: the session cookie is gone, extension isolation holds.
    const { api: api2 } = makeApi(fake, { clock });
    const all = await api2.cookiesGetAll("ext-a", { domain: "example.com" });
    assert.deepEqual(
        all.map((cookie) => cookie.name),
        ["perm"]
    );
    const other = await api2.cookiesGet("ext-b", { url: "https://example.com/", name: "perm" });
    assert.equal(other.value, "other-ext");
});

test("downloads download/search/erase/removeFile/getFileIcon with an injected trigger", async () => {
    const fake = createFakeLocalForage();
    const calls = [];
    const { api } = makeApi(fake, {
        triggerDownload: async (url, filename) => {
            calls.push({ url, filename });
            return 42;
        }
    });

    await assert.rejects(api.downloadsDownload("ext-a", {}), /requires a url/);

    const id1 = await api.downloadsDownload("ext-a", {
        url: "https://example.com/files/report.pdf"
    });
    assert.equal(id1, 1);
    assert.deepEqual(calls[0], {
        url: "https://example.com/files/report.pdf",
        filename: "report.pdf"
    });

    const id2 = await api.downloadsDownload("ext-a", {
        url: "https://example.com/a/archive.zip?download=1",
        filename: "archive.zip"
    });
    assert.equal(id2, 2);

    const all = await api.downloadsSearch("ext-a", {});
    assert.equal(all.length, 2);
    const first = all.find((item) => item.id === 1);
    assert.equal(first.filename, "report.pdf");
    assert.equal(first.mime, "application/pdf");
    assert.equal(first.state, "complete");
    assert.equal(first.totalBytes, 42);
    assert.equal(first.bytesReceived, 42);
    assert.equal(first.byExtensionId, "ext-a");
    assert.equal(first.incognito, false);
    assert.ok(typeof first.startTime === "number" && first.startTime > 0);
    assert.ok(typeof first.endTime === "number");

    const byName = await api.downloadsSearch("ext-a", { filename: "archive" });
    assert.deepEqual(
        byName.map((item) => item.id),
        [2]
    );
    const byState = await api.downloadsSearch("ext-a", { state: "complete" });
    assert.equal(byState.length, 2);
    const limited = await api.downloadsSearch("ext-a", { limit: 1 });
    assert.equal(limited.length, 1);
    const descending = await api.downloadsSearch("ext-a", { orderBy: "-startTime" });
    assert.deepEqual(
        descending.map((item) => item.id),
        [2, 1]
    );

    const icon = await api.downloadsGetFileIcon("ext-a", 1);
    assert.ok(icon.startsWith("data:image/svg+xml"));
    await assert.rejects(api.downloadsGetFileIcon("ext-a", 999), /Invalid download id/);

    await api.downloadsRemoveFile("ext-a", 1);
    const afterRemove = await api.downloadsSearch("ext-a", { id: 1 });
    assert.equal(afterRemove[0].exists, false);

    const eventsBefore = api.drainEvents("ext-a");
    assert.ok(eventsBefore.some((event) => event.event === "onCreated" && event.payload.id === 1));

    const erased = await api.downloadsErase("ext-a", { state: "complete" });
    assert.deepEqual(erased, [1, 2]);
    assert.deepEqual(await api.downloadsSearch("ext-a", {}), []);
    const eraseEvents = api.drainEvents("ext-a");
    assert.ok(
        eraseEvents.some(
            (event) =>
                event.event === "onErased" &&
                assert.deepEqual(event.payload.ids, [1, 2]) === undefined
        )
    );
});

test("downloads pause/resume/cancel operate on an in-progress item; missing ids reject", async () => {
    const fake = createFakeLocalForage();
    const { api, storage } = makeApi(fake);
    // Seed an in-progress item directly in persisted shape.
    await storage.setItem("ext-a:downloads", {
        nextId: 5,
        items: [
            {
                id: 4,
                url: "https://example.com/big.iso",
                filename: "big.iso",
                mime: "",
                startTime: 1000,
                bytesReceived: 10,
                totalBytes: 100,
                fileSize: 100,
                state: "in_progress",
                paused: false,
                canResume: true,
                exists: true,
                byExtensionId: "ext-a",
                incognito: false
            }
        ]
    });

    await api.downloadsPause("ext-a", 4);
    let [item] = await api.downloadsSearch("ext-a", { id: 4 });
    assert.equal(item.paused, true);
    assert.equal(item.state, "in_progress");

    await api.downloadsResume("ext-a", { id: 4 });
    [item] = await api.downloadsSearch("ext-a", { id: 4 });
    assert.equal(item.paused, false);

    await api.downloadsCancel("ext-a", 4);
    [item] = await api.downloadsSearch("ext-a", { id: 4 });
    assert.equal(item.state, "interrupted");
    assert.equal(item.error, "USER_CANCELED");
    assert.equal(item.canResume, false);

    await assert.rejects(api.downloadsPause("ext-a", 999), /Invalid download id/);
    await assert.rejects(api.downloadsShow("ext-a", 999), /Invalid download id/);
    await api.downloadsShow("ext-a", 4);
    await api.downloadsShowDefaultFolder();
    await api.downloadsSetShelfEnabled(true);
    await api.downloadsSetUiOptions({ enabled: true });
});

test("downloads: a failing trigger records an interrupted item with the error", async () => {
    const fake = createFakeLocalForage();
    const { api } = makeApi(fake, {
        triggerDownload: async () => {
            throw new Error("boom-net");
        }
    });
    const id = await api.downloadsDownload("ext-a", { url: "https://example.com/x.bin" });
    const [item] = await api.downloadsSearch("ext-a", { id });
    assert.equal(item.state, "interrupted");
    assert.equal(item.error, "boom-net");
});

test("history addUrl/search/getVisits/deleteUrl/deleteRange", async () => {
    const fake = createFakeLocalForage();
    const { api } = makeApi(fake);

    await api.historyAddUrl("ext-a", { url: "https://example.com/cats", title: "Funny Cats" });
    await api.historyAddUrl("ext-a", "https://example.com/cats");
    await api.historyAddUrl("ext-a", { url: "https://dogs.test/", title: "Dogs" });

    const visits = await api.historyGetVisits("ext-a", { url: "https://example.com/cats" });
    assert.equal(visits.length, 2);
    assert.ok(visits[0].visitId < visits[1].visitId);
    assert.equal(visits[0].transition, "link");
    assert.deepEqual(await api.historyGetVisits("ext-a", { url: "https://missing.test/" }), []);

    const cats = await api.historySearch("ext-a", { text: "cats example" });
    assert.equal(cats.length, 1);
    assert.equal(cats[0].url, "https://example.com/cats");
    assert.equal(cats[0].title, "Funny Cats");
    assert.equal(cats[0].visitCount, 2);
    assert.equal(cats[0].typedCount, 0);
    assert.equal(cats[0].id, cats[0].url);
    assert.equal(cats[0].visits, undefined);

    const recentOnly = await api.historySearch("ext-a", { text: "", maxResults: 1 });
    assert.equal(recentOnly.length, 1);
    assert.equal(recentOnly[0].url, "https://dogs.test/");

    await assert.rejects(api.historyAddUrl("ext-a", { url: "not a url" }), /valid url/);

    const dogsItem = (await api.historySearch("ext-a", { text: "dogs" }))[0];
    await api.historyDeleteUrl("ext-a", { url: "https://dogs.test/" });
    assert.deepEqual(await api.historySearch("ext-a", { text: "dogs" }), []);

    const events = api.drainEvents("ext-a");
    assert.ok(events.some((event) => event.event === "onVisited"));
    assert.ok(
        events.some(
            (event) =>
                event.event === "onVisitRemoved" &&
                event.payload.allHistory === false &&
                event.payload.urls.includes("https://dogs.test/")
        )
    );

    // Delete everything up to and including the cats visit time.
    const catsAgain = (await api.historySearch("ext-a", { text: "cats" }))[0];
    await api.historyDeleteRange("ext-a", {
        startTime: 0,
        endTime: dogsItem.lastVisitTime + 100000
    });
    assert.ok(catsAgain);
    assert.deepEqual(await api.historySearch("ext-a", { text: "" }), []);
});

test("bookmarks tree CRUD: create/get/getChildren/getSubTree/getRecent/search/update/move/remove", async () => {
    const fake = createFakeLocalForage();
    const { api } = makeApi(fake);

    const [root] = await api.bookmarksGetTree("ext-a");
    assert.equal(root.id, "0");
    assert.deepEqual(
        root.children.map((child) => child.id),
        ["1", "2"]
    );
    assert.equal(root.children[0].title, "Bookmarks bar");
    assert.equal(root.children[1].title, "Other bookmarks");

    const mdn = await api.bookmarksCreate("ext-a", {
        parentId: "1",
        title: "MDN",
        url: "https://developer.mozilla.org/"
    });
    assert.equal(mdn.id, "3");
    assert.equal(mdn.parentId, "1");
    assert.equal(mdn.index, 0);
    assert.equal(mdn.type, "bookmark");

    const folder = await api.bookmarksCreate("ext-a", { parentId: "1", title: "Dev" });
    assert.equal(folder.id, "4");
    assert.equal(folder.type, "folder");
    assert.deepEqual(folder.children, []);

    const inside = await api.bookmarksCreate("ext-a", {
        parentId: "4",
        title: "Node docs",
        url: "https://nodejs.org/docs"
    });
    assert.equal(inside.parentId, "4");

    const barChildren = await api.bookmarksGetChildren("ext-a", "1");
    assert.deepEqual(
        barChildren.map((node) => node.title),
        ["MDN", "Dev"]
    );

    const got = await api.bookmarksGet("ext-a", "3");
    assert.equal(got.length, 1);
    assert.equal(got[0].title, "MDN");
    assert.equal(got[0].url, "https://developer.mozilla.org/");
    assert.equal(got[0].children, undefined);
    assert.deepEqual(await api.bookmarksGet("ext-a", "missing"), []);

    const subTree = await api.bookmarksGetSubTree("ext-a", "4");
    assert.equal(subTree[0].children.length, 1);
    assert.equal(subTree[0].children[0].title, "Node docs");

    const recent = await api.bookmarksGetRecent("ext-a", 1);
    assert.equal(recent.length, 1);
    assert.equal(recent[0].title, "Node docs");

    const searched = await api.bookmarksSearch("ext-a", "mdn");
    assert.deepEqual(
        searched.map((node) => node.id),
        ["3"]
    );
    const searchedByUrl = await api.bookmarksSearch("ext-a", { url: "nodejs" });
    assert.deepEqual(
        searchedByUrl.map((node) => node.title),
        ["Node docs"]
    );

    const updated = await api.bookmarksUpdate("ext-a", "3", { title: "MDN Web Docs" });
    assert.equal(updated.title, "MDN Web Docs");

    const moved = await api.bookmarksMove("ext-a", "3", { parentId: "4", index: 0 });
    assert.equal(moved.parentId, "4");
    assert.equal(moved.index, 0);
    const folderChildren = await api.bookmarksGetChildren("ext-a", "4");
    assert.deepEqual(
        folderChildren.map((node) => node.title),
        ["MDN Web Docs", "Node docs"]
    );
    const barAfterMove = await api.bookmarksGetChildren("ext-a", "1");
    assert.deepEqual(
        barAfterMove.map((node) => node.title),
        ["Dev"]
    );
    assert.equal(barAfterMove[0].index, 0);

    await assert.rejects(api.bookmarksRemove("ext-a", "4"), /non-empty folder/);
    await api.bookmarksRemove("ext-a", "5");
    assert.deepEqual(await api.bookmarksGet("ext-a", "5"), []);

    await api.bookmarksRemoveTree("ext-a", "4");
    assert.deepEqual(await api.bookmarksGet("ext-a", ["3", "4"]), []);

    await assert.rejects(
        api.bookmarksCreate("ext-a", { parentId: "nope", title: "x", url: "https://x.test/" }),
        /Invalid bookmark parent id/
    );
    await assert.rejects(
        api.bookmarksMove("ext-a", "1", { parentId: "2", index: 0 }),
        /Cannot move/
    );
    await assert.rejects(api.bookmarksGetChildren("ext-a", "missing"), /Invalid bookmark id/);

    const events = api.drainEvents("ext-a");
    assert.ok(events.some((event) => event.event === "onCreated" && event.payload.id === "3"));
    assert.ok(
        events.some(
            (event) =>
                event.event === "onChanged" &&
                event.payload.id === "3" &&
                event.payload.changeInfo.title === "MDN Web Docs"
        )
    );
    assert.ok(
        events.some(
            (event) =>
                event.event === "onMoved" &&
                event.payload.id === "3" &&
                event.payload.oldParentId === "1" &&
                event.payload.parentId === "4"
        )
    );
    assert.ok(events.some((event) => event.event === "onRemoved" && event.payload.id === "4"));
});

test("dispatch routes shim-shaped payloads for every namespace", async () => {
    const fake = createFakeLocalForage();
    const { api, clock } = makeApi(fake);
    const futureSeconds = Math.floor(clock.peek() / 1000) + 3600;

    const cookie = await api.dispatch("ext-a", "cookies", "set", {
        op: "set",
        details: {
            url: "https://example.com/",
            name: "d",
            value: "v",
            expirationDate: futureSeconds
        }
    });
    assert.equal(cookie.value, "v");
    const all = await api.dispatch("ext-a", "cookies", "getAll", {
        details: { domain: "example.com" }
    });
    assert.equal(all.length, 1);

    const downloadId = await api.dispatch("ext-a", "downloads", "download", {
        options: { url: "https://example.com/f.txt" }
    });
    assert.equal(downloadId, 1);
    const found = await api.dispatch("ext-a", "downloads", "search", {
        query: { filename: "f.txt" }
    });
    assert.equal(found.length, 1);

    await api.dispatch("ext-a", "history", "addUrl", {
        details: { url: "https://example.com/dispatch", title: "D" }
    });
    const hits = await api.dispatch("ext-a", "history", "search", {
        query: { text: "dispatch" }
    });
    assert.equal(hits.length, 1);

    const created = await api.dispatch("ext-a", "bookmarks", "create", {
        details: { parentId: "1", title: "T", url: "https://t.test/" }
    });
    assert.equal(created.title, "T");
    const [tree] = await api.dispatch("ext-a", "bookmarks", "getTree", {});
    assert.equal(tree.children[0].children.length, 1);

    await assert.rejects(api.dispatch("ext-a", "cookies", "nope", {}), /Unknown cookies operation/);
    await assert.rejects(api.dispatch("ext-a", "nope", "get", {}), /Unknown browser data kind/);
});

test("clearExtensionData wipes all kinds for one extension only", async () => {
    const fake = createFakeLocalForage();
    const { api, clock } = makeApi(fake);
    const futureSeconds = Math.floor(clock.peek() / 1000) + 3600;
    await api.cookiesSet("ext-a", {
        url: "https://example.com/",
        name: "n",
        value: "v",
        expirationDate: futureSeconds
    });
    await api.downloadsDownload("ext-a", { url: "https://example.com/a.txt" });
    await api.historyAddUrl("ext-a", { url: "https://example.com/" });
    await api.bookmarksCreate("ext-a", { title: "B", url: "https://b.test/" });
    await api.cookiesSet("ext-b", {
        url: "https://example.com/",
        name: "n",
        value: "keep",
        expirationDate: futureSeconds
    });

    await api.clearExtensionData("ext-a");
    assert.deepEqual(await api.cookiesGetAll("ext-a", {}), []);
    assert.deepEqual(await api.downloadsSearch("ext-a", {}), []);
    assert.deepEqual(await api.historySearch("ext-a", { text: "" }), []);
    const [root] = await api.bookmarksGetTree("ext-a");
    assert.deepEqual(root.children[0].children, []);
    const kept = await api.cookiesGet("ext-b", { url: "https://example.com/", name: "n" });
    assert.equal(kept.value, "keep");
});

test("background shim forwards cookies/downloads/history/bookmarks to the host dispatch", async () => {
    const fake = createFakeLocalForage();
    const { api, clock } = makeApi(fake);
    const futureSeconds = Math.floor(clock.peek() / 1000) + 3600;

    const shimModule = loadModule(join(here, "backgroundShim.ts"), fake);
    const source = shimModule.backgroundShimSource("ext-a", { manifest_version: 3 });

    const outbound = [];
    let messageHandler = null;
    const sandbox = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        URL,
        Blob,
        navigator: { userAgent: "node", platform: "node" },
        postMessage: (message) => outbound.push(message),
        addEventListener: (type, handler) => {
            if (type === "message") messageHandler = handler;
        }
    };
    sandbox.self = sandbox;
    sandbox.globalThis = sandbox;
    const context = createContext(sandbox);
    runInContext(source, context, { filename: "backgroundShim.js" });
    const chrome = sandbox.chrome;
    assert.ok(chrome, "shim should install chrome");
    assert.equal(typeof messageHandler, "function", "shim should register a host listener");

    async function roundTrip(promise) {
        // The shim posts synchronously during the call.
        const message = outbound.shift();
        assert.ok(message, "expected a request posted to the host");
        assert.equal(message.ns, "superfission-ext");
        assert.equal(message.extId, "ext-a");
        const result = await api.dispatch(
            "ext-a",
            message.kind,
            message.payload.op,
            message.payload
        );
        messageHandler({
            data: {
                ns: "superfission-ext",
                extId: "ext-a",
                kind: "reply",
                id: message.id,
                responseFor: message.id,
                ok: true,
                payload: result,
                result
            }
        });
        return promise;
    }

    const setResult = await roundTrip(
        chrome.cookies.set({
            url: "https://example.com/",
            name: "sess",
            value: "shimmed",
            expirationDate: futureSeconds
        })
    );
    assert.equal(setResult.name, "sess");
    assert.equal(setResult.value, "shimmed");

    const got = await roundTrip(chrome.cookies.get({ url: "https://example.com/", name: "sess" }));
    assert.equal(got.value, "shimmed");

    const downloadId = await roundTrip(
        chrome.downloads.download({ url: "https://example.com/report.txt" })
    );
    assert.equal(downloadId, 1);

    await roundTrip(chrome.history.addUrl({ url: "https://example.com/page", title: "Page" }));
    const hits = await roundTrip(chrome.history.search({ text: "page" }));
    assert.equal(hits.length, 1);
    assert.equal(hits[0].title, "Page");

    const created = await roundTrip(
        chrome.bookmarks.create({ parentId: "1", title: "BM", url: "https://bm.test/" })
    );
    assert.equal(created.title, "BM");
    const [tree] = await roundTrip(chrome.bookmarks.getTree());
    assert.equal(tree.children[0].children.length, 1);
    assert.equal(tree.children[0].children[0].title, "BM");

    // Callback form also works through the same forwarding path.
    const viaCallback = await roundTrip(
        new Promise((resolve) =>
            chrome.cookies.get({ url: "https://example.com/", name: "sess" }, resolve)
        )
    );
    assert.equal(viaCallback.value, "shimmed");
});

test("MV2 background page shim also forwards the four namespaces", () => {
    const fake = createFakeLocalForage();
    const shimModule = loadModule(join(here, "mv2", "backgroundPageShim.ts"), fake);
    const source = shimModule.backgroundPageShimSource("ext-a", { manifest_version: 2 });
    for (const kind of ["cookies", "downloads", "history", "bookmarks"]) {
        assert.ok(
            source.includes(`request('${kind}'`),
            `MV2 shim should forward via request('${kind}', ...)`
        );
    }
    assert.ok(!source.includes("get: dualMethod(null)"), "cookies.get stub should be gone");
    assert.ok(
        !source.includes("download: dualMethod(1)"),
        "downloads.download stub should be gone"
    );
});
