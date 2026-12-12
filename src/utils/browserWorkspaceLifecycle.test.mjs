import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { JSDOM, VirtualConsole } from "jsdom";
import * as browserData from "./browserData.ts";
import { spaceGamesUrl } from "./space-origin.ts";
import * as agentTools from "./agentTools.ts";
import * as browserLink from "./browserLink.ts";
import * as commandPalette from "./features/commandPalette.ts";
import * as customSearchEngines from "./features/customSearchEngines.ts";
import * as memorySaver from "./features/memorySaver.ts";
import * as toolkitNotes from "./features/notes.ts";
import * as toolkitCollections from "./features/collections.ts";
import * as sessionSnapshots from "./features/sessionSnapshots.ts";
import * as oneTab from "./features/oneTab.ts";
import * as downloadManager from "./features/downloadManager.ts";
import * as firefoxView from "./features/firefoxView.ts";
import * as workspaces from "./features/workspaces.ts";
import * as containers from "./features/containers.ts";
import * as profiles from "./features/profiles.ts";
import * as sitePermissions from "./features/sitePermissions.ts";
import * as readingProgress from "./features/readingProgress.ts";
import * as privacyReport from "./features/privacyReport.ts";
import * as autoTranslateRules from "./features/autoTranslateRules.ts";
import * as autofillProfiles from "./features/autofillProfiles.ts";
import * as mouseGestures from "./features/mouseGestures.ts";
import * as tilingLayouts from "./features/tilingLayouts.ts";
import * as taskManager from "./features/taskManager.ts";
import * as devtools from "./features/devtools.ts";
import * as mediaCapture from "./extensions/mediaCapture.ts";
import * as nativeMessaging from "./extensions/nativeMessaging.ts";
import * as partitionedCookies from "./extensions/partitionedCookies.ts";
import * as streamingMedia from "./siteCompat/streamingMedia.ts";

const source = await readFile(new URL("./browserWorkspace.ts", import.meta.url), "utf8");
const component = await readFile(new URL("../components/BrowserWorkspace.astro", import.meta.url), "utf8");
const markup = component.slice(component.indexOf("<nebula-browser>") + "<nebula-browser>".length, component.indexOf("</nebula-browser>"));
const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const settle = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((done, fail) => { resolve = done; reject = fail; });
    return { promise, resolve, reject };
}

async function fixture(options = {}) {
    const errors = [];
    const virtualConsole = new VirtualConsole();
    virtualConsole.on("jsdomError", (error) => errors.push(error));
    const dom = new JSDOM("", { url: "https://nebula.example/en_US/browser/", runScripts: "outside-only", virtualConsole });
    const { window } = dom;
    const state = {
        raw: options.initial ?? null, reads: [], writes: [], navigations: [], frames: [],
        intervals: new Map(), errors,
    };
    let nextInterval = 0;
    window.setInterval = (callback, delay) => {
        const id = ++nextInterval;
        state.intervals.set(id, { callback, delay });
        return id;
    };
    window.clearInterval = (id) => { state.intervals.delete(id); };
    const runtime = {
        frames: state.frames,
        config: { codec: { decode: decodeURIComponent } },
        async wait() {},
        createFrame(element) {
            const frame = {
                controller: runtime, element, prefix: `/study/science/${state.frames.length}/`,
                go(url) { state.navigations.push(url); },
            };
            state.frames.push(frame);
            return frame;
        },
    };
    const dependencies = {
        "./storage": { defaultStore: {
            async getVal(key) {
                state.reads.push(key);
                if (key !== "browserWorkspace") return null;
                return options.read ? options.read(state.reads.filter((value) => value === key).length) : state.raw;
            },
            async setVal(_key, value) { state.writes.push(value); state.raw = value; },
        } },
        "./values": {
            SearchEngines: { ddg: "https://duckduckgo.com/?q=%s" },
            SettingsVals: { proxy: { searchEngine: "searchEngine" } },
        },
        "./proxyContext-ready": { waitForProxyController: async () => runtime },
        "./tabCapture": { captureTabImage: async () => "data:image/jpeg;base64,AAAA" },
        "./browserLink": browserLink,
        "./agentTools": agentTools,
        "./space-origin": { spaceGamesUrl },
        "astro:env/client": { SPACE_ORIGIN: "" },
        "./browserData": browserData,
        "./features/commandPalette": commandPalette,
        "./features/customSearchEngines": customSearchEngines,
        "./features/memorySaver": memorySaver,
        "./features/notes": toolkitNotes,
        "./features/collections": toolkitCollections,
        "./features/sessionSnapshots": sessionSnapshots,
        "./features/oneTab": oneTab,
        "./features/downloadManager": downloadManager,
        "./features/firefoxView": firefoxView,
        "./features/workspaces": workspaces,
        "./features/containers": containers,
        "./features/profiles": profiles,
        "./features/sitePermissions": sitePermissions,
        "./features/readingProgress": readingProgress,
        "./features/privacyReport": privacyReport,
        "./features/autoTranslateRules": autoTranslateRules,
        "./features/autofillProfiles": autofillProfiles,
        "./features/mouseGestures": mouseGestures,
        "./features/tilingLayouts": tilingLayouts,
        "./features/taskManager": taskManager,
        "./features/devtools": devtools,
        "./extensions/mediaCapture": mediaCapture,
        "./extensions/nativeMessaging": nativeMessaging,
        "./extensions/partitionedCookies": partitionedCookies,
        "./siteCompat/streamingMedia": streamingMedia,
    };
    const makeRoot = () => {
        const root = window.document.createElement("nebula-browser");
        if (!options.empty) root.innerHTML = markup;
        return root;
    };
    let root;
    if (options.connection !== "connect") {
        root = makeRoot();
        window.document.body.append(root);
    }
    const context = dom.getInternalVMContext();
    context.Error = Error;
    context.exports = {};
    context.require = (name) => {
        assert.ok(name in dependencies, `Unexpected dependency ${name}`);
        return dependencies[name];
    };
    vm.runInContext(compiled, context);
    context.exports.defineBrowserWorkspace();
    if (!root) {
        root = makeRoot();
        window.document.body.append(root);
    }
    await settle();
    return {
        state, window, root,
        query: (selector) => root.querySelector(selector),
        define: () => context.exports.defineBrowserWorkspace(),
        async appendMarkup(html = markup) { root.insertAdjacentHTML("beforeend", html); await settle(); },
        async connect() { window.document.body.append(root); await settle(); },
        async click(action) { root.querySelector(`[data-action="${action}"]`).click(); await settle(); },
        async go(value) {
            root.querySelector("[data-address]").value = value;
            root.querySelector("[data-address-form]").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
            await settle();
        },
        close() { root.remove(); window.close(); },
    };
}

