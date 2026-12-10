import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { JSDOM } from "jsdom";
import ts from "typescript";
import { parseCustomWispUrl } from "./liveConnection.ts";

const source = await readFile(new URL("./connectionSettingsWorkspace.ts", import.meta.url), "utf8");
const markup = (await readFile(new URL("../components/ConnectionSettings.astro", import.meta.url), "utf8"))
    .split("<script>")[0]
    .replace(/^---[\s\S]*?---/, "");
const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const settle = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

async function fixture(initial = {}) {
    const dom = new JSDOM(markup, { url: "https://nebula.example/en_US/", runScripts: "outside-only" });
    const { window } = dom;
    const values = new Map(Object.entries({
        searchEngine: initial.searchEngine ?? "ddg",
        wispServer: initial.wispServer ?? "default",
        customWispUrl: initial.customWispUrl ?? "",
        transport: initial.transport ?? "libcurl",
    }));
    const state = {
        writes: [],
        liveApplies: [],
        tested: [],
        openedInternal: [],
    };
    const dependencies = {
        "./storage": {
            defaultStore: {
                async getVal(key) { return values.get(key) ?? null; },
                async setVal(key, val) {
                    state.writes.push([key, val]);
                    values.set(key, val);
                },
            },
        },
        "./settings": {
            Settings: {
                proxy: {
                    async searchEngine(s) { state.writes.push(["searchEngine", s]); values.set("searchEngine", s); },
                    async wisp(s) { state.writes.push(["wispServer", s]); values.set("wispServer", s); },
                    async transport(t) { state.writes.push(["transport", t]); values.set("transport", t); },
                },
            },
        },
        "./values": {
            SettingsVals: {
                proxy: {
                    searchEngine: "searchEngine",
                    wispServer: "wispServer",
                    transport: { key: "transport" },
                },
            },
            WispServers: { default: "wss://wisp.freewisp.org/" },
            preferredWispServer: (v) => v || "default",
        },
        "./liveConnection": {
            parseCustomWispUrl,
            async testWispSelection(choice, customUrl, _signal, onProgress) {
                state.tested.push({ choice, customUrl });
                onProgress?.("Connecting to the selected Wisp server…");
                if (initial.failTest) throw new Error("The server could not be reached.");
                return { latencyMs: 42, url: customUrl ?? "wss://wisp.freewisp.org/" };
            },
            async applyLiveProxyConnection() {
                const wispChoice = values.get("wispServer") ?? "default";
                const transportType = values.get("transport") ?? "libcurl";
                const wispUrl = wispChoice === "custom" ? values.get("customWispUrl") : "wss://wisp.freewisp.org/";
                const res = { applied: true, wispChoice, transportType, wispUrl };
                state.liveApplies.push(res);
                return res;
            },
        },
    };
    const context = dom.getInternalVMContext();
    context.Error = Error;
    context.exports = {};
    context.require = (name) => {
        assert.ok(name in dependencies, `Unexpected dependency ${name}`);
        return dependencies[name];
    };
    vm.runInContext(compiled, context);
    context.exports.defineConnectionSettings();
    await settle();
    const root = window.document.querySelector("sf-connection-settings");
    root.addEventListener("sf:open-internal", (ev) => state.openedInternal.push(ev.detail.sf));
    return {
        window, root, state,
        q: (sel) => root.querySelector(sel),
        close: () => { root.remove(); window.close(); },
    };
}

test("parseCustomWispUrl accepts ws/wss URLs and rejects invalid ones", () => {
    assert.equal(parseCustomWispUrl("  wss://wisp.example/wisp/  "), "wss://wisp.example/wisp/");
    assert.equal(parseCustomWispUrl("ws://127.0.0.1:4000/wisp/"), "ws://127.0.0.1:4000/wisp/");
    for (const bad of ["", "https://example.com/", "wss://user:pass@example.com/wisp/", "wss://example.com/wisp/#frag", "not-a-url"]) {
        assert.throws(() => parseCustomWispUrl(bad), Error, bad);
    }
});

test("in-browser connection settings hydrate, validate, test, and hot-swap live transport without reload", async () => {
    const app = await fixture({ searchEngine: "bing", wispServer: "default", transport: "libcurl" });
    try {
        assert.equal(app.q("[data-search-select]").value, "bing");
        assert.equal(app.q("[data-wisp-select]").value, "default");
        assert.equal(app.q("[data-transport-select]").value, "libcurl");
        assert.equal(app.q("[data-wisp-custom-wrap]").hidden, true);
        assert.equal(app.q("[data-summary-engine]").textContent, "Bing");

        // Switch to custom Wisp URL and reject an invalid https:// URL before saving.
        app.q("[data-wisp-select]").value = "custom";
        app.q("[data-wisp-select]").dispatchEvent(new app.window.Event("change", { bubbles: true }));
        assert.equal(app.q("[data-wisp-custom-wrap]").hidden, false);

        app.q("[data-wisp-custom]").value = "https://bad.example/wisp/";
        app.q('[data-action="save-wisp"]').click();
        await settle();
        assert.equal(app.state.liveApplies.length, 0);
        assert.match(app.q("[data-wisp-feedback]").textContent, /ws:\/\/ or wss:\/\//);

        // Test a valid custom Wisp server (must not save or apply live).
        app.q("[data-wisp-custom]").value = "wss://custom.example/wisp/";
        app.q('[data-action="test-wisp"]').click();
        await settle();
        assert.equal(app.state.tested.length, 1);
        assert.equal(app.state.liveApplies.length, 0);
        assert.match(app.q("[data-wisp-feedback]").textContent, /42 ms/);

        // Save custom Wisp server -> persists and hot-swaps live transport.
        app.q('[data-action="save-wisp"]').click();
        await settle();
        assert.equal(app.state.liveApplies.length, 1);
        assert.equal(app.state.liveApplies[0].wispUrl, "wss://custom.example/wisp/");
        assert.match(app.q("[data-wisp-feedback]").textContent, /applied live/);

        // Switch transport to Epoxy -> persists and hot-swaps live transport.
        app.q("[data-transport-select]").value = "epoxy";
        app.q('[data-action="save-transport"]').click();
        await settle();
        assert.equal(app.state.liveApplies.length, 2);
        assert.equal(app.state.liveApplies[1].transportType, "epoxy");
        assert.equal(app.q("[data-summary-transport]").textContent, "Epoxy");

        // Quick-navigation chip emits sf:open-internal for Appearance.
        app.q('[data-action="open-internal"][data-sf="settings"]').click();
        assert.deepEqual(app.state.openedInternal, ["settings"]);
    } finally {
        app.close();
    }
});