function assertNoBrowsing(app) {
    assert.deepEqual(app.state.navigations, []);
    assert.deepEqual(app.state.frames, []);
    assert.deepEqual(app.state.writes, []);
    assert.deepEqual(app.state.errors, []);
}

for (const connection of ["upgrade", "connect"]) {
    test(`${connection} before child markup arrives waits for the complete workspace and initializes once`, async () => {
        const session = [{ url: "https://saved.example/", title: "Saved page", visitedAt: 1 }];
        const app = await fixture({ connection, empty: true, initial: JSON.stringify({ version: 1, saveVisits: true, session }) });
        try {
            assert.equal(app.root.isConnected, true);
            assert.ok(app.root instanceof app.window.customElements.get("nebula-browser"));
            assert.equal(app.root.children.length, 0);
            assert.equal(app.state.intervals.size, 0);
            assertNoBrowsing(app);

            // Simulate separate parser chunks, with storage already able to settle
            // before data-restore (the original null.hidden crash) and later controls exist.
            const split = markup.indexOf("<div data-restore");
            assert.ok(split > 0);
            await app.appendMarkup(markup.slice(0, split));
            assert.ok(app.query("[data-tabs]"));
            assert.equal(app.query("[data-restore]"), null);
            assert.equal(app.root.querySelectorAll('[role="tab"]').length, 0);
            assert.equal(app.state.intervals.size, 0);
            assertNoBrowsing(app);

            await app.appendMarkup(markup.slice(split));
            assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1);
            assert.equal(app.query("[data-restore]").hidden, false);
            assert.equal(app.query("[data-save-visits]").checked, true);
            assert.equal(app.query("[data-empty]").hidden, false);
            assert.equal(app.state.intervals.size, 1);
            assertNoBrowsing(app);

            app.define();
            app.define();
            app.root.connectedCallback();
            await app.appendMarkup("<div></div>");
            assert.deepEqual(app.state.reads, ["browserWorkspace"]);
            assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1);
            assert.equal(app.state.intervals.size, 1);
            await app.click("new-tab");
            assert.equal(app.root.querySelectorAll('[role="tab"]').length, 2);
            assertNoBrowsing(app);
        } finally { app.close(); }
    });
}

test("storage failure before child markup arrives still initializes a usable unsaved workspace", async () => {
    const app = await fixture({ empty: true, read: async () => { throw new Error("Device storage failed"); } });
    try {
        await app.appendMarkup();
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1);
        assert.equal(app.query("[data-save-visits]").checked, false);
        assert.equal(app.query("[data-restore]").hidden, true);
        assert.match(app.query("[data-status]").textContent, /storage is unavailable/i);
        assert.equal(app.state.intervals.size, 1);
        assertNoBrowsing(app);
        await app.go("https://working.example/");
        assert.deepEqual(app.state.navigations, ["https://working.example/"]);
        assert.equal(app.state.frames.length, 1);
    } finally { app.close(); }
});

for (const outcome of ["resolve", "reject"]) {
    test(`storage ${outcome} after disconnection cannot initialize or mutate the detached workspace`, async () => {
        const pending = deferred();
        const app = await fixture({ read: () => pending.promise });
        const mutations = [];
        const observer = new app.window.MutationObserver((records) => mutations.push(...records));
        try {
            assert.deepEqual(app.state.reads, ["browserWorkspace"]);
            app.root.remove();
            observer.observe(app.root, { attributes: true, childList: true, characterData: true, subtree: true });
            if (outcome === "resolve") pending.resolve(JSON.stringify({ version: 1, saveVisits: true }));
            else pending.reject(new Error("Storage failed after disconnect"));
            await settle();
            assert.equal(mutations.length, 0);
            assert.equal(app.root.querySelectorAll('[role="tab"]').length, 0);
            assert.equal(app.query("[data-save-visits]").checked, false);
            assert.equal(app.state.intervals.size, 0);
            await app.click("new-tab");
            assert.equal(app.root.querySelectorAll('[role="tab"]').length, 0);
            assertNoBrowsing(app);
        } finally { pending.resolve(null); observer.disconnect(); app.close(); }
    });
}

for (const outcome of ["resolve", "reject"]) {
    test(`a stale storage ${outcome} cannot replace a reconnected workspace's data or status`, async () => {
        const old = deferred();
        const next = deferred();
        const current = { url: "https://current.example/", title: "Current bookmark", visitedAt: 2 };
        const app = await fixture({ read: (index) => index === 1 ? old.promise : next.promise });
        try {
            app.root.remove();
            await app.connect();
            assert.deepEqual(app.state.reads, ["browserWorkspace", "browserWorkspace"]);
            next.resolve(JSON.stringify({ version: 1, saveVisits: false, bookmarks: [current] }));
            await settle();
            await app.click("bookmarks");
            const status = app.query("[data-status]").textContent;
            assert.equal(app.query('[data-action="open-page"]').dataset.url, current.url);

            if (outcome === "resolve") {
                old.resolve(JSON.stringify({ version: 1, saveVisits: true, bookmarks: [
                    { url: "https://stale.example/", title: "Stale bookmark", visitedAt: 1 },
                ] }));
            } else old.reject(new Error("Old connection's storage failed"));
            await settle();
            assert.equal(app.query("[data-status]").textContent, status);
            // Re-render from the live data, not just the DOM produced before the old read settled.
            await app.click("bookmarks");
            assert.deepEqual(Array.from(app.root.querySelectorAll('[data-action="open-page"]'), (button) => button.dataset.url), [current.url]);
            assert.equal(app.query("[data-save-visits]").checked, false);
            assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1);
            assert.equal(app.state.intervals.size, 1);
            assertNoBrowsing(app);
        } finally { old.resolve(null); next.resolve(null); await settle(); app.close(); }
    });
}

test("disconnect while waiting for child markup cancels startup, and reconnect starts once", async () => {
    const app = await fixture({ empty: true });
    try {
        app.root.remove();
        await app.appendMarkup();
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 0);
        assert.equal(app.state.intervals.size, 0);
        assertNoBrowsing(app);
        await app.connect();
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1);
        assert.equal(app.state.intervals.size, 1);
        await app.click("new-tab");
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 2);
        assertNoBrowsing(app);
    } finally { app.close(); }
});

test("reconnect releases prior frames, restores one poller, and binds controls only once", async () => {
    const app = await fixture();
    try {
        await app.go("https://old.example/");
        assert.equal(app.state.frames.length, 1);
        assert.equal(app.state.intervals.size, 1);
        app.root.remove();
        assert.equal(app.state.frames.length, 0);
        assert.equal(app.root.querySelectorAll("iframe").length, 0);
        assert.equal(app.state.intervals.size, 0);
        await app.click("new-tab");
        await app.go("https://detached.example/");
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1);
        assert.deepEqual(app.state.navigations, ["https://old.example/"]);

        await app.connect();
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1);
        assert.equal(app.query("[data-address]").value, "");
        assert.equal(app.state.frames.length, 0);
        assert.equal(app.state.intervals.size, 1);
        await app.click("new-tab");
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 2);
        await app.go("https://fresh.example/");
        assert.deepEqual(app.state.navigations, ["https://old.example/", "https://fresh.example/"]);
        assert.equal(app.state.frames.length, 1);
        assert.equal(app.state.intervals.size, 1);
        assert.deepEqual(app.state.errors, []);
    } finally { app.close(); }
});
