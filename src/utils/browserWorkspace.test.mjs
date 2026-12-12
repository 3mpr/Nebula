import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { JSDOM } from "jsdom";
import * as browserData from "./browserData.ts";
import { partnerBrowserUrl } from "./aiPartner.ts";
import { spaceGamesUrl } from "./space-origin.ts";
import * as agentTools from "./agentTools.ts";
import * as browserLink from "./browserLink.ts";
import { buildLensPrompt, LENS_PRESETS } from "./tabCapture.ts";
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
const componentSource = await readFile(new URL("../components/BrowserWorkspace.astro", import.meta.url), "utf8");
const markup = componentSource.split("<script>")[0];
const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const settle = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };

async function fixture(initial = null, options = {}) {
    const dom = new JSDOM(markup, { url: options.url ?? "https://nebula.example/en_US/browser/", runScripts: "outside-only" });
    const { window } = dom;
    for (const [key, value] of Object.entries(options.localStorage ?? {})) {
        window.localStorage.setItem(key, value);
    }
    if (options.clientFetch) {
        window.client = { fetch: options.clientFetch };
        window.URL.createObjectURL = () => "blob:favicon-test";
    }
    const state = { raw: initial, navigations: [], reads: [], writes: [], zoomWrites: [], frames: [], proxyLoadTimers: [], pageNormalizationCandidates: 0 };
    const nativeSetTimeout = window.setTimeout.bind(window);
    window.setTimeout = (callback, delay, ...args) => {
        const id = nativeSetTimeout(callback, delay, ...args);
        if (delay === 30_000 && typeof callback === "function") {
            state.proxyLoadTimers.push({ id, callback, args });
        }
        return id;
    };
    const runtime = {
        frames: state.frames,
        config: { codec: { decode: decodeURIComponent } },
        wait: options.wait ?? (async () => {}),
        createFrame(element) {
            const frame = {
                controller: runtime, element, prefix: `/study/science/${state.frames.length}/`,
                go(url) { state.navigations.push(url); },
                back() { state.navigations.push("back"); },
                forward() { state.navigations.push("forward"); },
                reload() { state.navigations.push("reload"); },
            };
            state.frames.push(frame);
            return frame;
        },
    };
    const dependencies = {
        "./storage": { defaultStore: {
            async getVal(key) {
                state.reads.push(key);
                if (key === "browserWorkspaceZoom") return options.hostZoom ?? null;
                return key === "browserWorkspace" ? state.raw : options.engine ?? null;
            },
            async setVal(key, value) {
                if (key === "browserWorkspaceZoom") {
                    state.zoomWrites.push(value);
                    options.hostZoom = value;
                    return;
                }
                state.writes.push(value);
                if (options.write) await options.write(value, state.writes.length);
                state.raw = value;
            },
        } },
        "./values": {
            SearchEngines: { ddg: "https://duckduckgo.com/?q=%s", other: "https://search.example/?q=%s" },
            SettingsVals: { proxy: { searchEngine: "searchEngine" } },
        },
        "./proxyContext-ready": { waitForProxyController: async () => runtime },
        "./tabCapture": {
            captureTabImage: async () => "data:image/jpeg;base64,AAAA",
            LENS_PRESETS,
            buildLensPrompt,
            findLensElementAtPoint: options.findLensElementAtPoint ?? (() => null),
            captureLensSelection: options.captureLensSelection ?? (async (_iframe, _stage, _rect, meta) => ({
                dataUrl: "data:image/jpeg;base64,LENS",
                extractedText: "Solve 2x + 5 = 13",
                imageAlts: [],
                pageTitle: meta.pageTitle,
                pageUrl: meta.pageUrl,
                captureMode: "dom-canvas",
            })),
            captureScreenRegion: options.captureScreenRegion ?? (async () => "data:image/jpeg;base64,HDLENS"),
        },
        "./browserLink": browserLink,
        "./agentTools": agentTools,
        "./space-origin": { spaceGamesUrl },
        "astro:env/client": { SPACE_ORIGIN: "" },
        "./browserData": {
            ...browserData,
            savedPages(value, limit, includeFolder) {
                state.pageNormalizationCandidates += Array.isArray(value) ? value.length : 0;
                return browserData.savedPages(value, limit, includeFolder);
            },
        },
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
    Object.assign(dependencies, options.dependencies ?? {});
    const context = dom.getInternalVMContext();
    // Imported pure helpers and the simulated page share Error identity in production.
    context.Error = Error;
    context.exports = {};
    context.require = (name) => {
        assert.ok(name in dependencies, `Unexpected dependency ${name}`);
        return dependencies[name];
    };
    vm.runInContext(compiled, context);
    context.exports.defineBrowserWorkspace();
    await settle();
    const root = window.document.querySelector("nebula-browser");
    return {
        state, window, root, runtime,
        query: (selector) => root.querySelector(selector),
        async click(action) { root.querySelector(`[data-action="${action}"]`).click(); await settle(); },
        async go(value) {
            root.querySelector("[data-address]").value = value;
            root.querySelector("[data-address-form]").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
            await settle();
        },
        async saving(value) {
            const input = root.querySelector("[data-save-visits]");
            input.checked = value;
            input.dispatchEvent(new window.Event("change", { bubbles: true }));
            await settle();
        },
        async expireProxyLoad(index = state.proxyLoadTimers.length - 1) {
            const timer = state.proxyLoadTimers[index];
            assert.ok(timer, "a pending proxy frame load timer should be registered");
            window.clearTimeout(timer.id);
            timer.callback.apply(window, timer.args);
            await settle();
        },
        close() { root.remove(); dom.window.close(); },
    };
}

test("the tab strip stays width-constrained and hides its scrollbar at narrow desktop breakpoints", () => {
    assert.match(componentSource, /\.workspace-tabs\s*\{[^}]*max-width:\s*100%[^}]*overflow:\s*hidden/s);
    assert.match(componentSource, /\[data-tabs\]\s*\{[^}]*min-width:\s*0[^}]*scrollbar-width:\s*none/s);
    assert.match(componentSource, /\.workspace-new-tab\s*\{[^}]*flex:\s*0\s+0\s+30px/s);
    assert.match(componentSource, /\.workspace-tab-spacer\s*\{\s*display:\s*none/s, "spacer must not steal half the tab strip width");
    assert.match(componentSource, /@media\s*\(max-width:\s*640px\)[\s\S]*?\[data-tabs\]\s*\{[^}]*scroll-snap-type:\s*x\s+proximity/s);
    assert.match(componentSource, /is-vertical-tabs\s+\[data-tabs\]\s*\{[^}]*scrollbar-width:\s*thin/s);
    assert.doesNotMatch(componentSource, /@media\s*\(max-width:\s*640px\)[\s\S]*?\.workspace-status-row\s*\{\s*display:\s*none/, "status feedback stays visible on mobile");
    assert.doesNotMatch(componentSource, /\.workspace-site-icon\s*\{\s*display:\s*none/, "site-info trigger stays visible on mobile");
});

test("workspace starts without contacting or saving any destination", async () => {
    const app = await fixture();
    try {
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1);
        assert.equal(app.root.querySelectorAll("iframe").length, 0);
        assert.deepEqual(app.state.navigations, []);
        assert.deepEqual(app.state.writes, []);
        assert.equal(app.query("[data-save-visits]").checked, false);
    } finally { app.close(); }
});

test("the new-tab search uses the same validated proxy navigation as the omnibox", async () => {
    const app = await fixture(null, { engine: "other" });
    try {
        const input = app.query("[data-newtab-address]");
        const form = app.query("[data-newtab-form]");
        input.value = "a new tab search";
        form.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        assert.deepEqual(app.state.navigations, ["https://search.example/?q=a%20new%20tab%20search"]);
        assert.equal(app.query("[data-address]").value, app.state.navigations[0]);
        assert.equal(app.query("[data-empty]").hidden, true);
        await app.click("new-tab");
        input.value = "javascript:alert(1)";
        form.dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        assert.equal(app.state.navigations.length, 1);
        assert.match(app.query("[data-status]").textContent, /HTTP and HTTPS/);
        assert.equal(app.query("[data-empty]").hidden, false);
    } finally { app.close(); }
});

test("new-tab shortcuts remain local until clicked, then open through the proxy", async () => {
    const app = await fixture();
    try {
        assert.equal(app.root.querySelectorAll('[data-action="open-shortcut"]').length, 6);
        assert.equal(app.query("[data-shortcuts] img, [data-shortcuts] iframe"), null);
        assert.deepEqual(app.state.navigations, []);
        assert.deepEqual(app.state.writes, []);
        const button = app.query('[data-action="open-shortcut"]');
        const destination = button.dataset.url;
        // Clicking an icon child must work just like clicking the whole tile.
        button.querySelector("span").dispatchEvent(new app.window.MouseEvent("click", { bubbles: true }));
        await settle();
        assert.deepEqual(app.state.navigations, [destination]);
        assert.equal(app.state.frames.length, 1);
    } finally { app.close(); }
});

test("the bookmarks bar and new-tab shortcuts reflect bounded local bookmarks", async () => {
    const bookmarks = Array.from({ length: 10 }, (_, index) => ({
        url: `https://saved${index}.example/`, title: index ? `Saved ${index}` : '<img src=x onerror="alert(1)">', visitedAt: index,
    }));
    const app = await fixture(JSON.stringify({ version: 1, bookmarks }));
    try {
        assert.equal(app.root.querySelectorAll('[data-action="open-bookmark"]').length, 6);
        assert.equal(app.root.querySelectorAll('[data-action="open-shortcut"]').length, 8);
        assert.equal(app.query("[data-shortcuts] img, [data-bookmarks-bar] img"), null);
        assert.match(app.query("[data-shortcuts]").textContent, /<img src=x/);
        await app.click("open-bookmark");
        assert.deepEqual(app.state.navigations, [bookmarks[0].url]);
        const star = app.query('[data-action="bookmark"] svg');
        assert.equal(app.query('[data-action="bookmark"]').getAttribute("aria-pressed"), "true");
        await app.click("bookmark");
        assert.equal(app.query('[data-action="bookmark"] svg'), star, "bookmark state does not replace its icon");
        assert.equal(app.query("[data-bookmark-pop]").hidden, false, "star on a saved page opens the editor instead of deleting");
        assert.equal(app.query('[data-action="bookmark"]').getAttribute("aria-pressed"), "true");
        await app.click("bookmark-remove");
        assert.equal(app.query('[data-action="bookmark"]').getAttribute("aria-pressed"), "false");
        assert.equal(app.query('[data-action="open-bookmark"]').dataset.url, bookmarks[1].url);
        assert.equal(app.query('[data-action="open-shortcut"]').dataset.url, bookmarks[1].url);
        assert.equal(JSON.parse(app.state.raw).bookmarks.length, 9);
    } finally { app.close(); }
});

test("navigation controls and selected tab styling follow the active tab", async () => {
    const app = await fixture();
    try {
        for (const action of ["back", "forward", "reload"]) assert.equal(app.query(`[data-action="${action}"]`).disabled, true);
        await app.go("one.example");
        assert.equal(app.query('[data-action="back"]').disabled, true, "single-entry history: nothing to go back to");
        assert.equal(app.query('[data-action="forward"]').disabled, true);
        assert.equal(app.query('[data-action="reload"]').disabled, false);
        await app.go("https://one.example/other");
        assert.equal(app.query('[data-action="back"]').disabled, false, "second entry enables Back");
        assert.equal(app.query('[data-action="forward"]').disabled, true);
        await app.click("new-tab");
        assert.equal(app.query('[data-action="reload"]').disabled, true);
        assert.equal(app.root.querySelectorAll(".workspace-tab.is-active").length, 1);
        assert.equal(app.query('.workspace-tab.is-active [role="tab"]').getAttribute("aria-selected"), "true");
        assert.ok(app.query('[role="tab"] svg[aria-hidden="true"]'));
    } finally { app.close(); }
});

test("side panels and the browser menu are keyboard dismissible without navigating", async () => {
    const app = await fixture();
    try {
        await app.click("show-bookmarks");
        assert.equal(app.query("[data-library]").hidden, false);
        app.query("[data-filter]").dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.equal(app.query("[data-library]").hidden, true);
        assert.equal(app.window.document.activeElement, app.query('[data-action="bookmarks"]'));
        const menu = app.query(".workspace-menu");
        menu.open = true;
        await app.click("show-history");
        assert.equal(menu.open, false);
        assert.equal(app.query("[data-library-title]").textContent, "History");
        menu.open = true;
        menu.querySelector("summary").dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.equal(menu.open, false);
        app.root.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true, cancelable: true }));
        assert.equal(app.window.document.activeElement, app.query("[data-address]"));
        assert.deepEqual(app.state.navigations, []);
    } finally { app.close(); }
});

test("the AI partner link opens its destination in a proxied Superfission browser frame", async () => {
    for (const lang of ["en_US", "jp"]) {
        const app = await fixture(null, { url: new URL(partnerBrowserUrl(lang), "https://nebula.example").href });
        try {
            assert.deepEqual(app.state.navigations, ["https://gpt.crax.lol/"]);
            assert.equal(app.state.frames.length, 1);
            assert.equal(app.query("[data-address]").value, "https://gpt.crax.lol/");
            assert.equal(app.query("iframe").getAttribute("src"), null);
            assert.equal(new URL(app.window.location.href).origin, "https://nebula.example");
            assert.equal(JSON.parse(app.state.raw).history.length, 0);
        } finally { app.close(); }
    }
});

test("the AI chat destination opens in a dedicated panel without app chrome or proxying", async () => {
    for (const lang of ["en_US", "jp"]) {
        const app = await fixture(null, { url: `https://nebula.example/${lang}/browser/?url=${encodeURIComponent(`/${lang}/ai/`)}` });
        try {
            assert.deepEqual(app.state.navigations, []);
            assert.equal(app.state.frames.length, 0);
            assert.equal(app.query("iframe"), null);
            assert.ok(app.query(".workspace-ai-panel"));
            assert.ok(app.query(".workspace-ai-panel aichat, .workspace-ai-panel nebula-ai-chat"));
            assert.equal(app.query("[data-address]").value, "sf://ai");
            assert.equal(app.query('[role="tab"]').getAttribute("aria-label"), "AI chat");
            assert.equal(app.query("[data-empty]").hidden, true);
            assert.equal(app.query('[data-action="back"]').disabled, true);
            assert.match(app.query("[data-site-icon] path")?.getAttribute("d") ?? "", /M7 11V8/);
        } finally { app.close(); }
    }
    const app = await fixture();
    try {
        app.query('[data-action="open-app"][data-sf="ai"]').click();
        await settle();
        assert.deepEqual(app.state.navigations, []);
        assert.equal(app.state.frames.length, 0);
        assert.equal(app.query("iframe"), null);
        assert.ok(app.query(".workspace-ai-panel"));
    } finally { app.close(); }
});

test("connection settings open in a dedicated native panel inside the browser without proxying", async () => {
    const app = await fixture();
    try {
        app.query('[data-action="open-app"][data-sf="connection"]').click();
        await settle();
        assert.deepEqual(app.state.navigations, []);
        assert.equal(app.state.frames.length, 0);
        assert.equal(app.query("iframe"), null);
        const panel = app.query(".workspace-connection-panel");
        assert.ok(panel, "Connection settings should open in a dedicated native panel");
        assert.equal(app.query("[data-address]").value, "sf://connection");
        assert.equal(app.query('[role="tab"]').getAttribute("aria-label"), "Connection settings");
        assert.equal(app.query("[data-empty]").hidden, true);

        // Re-opening sf://connection reuses the same panel instead of duplicating.
        await app.go("sf://connection");
        assert.equal(app.query(".workspace-connection-panel"), panel);

        // Native panel can switch to another internal sf:// tab via sf:open-internal.
        panel.dispatchEvent(new app.window.CustomEvent("sf:open-internal", { detail: { sf: "ai" }, bubbles: true }));
        await settle();
        assert.equal(app.query("[data-address]").value, "sf://ai");
        assert.ok(app.query(".workspace-ai-panel"));
    } finally { app.close(); }
});

test("internal destinations keep the package prefix on CDN-hosted builds", async () => {
    const catalog = "https://cdn.jsdelivr.net/gh/3mpr/Nebula@abc/dist/en_US/catalog/";
    const app = await fixture(null, { url: `https://cdn.jsdelivr.net/gh/3mpr/Nebula@abc/dist/en_US/browser/index.xml?url=${encodeURIComponent(catalog)}` });
    try {
        assert.deepEqual(app.state.navigations, []);
        assert.equal(app.state.frames.length, 0);
        assert.equal(app.query("iframe").getAttribute("src"), "https://cdn.jsdelivr.net/gh/3mpr/Nebula@abc/dist/en_US/catalog/index.xml#nebula-embed");
    } finally { app.close(); }
    const jpCatalog = "https://cdn.jsdelivr.net/gh/3mpr/Nebula@abc/dist/jp/catalog/";
    const crossLocale = await fixture(null, { url: `https://cdn.jsdelivr.net/gh/3mpr/Nebula@abc/dist/en_US/browser/index.xml?url=${encodeURIComponent(jpCatalog)}` });
    try {
        assert.equal(crossLocale.query("iframe").getAttribute("src"), "https://cdn.jsdelivr.net/gh/3mpr/Nebula@abc/dist/jp/catalog/index.xml#nebula-embed");
    } finally { crossLocale.close(); }
});

test("sf:// addresses open internal pages in plain tabs and games proxied", async () => {
    const ai = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent("sf://ai")}` });
    try {
        assert.deepEqual(ai.state.navigations, []);
        assert.equal(ai.state.frames.length, 0);
        assert.equal(ai.query("iframe"), null);
        assert.ok(ai.query(".workspace-ai-panel"));
        assert.equal(ai.query("[data-address]").value, "sf://ai");
    } finally { ai.close(); }
    const games = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent("sf://games")}` });
    try {
        assert.deepEqual(games.state.navigations, ["https://gointospace.app/?view=games"]);
        assert.equal(games.state.frames.length, 1);
        assert.equal(games.query("[data-address]").value, "sf://games");
    } finally { games.close(); }
    const app = await fixture();
    try {
        await app.go("sf://catalog");
        assert.deepEqual(app.state.navigations, []);
        assert.equal(app.state.frames.length, 0);
        assert.equal(app.query("iframe").getAttribute("src"), "https://nebula.example/en_US/catalog/?page=1#nebula-embed");
        assert.equal(app.query("[data-address]").value, "sf://catalog");
        await app.go("sf://settings");
        assert.equal(app.query("[data-address]").value, "sf://settings");
        assert.ok([...app.root.querySelectorAll("iframe")].some((f) => /settings\/appearance\/#nebula-embed$/.test(f.getAttribute("src") ?? "")));
        await app.go("sf://evil/");
        assert.match(app.query("[data-status]").textContent, /Unknown Superfission address/);
        assert.equal(app.state.frames.length, 0);
    } finally { app.close(); }
});

test("sharing a tab attaches its capture to the AI panel", async () => {
    const app = await fixture();
    try {
        await app.go("https://example.com/");
        await app.click("share-to-ai");
        await settle();
        assert.ok(app.query(".workspace-ai-panel"));
        const host = app.query(".workspace-ai-panel > *");
        assert.deepEqual(JSON.parse(JSON.stringify(host.__sfPendingImages)), ["data:image/jpeg;base64,AAAA"]);
        assert.equal(app.query("[data-address]").value, "sf://ai");
    } finally { app.close(); }
});

test("Superfission Lens selects a region on the active tab and opens a docked side-by-side AI panel", async () => {
    const app = await fixture();
    try {
        // Without a loaded webpage tab, Lens stays closed with a helpful status.
        await app.click("lens-start");
        assert.equal(app.query("[data-lens-overlay]").hidden, true);
        assert.match(app.query("[data-status]").textContent, /Open a webpage tab first/i);

        // Open a webpage tab and launch Superfission Lens.
        await app.go("https://math.example/quiz");
        await app.click("lens-start");
        assert.equal(app.query("[data-lens-overlay]").hidden, false);
        assert.equal(app.query('[data-action="lens-start"]').getAttribute("aria-pressed"), "true");

        // Select full page -> floating action bar appears with thumbnail & Copy text.
        await app.click("lens-full-page");
        await settle();
        assert.equal(app.query("[data-lens-actions]").hidden, false);
        assert.equal(app.query("[data-lens-thumb]").getAttribute("src"), "data:image/jpeg;base64,LENS");
        assert.equal(app.query("[data-lens-copy-btn]").hidden, false);

        // Optional HD screen crop upgrades the selection image in place.
        await app.click("lens-screen-crop");
        await settle();
        assert.equal(app.query("[data-lens-thumb]").getAttribute("src"), "data:image/jpeg;base64,HDLENS");

        // Listen for the Lens query dispatched to the docked AI panel.
        let receivedLensEvent = null;
        app.root.addEventListener("sf:ai-lens-query", (ev) => { receivedLensEvent = ev.detail; });

        // Click "Solve" -> closes Lens overlay, keeps the webpage tab active,
        // and docks the AI panel side-by-side!
        app.query('[data-action="lens-preset"][data-preset="solve"]').click();
        await settle();
        assert.equal(app.query("[data-lens-overlay]").hidden, true);
        assert.equal(app.query("[data-address]").value, "https://math.example/quiz", "stays on the webpage tab");
        assert.equal(app.query("[data-stage]").classList.contains("is-lens-docked"), true);
        const panel = app.query(".workspace-ai-panel");
        assert.ok(panel);
        assert.equal(panel.classList.contains("is-docked"), true);
        assert.equal(panel.hidden, false);
        assert.ok(receivedLensEvent, "dispatches sf:ai-lens-query");
        assert.equal(receivedLensEvent.dataUrl, "data:image/jpeg;base64,HDLENS");
        assert.equal(receivedLensEvent.autoSend, true);
        assert.match(receivedLensEvent.prompt, /Solve or answer/i);
        assert.match(receivedLensEvent.prompt, /Solve 2x \+ 5 = 13/);

        // Expanding to full tab reuses the exact same AI panel without reparenting.
        await app.click("lens-expand");
        await settle();
        assert.equal(app.query("[data-address]").value, "sf://ai");
        assert.equal(app.query(".workspace-ai-panel"), panel, "reuses the exact same AI panel");
        assert.equal(panel.classList.contains("is-docked"), false);
        assert.equal(app.query("[data-stage]").classList.contains("is-lens-docked"), false);
    } finally { app.close(); }
});

test("own Superfission sections are never proxied into a frame", async () => {
    // Bare /browser/ opens the workspace home tab without creating any frame.
    const browserApp = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent("https://nebula.example/en_US/browser/")}` });
    try {
        assert.deepEqual(browserApp.state.navigations, []);
        assert.equal(browserApp.state.frames.length, 0);
        assert.equal(browserApp.query("iframe"), null);
    } finally { browserApp.close(); }
    // /en_US/games/ resolves into the proxied Space games tab (sf://games)
    // without a top-level page reload.
    const gamesApp = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent("https://nebula.example/en_US/games/")}` });
    try {
        assert.equal(gamesApp.query("[data-address]").value, "sf://games");
        assert.ok(gamesApp.state.navigations.some((u) => String(u).includes("gointospace.app")));
    } finally { gamesApp.close(); }
    for (const path of ["/en_US/catalog/?page=1", "/jp/settings/appearance/"]) {
        const app = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent(`https://nebula.example${path}`)}` });
        try {
            assert.deepEqual(app.state.navigations, []);
            assert.equal(app.state.frames.length, 0);
            assert.match(app.query("iframe").getAttribute("src"), /#nebula-embed$/);
            assert.equal(app.query("iframe").name, "superfission-embed");
        } finally { app.close(); }
    }
    const connApp = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent("https://nebula.example/jp/settings/pr/")}` });
    try {
        assert.deepEqual(connApp.state.navigations, []);
        assert.equal(connApp.state.frames.length, 0);
        assert.equal(connApp.query("iframe"), null);
        assert.ok(connApp.query(".workspace-connection-panel"));
        assert.equal(connApp.query("[data-address]").value, "sf://connection");
    } finally { connApp.close(); }
    const aiApp = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent("https://nebula.example/en_US/ai/")}` });
    try {
        assert.deepEqual(aiApp.state.navigations, []);
        assert.equal(aiApp.state.frames.length, 0);
        assert.equal(aiApp.query("iframe"), null);
        assert.ok(aiApp.query(".workspace-ai-panel"));
    } finally { aiApp.close(); }
    const app = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent("/en_US/evil/")}` });
    try {
        assert.deepEqual(app.state.navigations, []);
        assert.equal(app.query("iframe"), null);
        assert.match(app.query("[data-status]").textContent, /browser link is invalid/);
    } finally { app.close(); }
});

test("explicit browser links reject searches, executable URLs, and embedded credentials", async () => {
    for (const destination of ["", "search terms", "example.com", "//example.com", "javascript:alert(1)", "data:text/html,hello", "file:///etc/hosts", "https://user:secret@example.com/", "https://example.com/" + "x".repeat(4096)]) {
        const app = await fixture(null, { url: `https://nebula.example/en_US/browser/?url=${encodeURIComponent(destination)}` });
        try {
            assert.deepEqual(app.state.navigations, []);
            assert.equal(app.state.frames.length, 0);
            assert.match(app.query("[data-status]").textContent, /browser link is invalid/);
            assert.doesNotMatch(app.query("[data-status]").textContent, /secret/);
        } finally { app.close(); }
    }
});

test("navigation is HTTPS-first, blocks unsafe schemes, and reuses a tab frame", async () => {
    const app = await fixture(null, { engine: "__proto__" });
    try {
        await app.go("javascript:alert(1)");
        assert.equal(app.state.frames.length, 0);
        assert.match(app.query("[data-status]").textContent, /HTTP and HTTPS/);
        await app.go("example.com");
        await app.go("search terms");
        assert.deepEqual(app.state.navigations, ["https://example.com/", "https://duckduckgo.com/?q=search%20terms"]);
        assert.equal(app.state.frames.length, 1);
        assert.equal(JSON.parse(app.state.raw).history.length, 0);
        assert.equal(JSON.parse(app.state.raw).session.length, 0);
    } finally { app.close(); }
});

test("direct web addresses bypass search-engine storage while searches read the current preference", async () => {
    const options = { engine: "ddg" };
    const app = await fixture(null, options);
    try {
        await app.go(" https://example.com/path ");
        await app.go("http://two.example/");
        await app.go("third.example/path");
        assert.equal(app.state.reads.filter((key) => key === "searchEngine").length, 0);
        await app.go("first search");
        options.engine = "other";
        await app.go("second search");
        assert.equal(app.state.reads.filter((key) => key === "searchEngine").length, 2);
        assert.deepEqual(app.state.navigations, [
            "https://example.com/path", "http://two.example/", "https://third.example/path",
            "https://duckduckgo.com/?q=first%20search", "https://search.example/?q=second%20search",
        ]);
    } finally { app.close(); }
});

test("a stalled proxy navigation times out visibly and can be retried without recreating the workspace", async () => {
    const app = await fixture();
    try {
        await app.go("slow.example/path");
        assert.deepEqual(app.state.navigations, ["https://slow.example/path"]);
        assert.equal(app.query("[data-load-error]").hidden, true);
        assert.ok(app.state.proxyLoadTimers.length > 0, "proxy navigation has a bounded iframe-load timer");
        app.query("iframe").dispatchEvent(new app.window.Event("load"));
        assert.equal(app.query("[data-load-error]").hidden, true, "an initial about:blank load does not finish the real navigation");

        await app.expireProxyLoad();
        assert.equal(app.query("[data-load-error]").hidden, false);
        assert.match(app.query("[data-load-error-message]").textContent, /took too long/);
        assert.match(app.query("[data-status]").textContent, /timed out/);
        assert.equal(app.root.querySelectorAll("[role=\"tab\"]").length, 1, "timeout keeps the workspace tab available");

        await app.click("retry-navigation");
        assert.deepEqual(app.state.navigations, ["https://slow.example/path", "https://slow.example/path"]);
        assert.equal(app.query("[data-load-error]").hidden, true);
        assert.ok(app.query(".workspace-tab-loading"), "retry shows an active loading indicator");
    } finally { app.close(); }
});

test("a stalled internal sf:// page times out visibly and re-entering the route retries it", async () => {
    const app = await fixture();
    try {
        await app.go("sf://catalog");
        assert.match(app.query("iframe").getAttribute("src"), /catalog/);
        assert.equal(app.query("[data-load-error]").hidden, true);
        await app.expireProxyLoad();
        assert.equal(app.query("[data-load-error]").hidden, false, "internal iframe stall surfaces the error panel");
        await app.go("sf://catalog");
        assert.equal(app.query("[data-load-error]").hidden, true, "re-entering a failed internal route retries instead of reselecting the dead frame");
        assert.match(app.query("iframe").getAttribute("src"), /catalog/);
    } finally { app.close(); }
});

test("page context menu resolves proxied links and images inside the frame", async () => {
    const app = await fixture();
    try {
        await app.go("https://first.example/article");
        const iframe = app.query("iframe");
        const prefix = "/study/science/0/";
        const proxied = (u) => `https://nebula.example${prefix}${encodeURIComponent(u)}`;
        const doc = iframe.contentDocument;
        doc.body.innerHTML = `<a href="${proxied("https://target.example/page")}"><span id="linktext">go</span></a><img id="pic" src="${proxied("https://img.example/cat.png")}"><input id="field">`;
        Object.defineProperty(iframe, "contentWindow", {
            configurable: true,
            value: {
                location: {
                    origin: "https://nebula.example",
                    pathname: `${prefix}${encodeURIComponent("https://first.example/article")}`,
                    href: `https://nebula.example${prefix}${encodeURIComponent("https://first.example/article")}`,
                },
                getSelection: () => ({ toString: () => "" }),
            },
        });
        Object.defineProperty(iframe, "contentDocument", { configurable: true, value: doc });
        // Capture the bridge listeners registered on load; JSDOM events cannot
        // forge isTrusted, so invoke the real handler with a trusted fake event.
        const docHandlers = {};
        const originalAdd = doc.addEventListener.bind(doc);
        doc.addEventListener = (type, handler, options) => {
            (docHandlers[type] ??= []).push(handler);
            return originalAdd(type, handler, options);
        };
        iframe.dispatchEvent(new app.window.Event("load"));
        await settle();

        const menu = app.query("[data-page-menu]");
        assert.ok(menu, "page menu markup exists");
        const contextHandlers = docHandlers["contextmenu"] ?? [];
        assert.ok(contextHandlers.length >= 1, "frame contextmenu bridge registered on load");
        const trustedContext = (target, trusted = true) => {
            const evt = {
                isTrusted: trusted,
                defaultPrevented: false,
                target,
                clientX: 10,
                clientY: 10,
                preventDefault() { this.defaultPrevented = true; },
                stopPropagation() {},
                composedPath() { return [target]; },
            };
            for (const handler of contextHandlers) handler(evt);
            return evt;
        };

        // Link right-click opens the menu with link actions only.
        trustedContext(doc.getElementById("linktext"));
        assert.equal(menu.hidden, false);
        assert.equal(app.query("[data-page-open-link]").hidden, false);
        assert.equal(app.query("[data-page-copy-link]").hidden, false);
        assert.equal(app.query("[data-page-open-image]").hidden, true);

        let copied = null;
        Object.defineProperty(app.window.navigator, "clipboard", {
            configurable: true,
            value: { writeText: async (text) => { copied = text; } },
        });
        await app.click("page-ctx-copy-link");
        assert.equal(copied, "https://target.example/page", "copies the decoded target, not the proxy URL");
        assert.equal(menu.hidden, true);

        // Image right-click shows image actions.
        trustedContext(doc.getElementById("pic"));
        assert.equal(menu.hidden, false);
        assert.equal(app.query("[data-page-open-image]").hidden, false);
        assert.equal(app.query("[data-page-open-link]").hidden, true);

        // Escape closes it; an untrusted synthetic event cannot reopen it.
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.equal(menu.hidden, true);
        trustedContext(doc.getElementById("linktext"), false);
        assert.equal(menu.hidden, true, "untrusted contextmenu events are ignored");

        // Editable fields keep the native menu.
        trustedContext(doc.getElementById("field"));
        assert.equal(menu.hidden, true, "no page menu inside form fields");
    } finally { app.close(); }
});

test("internal load validation rejects host error pages instead of showing a blank page", async () => {
    const app = await fixture();
    try {
        await app.go("sf://catalog");
        const iframe = app.query("iframe");
        const doc = app.window.document.implementation.createHTMLDocument("Catalog");
        doc.body.innerHTML = "<main>Catalog content</main>";
        const fakeWindow = (pathname) => ({
            location: { origin: "https://nebula.example", pathname, href: `https://nebula.example${pathname}` },
        });
        Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWindow("/en_US/catalog/index.html") });
        Object.defineProperty(iframe, "contentDocument", { configurable: true, value: doc });
        iframe.dispatchEvent(new app.window.Event("load"));
        await settle();
        assert.equal(app.query("[data-load-error]").hidden, true, "a real internal document loads cleanly");

        // Host error page at a mismatched path must fail visibly, not certify as success.
        doc.body.innerHTML = "Couldn't find the requested file /en_US/catalog/ in 3mpr/Superfission.";
        Object.defineProperty(iframe, "contentWindow", { configurable: true, value: fakeWindow("/404.html") });
        iframe.dispatchEvent(new app.window.Event("load"));
        await settle();
        assert.equal(app.query("[data-load-error]").hidden, false, "host error page surfaces the retry panel instead of a blank tab");

        // Retry through the address bar reloads the internal route.
        await app.go("sf://catalog");
        assert.equal(app.query("[data-load-error]").hidden, true);
        assert.match(app.query("iframe").getAttribute("src"), /catalog/);
    } finally { app.close(); }
});

test("sf://history and sf://bookmarks open the library sections", async () => {
    const app = await fixture();
    try {
        await app.go("sf://history");
        assert.equal(app.query("[data-library]").hidden, false);
        assert.equal(app.query("[data-library-title]").textContent, "History");
        await app.go("sf://bookmarks");
        assert.equal(app.query("[data-library-title]").textContent, "Bookmarks");
    } finally { app.close(); }
});

test("Ctrl+Tab and Ctrl+Shift+Tab cycle tabs", async () => {
    const app = await fixture();
    try {
        await app.go("one.example");
        await app.click("new-tab");
        await app.go("two.example");
        assert.equal(app.query("[data-address]").value, "https://two.example/");
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true }));
        assert.equal(app.query("[data-address]").value, "https://one.example/", "Ctrl+Tab wraps to the first tab");
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, shiftKey: true, bubbles: true }));
        assert.equal(app.query("[data-address]").value, "https://two.example/", "Ctrl+Shift+Tab wraps back");
    } finally { app.close(); }
});

test("tab and shortcut icons use favicons fetched through the proxy client", async () => {
    const fetches = [];
    const app = await fixture(null, {
        clientFetch: async (url) => {
            fetches.push(String(url));
            return new Response(new Blob(["x"], { type: "image/png" }), { headers: { "content-type": "image/png" } });
        },
    });
    try {
        const tick = async () => { await settle(); await new Promise((resolve) => setTimeout(resolve, 20)); await settle(); };
        for (let i = 0; i < 6; i++) await tick();
        const shortcutImg = app.query(".workspace-shortcut-favicon");
        assert.ok(shortcutImg, "shortcut tile shows the fetched favicon");
        assert.equal(shortcutImg.getAttribute("src"), "blob:favicon-test");
        assert.ok(fetches.some((url) => url === "https://www.google.com/favicon.ico"), "favicon fetched through the proxy client");

        await app.go("https://alpha.example/article");
        // Simulate the proxied frame load (fake frame.go never fires one).
        const tabIframe = app.query("iframe");
        const prefix = "/study/science/0/";
        Object.defineProperty(tabIframe, "contentWindow", {
            configurable: true,
            value: {
                location: {
                    origin: "https://nebula.example",
                    pathname: `${prefix}${encodeURIComponent("https://alpha.example/article")}`,
                    href: `https://nebula.example${prefix}${encodeURIComponent("https://alpha.example/article")}`,
                },
            },
        });
        Object.defineProperty(tabIframe, "contentDocument", {
            configurable: true,
            value: { title: "Alpha", body: { textContent: "alpha" }, querySelectorAll: () => [] },
        });
        tabIframe.dispatchEvent(new app.window.Event("load"));
        for (let i = 0; i < 6; i++) await tick();
        const tabImg = app.query(".workspace-tab-favicon");
        assert.ok(tabImg, "tab shows the fetched favicon");
        assert.equal(tabImg.getAttribute("src"), "blob:favicon-test");
        assert.ok(fetches.includes("https://alpha.example/favicon.ico"));
    } finally { app.close(); }
});

test("tabs keep glyph icons when no favicon can be fetched", async () => {
    const app = await fixture(null, {
        clientFetch: async () => new Response("nope", { status: 404, headers: { "content-type": "text/plain" } }),
    });
    try {
        await app.go("https://missing.example/");
        await settle();
        await settle();
        assert.equal(app.query(".workspace-tab-favicon"), null);
        assert.ok(app.query(".workspace-tab-icon"), "glyph fallback remains");
    } finally { app.close(); }
});

test("omnibox shows recents on empty focus and stays hidden on a loaded tab", async () => {
    const app = await fixture();
    try {
        const address = app.query("[data-address]");
        address.value = "";
        address.dispatchEvent(new app.window.Event("focus"));
        assert.equal(app.query("[data-omnibox-list]").hidden, false, "empty focus lists suggestions");
        assert.match(app.query("[data-omnibox-list]").textContent, /Google/);
        assert.match(app.query("[data-omnibox-list]").textContent, /AI chat/);
        assert.doesNotMatch(app.query("[data-omnibox-list]").textContent, /Switch to tab/);

        address.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.equal(app.query("[data-omnibox-list]").hidden, true);

        await app.go("https://alpha.example/");
        address.focus?.();
        address.dispatchEvent(new app.window.Event("focus"));
        assert.equal(app.query("[data-omnibox-list]").hidden, true, "loaded tab focus does not pop suggestions for its URL");
    } finally { app.close(); }
});

test("tab search supports ArrowDown/ArrowUp selection with Enter", async () => {
    const app = await fixture();
    try {
        await app.go("one.example");
        await app.click("new-tab");
        await app.go("two.example");
        await app.click("new-tab");
        await app.go("three.example");
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "A", ctrlKey: true, shiftKey: true, bubbles: true }));
        assert.equal(app.query("[data-tab-search]").hidden, false);
        const input = app.query("[data-tab-search-input]");
        input.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        input.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        assert.ok(app.query("[data-tab-search-list] .is-selected"), "second row highlighted");
        input.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await settle();
        assert.equal(app.query("[data-address]").value, "https://two.example/", "Enter opens the highlighted tab");
    } finally { app.close(); }
});

test("Ctrl+S saves the active page as a download", async () => {
    const app = await fixture();
    try {
        await app.go("https://alpha.example/article");
        const iframe = app.query("iframe");
        const doc = app.window.document.implementation.createHTMLDocument("Alpha Article");
        doc.body.innerHTML = "<p>Save me</p>";
        Object.defineProperty(iframe, "contentDocument", { configurable: true, value: doc });
        let savedBlob = null;
        let clickedDownload = null;
        app.window.URL.createObjectURL = (blob) => { savedBlob = blob; return "blob:save-test"; };
        app.window.URL.revokeObjectURL = () => {};
        app.window.HTMLAnchorElement.prototype.click = function () { clickedDownload = this.download; };
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true }));
        await settle();
        assert.ok(savedBlob, "page blob created");
        assert.equal(savedBlob.type, "text/html;charset=utf-8");
        const savedText = await new Promise((resolve, reject) => {
            const reader = new app.window.FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsText(savedBlob);
        });
        assert.match(savedText, /^<!doctype html>/);
        assert.match(clickedDownload ?? "", /\.html$/);
        await app.go("sf://downloads");
        assert.match(app.query("[data-library-items]").textContent, /Alpha Article\.html|alpha.*\.html/);
    } finally { app.close(); }
});

test("a playing tab shows the audible speaker indicator and click mutes it", async () => {
    const app = await fixture();
    try {
        await app.go("https://alpha.example/watch");
        const iframe = app.query("iframe");
        const fakeMedia = { paused: false, muted: false, volume: 1 };
        Object.defineProperty(iframe, "contentDocument", {
            configurable: true,
            value: {
                title: "Alpha",
                body: { textContent: "watch" },
                documentElement: {},
                querySelectorAll: (selector) => selector.includes("audio") ? [fakeMedia] : [],
            },
        });
        // Wait for the 1500ms audible poll tick.
        await new Promise((resolve) => setTimeout(resolve, 1900));
        await settle();
        const speaker = app.query(".workspace-tab-mute.is-audible");
        assert.ok(speaker, "audible speaker button rendered");
        assert.match(app.query('[role="tab"]').getAttribute("aria-label"), /playing sound/);
        speaker.click();
        await settle();
        assert.equal(fakeMedia.muted, true, "clicking the speaker mutes the media");
        assert.equal(app.query(".workspace-tab-mute.is-audible"), null);
        assert.ok(app.query(".workspace-tab-mute"), "mute badge replaces the speaker");
    } finally { app.close(); }
});

test("zoom persists per host across navigations", async () => {
    const options = { hostZoom: JSON.stringify({ version: 1, zooms: { "alpha.example": 125, "beta.example": 75 } }) };
    const app = await fixture(null, options);
    try {
        await app.go("https://alpha.example/article");
        assert.equal(app.query("[data-zoom-badge]").hidden, false);
        assert.equal(app.query("[data-zoom-badge]").textContent, "125%");
        // Zoom in once: 125 -> 150, persisted for alpha only.
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "=", ctrlKey: true, bubbles: true }));
        await settle();
        await settle();
        assert.equal(app.query("[data-zoom-badge]").textContent, "150%");
        const persisted = JSON.parse(app.state.zoomWrites[app.state.zoomWrites.length - 1]);
        assert.equal(persisted.zooms["alpha.example"], 150);
        assert.equal(persisted.zooms["beta.example"], 75);
        // Other host uses its own stored zoom; unseeded host resets to 100%.
        await app.go("https://beta.example/");
        assert.equal(app.query("[data-zoom-badge]").textContent, "75%");
        await app.go("https://gamma.example/");
        assert.equal(app.query("[data-zoom-badge]").hidden, true);
        // Reset deletes the stored entry.
        await app.go("https://alpha.example/article");
        assert.equal(app.query("[data-zoom-badge]").textContent, "150%");
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "0", ctrlKey: true, bubbles: true }));
        await settle();
        await settle();
        const afterReset = JSON.parse(app.state.zoomWrites[app.state.zoomWrites.length - 1]);
        assert.equal(afterReset.zooms["alpha.example"], undefined);
    } finally { app.close(); }
});

test("the reload button becomes Stop while loading and stops the stuck load", async () => {
    const app = await fixture();
    try {
        await app.go("slow.example/path");
        const reloadBtn = app.query('[data-action="reload"]');
        assert.equal(reloadBtn.classList.contains("is-stopping"), true, "stop state shown while loading");
        assert.equal(reloadBtn.getAttribute("aria-label"), "Stop loading");
        await app.click("reload");
        assert.equal(app.query("iframe").getAttribute("src"), "about:blank");
        assert.match(app.query("[data-status]").textContent, /stopped/);
        assert.equal(app.query("[data-load-error]").hidden, true);
        assert.equal(reloadBtn.classList.contains("is-stopping"), false, "stop state clears after stopping");
        // The armed load timer must not resurrect an error panel after stop.
        await app.expireProxyLoad();
        assert.equal(app.query("[data-load-error]").hidden, true);
        // Reload again restarts the navigation.
        await app.click("reload");
        assert.equal(app.state.navigations[app.state.navigations.length - 1], "https://slow.example/path");
        assert.equal(reloadBtn.classList.contains("is-stopping"), true);
    } finally { app.close(); }
});

test("hovering a tab shows its preview card and leaving hides it", async () => {
    const app = await fixture();
    try {
        await app.go("https://alpha.example/article");
        const tabBtn = app.query('[role="tab"]');
        tabBtn.dispatchEvent(new app.window.MouseEvent("pointerover", { bubbles: true, clientX: 10, clientY: 10 }));
        assert.equal(app.query("[data-tab-preview]").hidden, true, "preview waits for the hover delay");
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.equal(app.query("[data-tab-preview]").hidden, false);
        assert.equal(app.query("[data-tab-preview-title]").textContent, "alpha.example");
        assert.match(app.query("[data-tab-preview-sub]").textContent, /alpha\.example/);
        tabBtn.dispatchEvent(new app.window.MouseEvent("pointerout", { bubbles: true, relatedTarget: null }));
        assert.equal(app.query("[data-tab-preview]").hidden, true);
    } finally { app.close(); }
});

test("discard tab frees the frame and reloads on select", async () => {
    const app = await fixture();
    try {
        await app.go("one.example");
        await app.click("new-tab");
        await app.go("two.example");
        assert.equal(app.root.querySelectorAll("iframe").length, 2);
        const firstWrapper = app.root.querySelector(".workspace-tab");
        firstWrapper.dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
        assert.equal(app.query("[data-tab-menu]").hidden, false);
        assert.equal(app.query('[data-action="tab-ctx-discard"]').disabled, false);
        await app.click("tab-ctx-discard");
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 2, "tab remains in the strip");
        assert.equal(app.root.querySelectorAll("iframe").length, 1, "discarded tab iframe is freed");
        assert.ok(app.root.querySelector(".workspace-tab.is-discarded"), "discarded styling applied");
        assert.match(app.root.querySelectorAll('[role="tab"]')[0].getAttribute("aria-label"), /discarded/);
        const navigationsBefore = app.state.navigations.length;
        app.root.querySelectorAll('[data-action="select-tab"]')[0].click();
        await settle();
        assert.equal(app.root.querySelectorAll("iframe").length, 2, "selecting a discarded tab reloads it");
        assert.equal(app.root.querySelector(".workspace-tab.is-discarded"), null);
        assert.equal(app.state.navigations[app.state.navigations.length - 1], "https://one.example/");
        assert.ok(app.state.navigations.length > navigationsBefore);
    } finally { app.close(); }
});

test("the active AI panel tab cannot be discarded", async () => {
    const app = await fixture();
    try {
        await app.go("sf://ai");
        const wrapper = app.root.querySelector(".workspace-tab");
        wrapper.dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 }));
        assert.equal(app.query('[data-action="tab-ctx-discard"]').disabled, true);
        assert.ok(app.query(".workspace-ai-panel"), "AI panel intact");
    } finally { app.close(); }
});

test("touch long-press opens the tab menu and suppresses the trailing tap", async () => {
    const app = await fixture();
    try {
        await app.go("one.example");
        await app.click("new-tab");
        await app.go("two.example");
        const touch = (type, target, x = 10, y = 10) => {
            const evt = new app.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
            Object.defineProperty(evt, "pointerType", { value: "touch" });
            Object.defineProperty(evt, "pointerId", { value: 7 });
            Object.defineProperty(evt, "isPrimary", { value: true });
            target.dispatchEvent(evt);
            return evt;
        };
        const firstTab = app.root.querySelectorAll('[data-action="select-tab"]')[0];
        touch("pointerdown", firstTab);
        await new Promise((resolve) => setTimeout(resolve, 550));
        assert.equal(app.query("[data-tab-menu]").hidden, false, "long-press opens the tab menu");
        touch("pointerup", app.window);
        firstTab.click();
        await settle();
        assert.equal(app.query("[data-tab-menu]").hidden, false, "trailing tap does not close the menu");
        assert.equal(app.query("[data-address]").value, "https://two.example/", "trailing tap does not select the tab");
    } finally { app.close(); }
});

test("short taps and moved presses do not open the long-press menu", async () => {
    const app = await fixture();
    try {
        await app.go("one.example");
        await app.click("new-tab");
        await app.go("two.example");
        const touch = (type, target, x = 10, y = 10) => {
            const evt = new app.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 0 });
            Object.defineProperty(evt, "pointerType", { value: "touch" });
            Object.defineProperty(evt, "pointerId", { value: 9 });
            Object.defineProperty(evt, "isPrimary", { value: true });
            target.dispatchEvent(evt);
            return evt;
        };
        const firstTab = app.root.querySelectorAll('[data-action="select-tab"]')[0];
        // Short tap: down + up immediately, click selects normally.
        touch("pointerdown", firstTab);
        touch("pointerup", app.window);
        firstTab.click();
        await settle();
        assert.equal(app.query("[data-tab-menu]").hidden, true);
        assert.equal(app.query("[data-address]").value, "https://one.example/", "short tap still selects");
        // Moved press cancels (scroll gesture).
        const secondTab = app.root.querySelectorAll('[data-action="select-tab"]')[1];
        touch("pointerdown", secondTab, 20, 10);
        touch("pointermove", app.window, 60, 10);
        await new Promise((resolve) => setTimeout(resolve, 550));
        assert.equal(app.query("[data-tab-menu]").hidden, true, "moved press cancels");
        touch("pointerup", app.window);
    } finally { app.close(); }
});

test("bookmark popover renames and removes without instant delete", async () => {
    const app = await fixture();
    try {
        await app.go("https://alpha.example/article");
        await app.click("bookmark");
        assert.equal(app.query("[data-bookmark-pop]").hidden, false, "adding opens the editor");
        assert.equal(app.query("[data-bookmark-pop-title]").textContent, "Bookmark added");
        const nameInput = app.query("[data-bookmark-name]");
        nameInput.value = "My Alpha Page";
        app.query("[data-bookmark-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        assert.equal(app.query("[data-bookmark-pop]").hidden, true);
        assert.equal(JSON.parse(app.state.raw).bookmarks[0].title, "My Alpha Page");
        await app.click("bookmark");
        assert.equal(app.query("[data-bookmark-pop-title]").textContent, "Edit bookmark");
        assert.match(app.query("[data-status]").textContent, /Bookmark/, "status remains bookmark-related");
        await app.click("bookmark-remove");
        assert.equal(JSON.parse(app.state.raw).bookmarks.length, 0);
    } finally { app.close(); }
});

test("reader mode button appears on article pages and opens a clean reader tab", async () => {
    const app = await fixture();
    try {
        await app.go("https://alpha.example/story");
        const iframe = app.query("iframe");
        const doc = app.window.document.implementation.createHTMLDocument("Alpha Story");
        const paragraph = "This is a long article paragraph with plenty of substantive text for readers to enjoy in peace. ";
        doc.body.innerHTML = `<article><h1>Alpha Story</h1><p>${paragraph.repeat(3)}</p><p>${paragraph.repeat(3)}</p><p>${paragraph.repeat(3)}</p></article>`;
        const prefix = app.state.frames[app.state.frames.length - 1].prefix;
        Object.defineProperty(iframe, "contentWindow", {
            configurable: true,
            value: {
                location: {
                    origin: "https://nebula.example",
                    pathname: `${prefix}${encodeURIComponent("https://alpha.example/story")}`,
                    href: `https://nebula.example${prefix}${encodeURIComponent("https://alpha.example/story")}`,
                },
            },
        });
        Object.defineProperty(iframe, "contentDocument", { configurable: true, value: doc });
        iframe.dispatchEvent(new app.window.Event("load"));
        await settle();
        assert.equal(app.query('[data-action="reader"]').hidden, false, "reader button appears for article pages");
        // Hover preview carries the reading-time estimate.
        app.root.querySelector(".workspace-tab").dispatchEvent(new app.window.MouseEvent("pointerover", { bubbles: true, clientX: 10, clientY: 10 }));
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.match(app.query("[data-tab-preview-meta]").textContent, /1 min read/);
        let savedBlob;
        app.window.URL.createObjectURL = (blob) => { savedBlob = blob; return "blob:reader-test"; };
        await app.click("reader");
        const readerText = await new Promise((resolve, reject) => {
            const reader = new app.window.FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error);
            reader.readAsText(savedBlob);
        });
        assert.match(readerText, /sf-reading-meta/);
        assert.match(readerText, /1 min read/);
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 2);
        assert.match(app.query("[data-address]").value, /^reader:https:\/\/alpha\.example\/story/);
        assert.ok([...app.root.querySelectorAll("iframe")].some((f) => f.getAttribute("src") === "blob:reader-test"));
        assert.equal(app.query('[data-action="reader"]').hidden, true, "reader button hides inside the reader tab");
    } finally { app.close(); }
});

test("bookmark folders: bar shows only bar bookmarks, popover creates folders, library filters", async () => {
    const bookmarks = [
        { url: "https://bar1.example/", title: "Bar One", visitedAt: 1 },
        { url: "https://work1.example/", title: "Work One", visitedAt: 1, folder: "Work" },
        { url: "https://bar2.example/", title: "Bar Two", visitedAt: 1 },
        { url: "https://other1.example/", title: "Other One", visitedAt: 1, folder: "Other bookmarks" },
    ];
    const app = await fixture(JSON.stringify({ version: 1, bookmarks }));
    try {
        assert.deepEqual(
            [...app.root.querySelectorAll('[data-action="open-bookmark"]')].map((b) => b.dataset.url),
            ["https://bar1.example/", "https://bar2.example/"],
            "bookmarks bar excludes non-bar folders",
        );
        // Move Bar Two into a new folder via the popover.
        await app.go("https://bar2.example/");
        await app.click("bookmark");
        const folderSelect = app.query("[data-bookmark-folder]");
        folderSelect.value = "__new__";
        folderSelect.dispatchEvent(new app.window.Event("change", { bubbles: true }));
        const newInput = app.query("[data-bookmark-folder-new]");
        assert.equal(newInput.hidden, false);
        newInput.value = "  Research\t2026 ";
        app.query("[data-bookmark-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        const persisted = JSON.parse(app.state.raw).bookmarks.find((b) => b.url === "https://bar2.example/");
        assert.equal(persisted.folder, "Research 2026");
        assert.deepEqual(
            [...app.root.querySelectorAll('[data-action="open-bookmark"]')].map((b) => b.dataset.url),
            ["https://bar1.example/"],
        );
        // Library folder filter.
        await app.go("sf://bookmarks");
        const librarySelect = app.query("[data-library-folder]");
        assert.equal(librarySelect.hidden, false);
        assert.match(librarySelect.textContent, /Research 2026/);
        assert.equal(app.query("[data-library-items]").children.length, 4);
        librarySelect.value = "Work";
        librarySelect.dispatchEvent(new app.window.Event("change", { bubbles: true }));
        await settle();
        assert.equal(app.query("[data-library-items]").children.length, 1);
        assert.match(app.query("[data-library-items]").textContent, /Work One/);
    } finally { app.close(); }
});

test("tab hover preview shows a captured thumbnail after load", async () => {
    const calls = [];
    const app = await fixture(null, {
        captureLensSelection: async (iframe, stage, rect, meta) => {
            calls.push({ rect, meta });
            return {
                dataUrl: "data:image/jpeg;base64,THUMB",
                extractedText: "",
                imageAlts: [],
                pageTitle: meta.pageTitle,
                pageUrl: meta.pageUrl,
                captureMode: "dom-canvas",
            };
        },
    });
    try {
        await app.go("https://alpha.example/article");
        const iframe = app.query("iframe");
        const rect = { x: 0, y: 0, width: 1280, height: 800, left: 0, top: 0, right: 1280, bottom: 800, toJSON: () => ({}) };
        app.query("[data-stage]").getBoundingClientRect = () => rect;
        iframe.getBoundingClientRect = () => rect;
        const prefix = app.state.frames[app.state.frames.length - 1].prefix;
        Object.defineProperty(iframe, "contentWindow", {
            configurable: true,
            value: {
                location: {
                    origin: "https://nebula.example",
                    pathname: `${prefix}${encodeURIComponent("https://alpha.example/article")}`,
                    href: `https://nebula.example${prefix}${encodeURIComponent("https://alpha.example/article")}`,
                },
            },
        });
        Object.defineProperty(iframe, "contentDocument", {
            configurable: true,
            value: { title: "Alpha", body: { textContent: "alpha" }, querySelectorAll: () => [] },
        });
        iframe.dispatchEvent(new app.window.Event("load"));
        await settle();
        await settle();
        assert.equal(calls.length, 1, "thumbnail captured once on load");
        assert.deepEqual({ ...calls[0].rect }, { x: 0, y: 0, width: 1280, height: 800 });
        const tabBtn = app.query('[role="tab"]');
        tabBtn.dispatchEvent(new app.window.MouseEvent("pointerover", { bubbles: true, clientX: 10, clientY: 10 }));
        await new Promise((resolve) => setTimeout(resolve, 500));
        const thumb = app.query("[data-tab-preview-thumb]");
        assert.equal(thumb.hidden, false);
        assert.equal(thumb.getAttribute("src"), "data:image/jpeg;base64,THUMB");
    } finally { app.close(); }
});

test("media button lists audible tabs; muting retains the row and unmuting restores it", async () => {
    const app = await fixture();
    try {
        assert.equal(app.query("[data-media-btn]").hidden, true);
        await app.go("https://alpha.example/watch");
        const iframe = app.query("iframe");
        const fakeMedia = {
            tagName: "VIDEO", duration: 125, currentTime: 42, paused: false, muted: false, volume: 1,
            pipRequested: false,
            pause() { this.paused = true; },
            play() { this.paused = false; return Promise.resolve(); },
            requestPictureInPicture() { this.pipRequested = true; return Promise.resolve(); },
        };
        Object.defineProperty(iframe, "contentDocument", {
            configurable: true,
            value: {
                title: "Alpha",
                body: { textContent: "watch" },
                documentElement: {},
                querySelectorAll: (selector) => selector.includes("audio") ? [fakeMedia] : [],
            },
        });
        await new Promise((resolve) => setTimeout(resolve, 1900));
        await settle();
        assert.equal(app.query("[data-media-btn]").hidden, false, "media button appears for audible tabs");
        await app.click("toggle-media-sessions");
        assert.equal(app.query("[data-media-sessions]").hidden, false);
        assert.equal(app.root.querySelectorAll(".workspace-media-row").length, 1);
        assert.match(app.query("[data-media-list]").textContent, /alpha\.example/);
        // Per-element sub-row: Video · 2:05 with a working Pause toggle.
        assert.match(app.query("[data-media-list]").textContent, /Video · 2:05/);
        await app.click("media-element-toggle");
        assert.equal(fakeMedia.paused, true, "element toggle pauses the media element");
        assert.match(app.query("[data-media-list]").textContent, /paused/);
        await app.click("media-element-toggle");
        assert.equal(fakeMedia.paused, false, "element toggle plays it again");
        // Seek + volume sliders drive the element directly.
        const seek = app.query("[data-media-seek]");
        assert.ok(seek, "seek slider rendered for finite-duration media");
        assert.equal(seek.max, "125");
        seek.value = "10";
        seek.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        assert.equal(fakeMedia.currentTime, 10);
        const volume = app.query("[data-media-volume]");
        assert.ok(volume, "volume slider rendered");
        volume.value = "0.25";
        volume.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        assert.equal(fakeMedia.volume, 0.25);
        // Picture-in-picture button requests PiP for video elements.
        await app.click("media-element-pip");
        assert.equal(fakeMedia.pipRequested, true);
        fakeMedia.volume = 1;
        await app.click("media-toggle-mute");
        assert.equal(fakeMedia.muted, true);
        assert.equal(app.query("[data-media-sessions]").hidden, false, "muted row is retained in place");
        assert.match(app.query("[data-media-list]").textContent, /Unmute/);
        await app.click("media-toggle-mute");
        assert.equal(fakeMedia.muted, false);
        assert.match(app.query("[data-media-list]").textContent, /Mute/);
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        assert.equal(app.query("[data-media-sessions]").hidden, true, "Escape closes the media popover");
    } finally { app.close(); }
});

test("proxied attachment downloads are recorded in the Downloads library", async () => {
    const app = await fixture();
    try {
        await app.go("https://example.com/start");
        const prefix = app.state.frames[app.state.frames.length - 1].prefix;
        await app.go("sf://downloads");
        const send = (proxiedUrl, filename) => app.window.dispatchEvent(new app.window.MessageEvent("message", {
            data: { type: "superfission-download", proxiedUrl, filename },
            origin: "https://nebula.example",
        }));
        const target = "https://files.example.com/dir/report.pdf";
        const proxiedUrl = `https://nebula.example${prefix}${encodeURIComponent(target)}?token=abc`;
        send(proxiedUrl, "report.pdf");
        await settle();
        let rows = app.root.querySelectorAll('[data-library-items] [data-action="open-page"]');
        assert.equal(rows.length, 1);
        assert.equal(rows[0].dataset.url, `${target}?token=abc`, "stored URL is decoded with search preserved");
        assert.match(rows[0].textContent, /report\.pdf/);
        send(proxiedUrl, "report.pdf");
        await settle();
        rows = app.root.querySelectorAll('[data-library-items] [data-action="open-page"]');
        assert.equal(rows.length, 1, "rapid duplicate broadcast is deduped");
        const zipProxied = `https://nebula.example${prefix}${encodeURIComponent("https://files.example.com/a/b.zip")}`;
        send(zipProxied, null);
        await settle();
        rows = app.root.querySelectorAll('[data-library-items] [data-action="open-page"]');
        assert.equal(rows.length, 2);
        assert.match(rows[0].textContent, /b\.zip/, "filename falls back to the decoded URL segment");
        // A forged broadcast from a tab frame window is rejected (genuine
        // broadcasts originate from the service worker).
        const frameWindow = app.query("iframe")?.contentWindow;
        app.window.dispatchEvent(new app.window.MessageEvent("message", {
            data: { type: "superfission-download", proxiedUrl: `https://nebula.example${prefix}${encodeURIComponent("https://files.example.com/evil.zip")}`, filename: "evil.zip" },
            origin: "https://nebula.example",
            source: frameWindow,
        }));
        await settle();
        rows = app.root.querySelectorAll('[data-library-items] [data-action="open-page"]');
        assert.equal(rows.length, 2, "tab-frame spoofed download broadcast ignored");
    } finally { app.close(); }
});

test("tabs isolate frames, switch visibility, support arrows, and release closed frames", async () => {
    const app = await fixture();
    try {
        await app.go("one.example");
        await app.click("new-tab");
        await app.go("two.example");
        assert.equal(app.state.frames.length, 2);
        const frames = app.root.querySelectorAll("iframe");
        assert.equal(frames[0].hidden, true);
        assert.equal(frames[1].hidden, false);
        app.query('[role="tab"][aria-selected="true"]').dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
        assert.equal(app.query("[data-address]").value, "https://one.example/");
        assert.equal(frames[0].hidden, false);
        await app.click("close-tab");
        assert.equal(app.state.frames.length, 1);
        assert.equal(app.query("[data-address]").value, "https://two.example/");
        await app.go("https://three.example/");
        // Simulate the proxied frame finishing loading (fake go() never does).
        const threeIframe = app.query("iframe");
        const threePrefix = app.state.frames[0].prefix;
        Object.defineProperty(threeIframe, "contentWindow", {
            configurable: true,
            value: {
                location: {
                    origin: "https://nebula.example",
                    pathname: `${threePrefix}${encodeURIComponent("https://three.example/")}`,
                    href: `https://nebula.example${threePrefix}${encodeURIComponent("https://three.example/")}`,
                },
            },
        });
        Object.defineProperty(threeIframe, "contentDocument", {
            configurable: true,
            value: { title: "Three", body: { textContent: "three" } },
        });
        for (let attempt = 0; attempt < 25; attempt++) {
            threeIframe.dispatchEvent(new app.window.Event("load"));
            await new Promise((resolve) => setTimeout(resolve, 20));
            await settle();
            if (app.query('[data-action="reload"]').getAttribute("aria-label") !== "Stop loading") break;
        }
        assert.equal(app.query('[data-action="back"]').disabled, false);
        assert.equal(app.query('[data-action="forward"]').disabled, true);
        await app.click("back");
        assert.equal(app.query('[data-action="forward"]').disabled, false);
        assert.equal(app.query('[data-action="back"]').disabled, true);
        await app.click("forward");
        assert.equal(app.query('[data-action="back"]').disabled, false);
        await app.click("reload");
        assert.deepEqual(app.state.navigations.slice(-3), ["back", "forward", "https://three.example/"]);
    } finally { app.close(); }
});

test("tab and saved-page renders each replace the live list in a single mutation", async () => {
    const bookmarks = Array.from({ length: browserData.MAX_BOOKMARKS }, (_, index) => ({
        url: `https://page${index}.example/`, title: `Page ${index}`, visitedAt: index,
    }));
    const app = await fixture(JSON.stringify({ version: 1, bookmarks }));
    const mutations = [];
    const observer = new app.window.MutationObserver((records) => mutations.push(...records));
    try {
        observer.observe(app.query("[data-tabs]"), { childList: true });
        await app.click("new-tab");
        assert.equal(mutations.length, 1);
        assert.equal(mutations[0].addedNodes.length, 2);
        observer.disconnect();
        mutations.length = 0;
        observer.observe(app.query("[data-library-items]"), { childList: true });
        await app.click("bookmarks");
        assert.equal(mutations.length, 1);
        assert.equal(mutations[0].addedNodes.length, browserData.MAX_BOOKMARKS);
        assert.equal(app.query("[data-library-items]").children.length, browserData.MAX_BOOKMARKS);
        mutations.length = 0;
        const filter = app.query("[data-filter]");
        filter.value = " PaGe 199 ";
        filter.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        await settle();
        assert.equal(mutations.length, 1);
        assert.equal(app.query("[data-library-items]").children.length, 1);
        assert.equal(app.query('[data-action="open-page"]').dataset.url, "https://page199.example/");
        filter.value = "no matches";
        filter.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        await settle();
        assert.equal(app.query("[data-library-items]").textContent, "No matching saved pages.");
        filter.value = "";
        filter.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        await settle();
        assert.equal(app.query("[data-library-items]").children.length, browserData.MAX_BOOKMARKS);
    } finally { observer.disconnect(); app.close(); }
});

test("bookmarks are explicit, local, removable, and rendered as text", async () => {
    const app = await fixture();
    try {
        await app.go("example.com");
        await app.click("bookmark");
        await app.click("bookmarks");
        assert.equal(app.query('[data-action="bookmark"]').getAttribute("aria-pressed"), "true");
        const data = JSON.parse(app.state.raw);
        assert.equal(data.bookmarks[0].url, "https://example.com/");
        data.bookmarks[0].title = '<img src=x onerror="alert(1)">';
        // Test the stored-data renderer on a fresh element, as in a later visit.
        const restored = await fixture(JSON.stringify(data));
        try {
            await restored.click("bookmarks");
            assert.equal(restored.query("[data-library-items] img"), null);
            assert.match(restored.query("[data-library-items]").textContent, /<img src=x/);
            await restored.click("remove-page");
            assert.equal(JSON.parse(restored.state.raw).bookmarks.length, 0);
        } finally { restored.close(); }
    } finally { app.close(); }
});

test("history/session saving is opt-in and disabling it deletes saved visits", async () => {
    const app = await fixture();
    try {
        await app.saving(true);
        await app.go("example.com");
        let data = JSON.parse(app.state.raw);
        assert.equal(data.history.length, 1);
        assert.equal(data.session.length, 1);
        await app.click("bookmark");
        await app.saving(false);
        data = JSON.parse(app.state.raw);
        assert.equal(data.history.length, 0);
        assert.equal(data.session.length, 0);
        assert.equal(data.bookmarks.length, 1);
    } finally { app.close(); }
});

test("recording visits reuses normalized history while keeping recency, limits, and title bounds", async () => {
    const history = Array.from({ length: browserData.MAX_HISTORY }, (_, index) => ({
        url: `https://page${index}.example/`, title: `Page ${index}`, visitedAt: index,
    }));
    const app = await fixture(JSON.stringify({ version: 1, saveVisits: true, history }));
    try {
        await app.go("https://page250.example");
        let saved = JSON.parse(app.state.raw).history;
        assert.equal(saved.length, browserData.MAX_HISTORY);
        assert.equal(saved[0].url, "https://page250.example/");
        assert.equal(saved.filter((page) => page.url === saved[0].url).length, 1);
        assert.deepEqual(saved.slice(1), history.filter((page) => page.url !== saved[0].url));
        const hostname = `${"x".repeat(220)}.example`;
        await app.go(`https://${hostname}/`);
        saved = JSON.parse(app.state.raw).history;
        assert.equal(saved.length, browserData.MAX_HISTORY);
        assert.equal(saved[0].title, hostname.slice(0, 200));
        assert.equal(saved.at(-1).url, "https://page498.example/");
        assert.equal(app.state.pageNormalizationCandidates, 2);
        // Normalization can expand an otherwise allowed input beyond the saved-URL limit.
        const expanded = `https://example.com/${"é".repeat(1000)}`;
        await app.go(expanded);
        assert.equal(app.state.navigations.at(-1), new URL(expanded).href);
        assert.deepEqual(JSON.parse(app.state.raw).history, saved);
    } finally { app.close(); }
});

test("slow storage coalesces pending snapshots without losing bookmarks or newer visits", async () => {
    let release;
    const blocked = new Promise((resolve) => { release = resolve; });
    const app = await fixture(null, { write: (_value, index) => index === 1 ? blocked : undefined });
    try {
        await app.saving(true);
        await app.go("https://one.example/");
        await app.click("bookmark");
        await app.go("https://two.example/");
        assert.equal(app.state.writes.length, 1);
        app.root.remove();
        release();
        await settle();
        assert.equal(app.state.writes.length, 2);
        const data = JSON.parse(app.state.raw);
        assert.equal(data.bookmarks[0].url, "https://one.example/");
        assert.deepEqual(data.history.map((page) => page.url), ["https://two.example/", "https://one.example/"]);
        assert.deepEqual(data.session.map((page) => page.url), ["https://two.example/"]);
    } finally { release(); await settle(); app.close(); }
});

test("a failed write does not block the newest pending snapshot or clearing saved visits", async () => {
    let reject;
    const blocked = new Promise((_resolve, fail) => { reject = fail; });
    const app = await fixture(null, { write: (_value, index) => index === 1 ? blocked : undefined });
    try {
        await app.saving(true);
        await app.go("https://one.example/");
        await app.click("bookmark");
        await app.saving(false);
        reject(new Error("Storage unavailable"));
        await settle();
        assert.equal(app.state.writes.length, 2);
        const data = JSON.parse(app.state.raw);
        assert.equal(data.saveVisits, false);
        assert.deepEqual(data.history, []);
        assert.deepEqual(data.session, []);
        assert.equal(data.bookmarks[0].url, "https://one.example/");
        await app.click("bookmark");
        assert.equal(app.query("[data-bookmark-pop]").hidden, false);
        await app.click("bookmark-remove");
        assert.equal(JSON.parse(app.state.raw).bookmarks.length, 0);
    } finally { reject(new Error("Storage unavailable")); await settle(); app.close(); }
});

test("saved sessions never auto-connect; explicit restore creates distinct tabs", async () => {
    const pages = ["https://one.example/", "https://two.example/"].map((url) => ({ url, title: url, visitedAt: 1 }));
    const app = await fixture(JSON.stringify({ version: 1, saveVisits: true, bookmarks: [], history: [], session: pages }));
    try {
        assert.equal(app.query("[data-restore]").hidden, false);
        assert.deepEqual(app.state.navigations, []);
        await app.click("restore");
        // Lazy restore: only the active (first, unmarked) page loads now;
        // the other tab is recreated discarded and loads when selected.
        assert.deepEqual(app.state.navigations, [pages[0].url]);
        assert.equal(app.state.frames.length, 1);
        assert.equal(app.root.querySelectorAll(".workspace-tab").length, 2);
        assert.equal(app.query("[data-restore]").hidden, true);
    } finally { app.close(); }
});

test("omnibox remote suggestions: DuckDuckGo suggestions append after local hits via the proxy client", async () => {
    const fetched = [];
    const app = await fixture(null, {
        clientFetch: async (url) => {
            fetched.push(url);
            return new Response(JSON.stringify(["one ex", ["one example", "one exercise", "oneex"]]), {
                status: 200, headers: { "content-type": "application/json" },
            });
        },
    });
    try {
        await app.go("https://start.example/");
        const input = app.query("[data-address]");
        input.focus();
        input.value = "one ex";
        input.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        await new Promise((resolve) => setTimeout(resolve, 600));
        await settle();
        assert.ok(fetched.some((u) => u.includes("duckduckgo.com/ac/")), "suggest endpoint fetched through proxy client");
        const buttons = [...app.root.querySelectorAll("[data-omnibox-index]")];
        const match = buttons.find((b) => b.textContent.includes("one example"));
        assert.ok(match, "remote suggestion rendered");
        assert.match(match.textContent, /Search/);
        match.dispatchEvent(new app.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
        await settle(); await settle();
        assert.ok(
            app.state.navigations.some((n) => n.includes("duckduckgo.com/?q=one%20example")),
            "activating a remote suggestion searches for it",
        );
    } finally { app.close(); }
});

test("Japanese build localizes browser-menu and library chrome strings", async () => {
    const jp = await fixture(null, { url: "https://nebula.example/jp/browser/" });
    try {
        await settle();
        assert.equal(jp.query('[data-i18n="newTab"]').textContent, "新しいタブ");
        assert.equal(jp.query('[data-i18n="downloads"]').textContent, "ダウンロード");
        await jp.click("show-bookmarks");
        assert.equal(jp.query("[data-library-title]").textContent, "ブックマーク");
        assert.equal(jp.query('[data-auto-discard-label]').textContent, "30分操作のないタブを破棄");
        await jp.go("https://example.com/");
        jp.root.querySelector(".workspace-tab")
            .dispatchEvent(new jp.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        await jp.click("tab-ctx-pin");
        assert.match(jp.query("[data-status]").textContent, /固定しました/);
    } finally { jp.close(); }
    const en = await fixture();
    try {
        assert.equal(en.query('[data-i18n="newTab"]').textContent, "New tab");
        await en.click("show-bookmarks");
        assert.equal(en.query("[data-library-title]").textContent, "Bookmarks");
    } finally { en.close(); }
});

test("close duplicate tabs keeps the clicked tab; ephemeral tabs skip history, session, and closed storage", async () => {
    const app = await fixture(JSON.stringify({ version: 1, saveVisits: true, bookmarks: [], history: [], session: [] }));
    try {
        await app.go("https://one.example/");
        await app.click("new-tab");
        await app.go("https://two.example/");
        await app.click("new-tab");
        await app.go("https://one.example/");
        const wrappers = () => Array.from(app.root.querySelectorAll(".workspace-tab"));
        const openCtxFor = (index) => wrappers()[index]
            .dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));

        openCtxFor(2);
        assert.equal(app.query('[data-action="tab-ctx-close-duplicates"]').disabled, false);
        await app.click("tab-ctx-close-duplicates");
        assert.equal(wrappers().length, 2, "earlier duplicate closed, clicked tab kept");
        assert.match(wrappers()[0].querySelector('[role="tab"]').getAttribute("aria-label"), /^two\.example/);

        // Mark the remaining one.example tab ephemeral, then navigate it.
        openCtxFor(1);
        assert.match(app.query("[data-ctx-ephemeral-label]").textContent, /Ephemeral tab/);
        await app.click("tab-ctx-ephemeral");
        assert.equal(wrappers()[1].dataset.ephemeral, "true");
        assert.match(wrappers()[1].querySelector('[role="tab"]').getAttribute("aria-label"), /ephemeral/);
        await app.go("https://three.example/");
        // Control tab records normally.
        wrappers()[0].querySelector('[role="tab"]').click();
        await app.go("https://four.example/");
        await new Promise((resolve) => setTimeout(resolve, 1700));
        await settle();
        const saved = JSON.parse(app.state.raw ?? "{}");
        const historyUrls = (saved.history ?? []).map((h) => h.url);
        assert.ok(historyUrls.includes("https://four.example/"), "control tab visit recorded");
        assert.equal(historyUrls.includes("https://three.example/"), false, "ephemeral visit not recorded");
        const sessionUrls = (saved.session ?? []).map((s) => s.url);
        assert.equal(sessionUrls.includes("https://three.example/"), false, "ephemeral tab absent from session");

        // Closing the ephemeral tab leaves no recently-closed entry.
        const ephId = wrappers().find((w) => w.dataset.ephemeral === "true").dataset.id;
        app.root.querySelector(`[data-action="close-tab"][data-id="${ephId}"]`).click();
        await settle();
        const closedStored = app.window.localStorage.getItem("superfission-closed-tabs") ?? "[]";
        assert.doesNotMatch(closedStored, /three\.example/);
    } finally { app.close(); }
});

test("background tabs.detectLanguage samples the target tab document via the host callback", async () => {
    const hosts = [];
    class FakeHost {
        constructor(callbacks) { this.callbacks = callbacks; hosts.push(this); }
        async start() {}
        dispose() {}
        async listExtensions() { return []; }
        broadcastTabsEvent() {}
        broadcastTabGroupsEvent() {}
        async applyContentScripts() {}
    }
    const app = await fixture(null, { dependencies: { "./extensions/host": { ExtensionHost: FakeHost } } });
    try {
        await settle(); await settle(); await settle();
        const host = hosts[0];
        assert.ok(host);
        await app.go("https://one.example/");
        const iframe = app.query("iframe");
        const jaParagraphs = Array.from({ length: 4 }, () => ({ textContent: "これは日本語の文章です。日本語のテキストがここにあります。" }));
        Object.defineProperty(iframe, "contentDocument", {
            configurable: true,
            value: { querySelectorAll: () => jaParagraphs, body: { textContent: "" } },
        });
        const tabsNow = await host.callbacks.queryTabs({});
        const detected = await host.callbacks.detectLanguageInTab(tabsNow[0].id);
        assert.equal(detected.languages[0].language, "ja");
        assert.equal(detected.isReliable, true);
        const detectedActive = await host.callbacks.detectLanguageInTab();
        assert.equal(detectedActive.languages[0].language, "ja", "no tabId falls back to the active tab");
        await assert.rejects(() => host.callbacks.detectLanguageInTab(9999), /No tab with id: 9999/);
    } finally { app.close(); }
});

test("bookmark URL editing, folder rename/delete, and history delete-by-range", async () => {
    const now = Date.now();
    const bookmarks = [
        { url: "https://bar1.example/", title: "Bar One", visitedAt: 1 },
        { url: "https://work1.example/", title: "Work One", visitedAt: 1, folder: "Work" },
        { url: "https://work2.example/", title: "Work Two", visitedAt: 1, folder: "Work" },
    ];
    const history = [
        { url: "https://recent.example/", title: "Recent", visitedAt: now },
        { url: "https://two-days.example/", title: "Two Days", visitedAt: now - 2 * 86_400_000 },
        { url: "https://old.example/", title: "Old", visitedAt: now - 30 * 86_400_000 },
    ];
    const app = await fixture(JSON.stringify({ version: 1, saveVisits: true, bookmarks, history, session: [] }));
    try {
        // Folder rename: Work -> Research, bar bookmark untouched.
        await app.click("show-bookmarks");
        const folderSelect = app.query("[data-library-folder]");
        folderSelect.value = "Work";
        folderSelect.dispatchEvent(new app.window.Event("change", { bubbles: true }));
        await settle();
        assert.equal(app.query("[data-library-items]").children.length, 2);
        assert.equal(app.query("[data-folder-actions]").hidden, false);
        await app.click("folder-rename-open");
        assert.equal(app.query("[data-folder-form]").hidden, false);
        app.query("[data-folder-rename-input]").value = " Research ";
        app.query("[data-folder-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        let saved = JSON.parse(app.state.raw);
        assert.deepEqual(
            saved.bookmarks.filter((b) => b.title.startsWith("Work")).map((b) => b.folder),
            ["Research", "Research"],
        );
        assert.equal("folder" in saved.bookmarks[0], false, "bar bookmark untouched");

        // Folder delete unassigns (bookmarks kept in the bar).
        await app.click("folder-delete");
        await settle();
        saved = JSON.parse(app.state.raw);
        assert.equal(saved.bookmarks.every((b) => !("folder" in b)), true);
        assert.equal(saved.bookmarks.length, 3);

        // URL editing through the bookmark popover.
        await app.go("https://bar1.example/");
        await app.click("bookmark");
        const urlInput = app.query("[data-bookmark-url]");
        assert.equal(urlInput.value, "https://bar1.example/");
        urlInput.value = "https://bar1.example/new";
        app.query("[data-bookmark-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        saved = JSON.parse(app.state.raw);
        assert.ok(saved.bookmarks.some((b) => b.url === "https://bar1.example/new"));
        assert.equal(saved.bookmarks.some((b) => b.url === "https://bar1.example/"), false);

        // Invalid URL keeps the popover open and the stored bookmark intact.
        await app.click("new-tab");
        await app.go("https://bar1.example/new");
        await app.click("bookmark");
        app.query("[data-bookmark-url]").value = "javascript:alert(1)";
        app.query("[data-bookmark-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        assert.equal(app.query("[data-bookmark-pop]").hidden, false, "invalid URL keeps editor open");
        app.query("[data-bookmark-pop]").hidden = true;

        // Delete-by-range: Last day removes only the recent entry.
        await app.click("show-history");
        const range = app.query("[data-history-range]");
        assert.equal(range.disabled, false);
        range.value = "day";
        await app.click("clear-history-range");
        saved = JSON.parse(app.state.raw);
        assert.deepEqual(saved.history.map((h) => h.url), ["https://two-days.example/", "https://old.example/"]);
    } finally { app.close(); }
});

test("persistent closed tabs: storage, History section reopen, and chrome.sessions callbacks", async () => {
    const hosts = [];
    class FakeHost {
        constructor(callbacks) { this.callbacks = callbacks; hosts.push(this); }
        async start() {}
        dispose() {}
        async listExtensions() { return []; }
        broadcastTabsEvent() {}
        broadcastTabGroupsEvent() {}
        async applyContentScripts() {}
    }
    const app = await fixture(
        JSON.stringify({ version: 1, saveVisits: true, bookmarks: [], history: [], session: [] }),
        { dependencies: { "./extensions/host": { ExtensionHost: FakeHost } } },
    );
    try {
        await settle(); await settle(); await settle();
        const host = hosts[0];
        assert.ok(host);
        await app.go("https://one.example/");
        await app.click("new-tab");
        await app.go("https://two.example/");
        const twoId = app.query('[role="tab"][aria-selected="true"]').dataset.id;
        app.root.querySelector(`[data-action="close-tab"][data-id="${twoId}"]`).click();
        await settle();

        const storedClosed = JSON.parse(app.window.localStorage.getItem("superfission-closed-tabs") ?? "[]");
        assert.equal(storedClosed.length, 1);
        assert.equal(storedClosed[0].url, "https://two.example/");
        assert.ok(storedClosed[0].id && storedClosed[0].closedAt > 0);

        const recent = await host.callbacks.getRecentlyClosedTabs(25);
        assert.equal(recent.length, 1);
        assert.equal(recent[0].tab.url, "https://two.example/");
        assert.ok(recent[0].lastModified > 0);

        // History library shows the recently-closed section with a reopen row.
        await app.click("show-history");
        assert.match(app.query("[data-library-items]").textContent, /Recently closed/);
        assert.ok(app.query('[data-action="closed-reopen"]'));

        // chrome.sessions.restore reopens it and clears the stored entry.
        const restoredTab = await host.callbacks.restoreClosedTab(storedClosed[0].id);
        assert.equal(restoredTab.url, "https://two.example/");
        await settle();
        assert.ok(app.state.navigations.includes("https://two.example/"));
        assert.equal(JSON.parse(app.window.localStorage.getItem("superfission-closed-tabs") ?? "[]").length, 0);

        // Closing again + library reopen row round-trips through the UI.
        const againId = app.query('[role="tab"][aria-selected="true"]').dataset.id;
        app.root.querySelector(`[data-action="close-tab"][data-id="${againId}"]`).click();
        await settle();
        await app.click("show-bookmarks");
        await app.click("show-history");
        await app.click("closed-reopen");
        await settle();
        assert.ok(app.state.navigations.filter((n) => n === "https://two.example/").length >= 2);
    } finally { app.close(); }
});

test("auto-discard: idle tabs are discarded by the sweep when enabled (0-minute test threshold)", async () => {
    const app = await fixture(null, { localStorage: { "superfission-auto-discard": "0" } });
    try {
        assert.equal(app.query("[data-auto-discard]").checked, true, "stored setting enables the checkbox");
        await app.go("https://one.example/");
        // Simulate the first tab finishing loading (fake frames never fire load).
        const firstIframe = app.query("iframe");
        const firstPrefix = app.state.frames[app.state.frames.length - 1].prefix;
        Object.defineProperty(firstIframe, "contentWindow", {
            configurable: true,
            value: {
                location: {
                    origin: "https://nebula.example",
                    pathname: `${firstPrefix}${encodeURIComponent("https://one.example/")}`,
                    href: `https://nebula.example${firstPrefix}${encodeURIComponent("https://one.example/")}`,
                },
            },
        });
        Object.defineProperty(firstIframe, "contentDocument", {
            configurable: true,
            value: { title: "One", body: { textContent: "one" }, querySelectorAll: () => [] },
        });
        firstIframe.dispatchEvent(new app.window.Event("load"));
        await settle();
        await app.click("new-tab");
        await app.go("https://two.example/");
        const first = () => app.root.querySelectorAll(".workspace-tab")[0];
        await new Promise((resolve) => setTimeout(resolve, 1700));
        await settle();
        assert.equal(first().classList.contains("is-discarded"), true, "idle tab auto-discarded");
        assert.equal(app.root.querySelectorAll(".workspace-tab")[1].classList.contains("is-discarded"), false, "active tab never auto-discarded");

        // Turning it off stops future sweeps and clears the stored key.
        const toggle = app.query("[data-auto-discard]");
        toggle.checked = false;
        toggle.dispatchEvent(new app.window.Event("change", { bubbles: true }));
        await settle();
        assert.equal(app.window.localStorage.getItem("superfission-auto-discard"), null);
        await app.click("new-tab");
        await app.go("https://three.example/");
        await new Promise((resolve) => setTimeout(resolve, 1700));
        await settle();
        const second = [...app.root.querySelectorAll(".workspace-tab")].find((w) => w.querySelector('[role="tab"]')?.getAttribute("aria-label")?.startsWith("two.example"));
        assert.equal(second.classList.contains("is-discarded"), false, "no sweep while disabled");
    } finally { app.close(); }
});

test("session restore fidelity: pinned/group/zoom/active/discarded metadata survives, inactive tabs stay lazy", async () => {
    const session = [
        { url: "https://pinned.example/", title: "Pinned", visitedAt: 1, pinned: true },
        { url: "https://work-a.example/", title: "Work A", visitedAt: 1, groupColor: "cyan", groupName: "Work", zoom: 125 },
        { url: "https://work-b.example/", title: "Work B", visitedAt: 1, groupColor: "cyan", groupName: "Work", active: true },
        { url: "https://dead.example/", title: "Dead", visitedAt: 1, discarded: true, active: false },
    ];
    const app = await fixture(JSON.stringify({ version: 1, saveVisits: true, bookmarks: [], history: [], session }));
    try {
        await app.click("restore");
        const wrappers = Array.from(app.root.querySelectorAll(".workspace-tab"));
        assert.equal(wrappers.length, 4);
        assert.equal(wrappers[0].classList.contains("is-pinned"), true, "pinned tab restored first");
        assert.equal(wrappers[1].dataset.groupColor, "cyan");
        assert.equal(wrappers[1].dataset.groupName, "Work");
        assert.equal(wrappers[2].dataset.groupName, "Work");
        assert.equal(wrappers[3].classList.contains("is-discarded"), true);
        // Only the marked-active page navigated; the rest stayed lazy.
        assert.deepEqual(app.state.navigations, ["https://work-b.example/"]);
        assert.equal(app.query("[data-address]").value, "https://work-b.example/");
        assert.equal(app.query('[role="tab"][aria-selected="true"]').dataset.id, wrappers[2].dataset.id);
        // Selecting a lazy tab loads it on demand.
        wrappers[1].querySelector('[role="tab"]').click();
        await settle();
        assert.ok(app.state.navigations.includes("https://work-a.example/"), "inactive tab loads when selected");
    } finally { app.close(); }
});

test("closing the workspace during runtime startup cannot create a late frame", async () => {
    let resolve;
    const app = await fixture(null, { wait: () => new Promise((done) => { resolve = done; }) });
    try {
        await app.go("example.com");
        app.root.remove();
        resolve();
        await settle();
        assert.deepEqual(app.state.navigations, []);
        assert.equal(app.state.frames.length, 0);
    } finally { app.close(); }
});

function agentExecutorFor(app) {
    const panel = app.query(".workspace-ai-panel");
    assert.ok(panel, "AI panel should be open");
    for (const candidate of [panel, ...panel.querySelectorAll("*")]) {
        // The executor must never be reachable as a DOM property: a
        // same-origin proxied page script could read and invoke it.
        assert.equal(candidate.__sfAgentExecutor, undefined, "executor must not be a DOM property");
        const executor = agentTools.getAgentExecutor(candidate);
        if (typeof executor === "function") return executor;
    }
    assert.fail("AI panel should register an agent executor in the WeakMap registry");
}

function agentEntryRef(entry) {
    return entry?.ref ?? entry?.id ?? entry?.refId ?? entry?.elementRef;
}

test("AI panel agent executor reads, clicks, and fills the proxied tab", async () => {
    const app = await fixture();
    try {
        await app.go("https://example.com/");
        await app.go("sf://ai");
        assert.ok(app.query(".workspace-ai-panel"));
        const executeAgentTool = agentExecutorFor(app);
        // The landed executor acts on the active tab, so re-select the proxied
        // tab (the executor stays attached to the hidden AI panel host).
        app.root.querySelectorAll('[data-action="select-tab"]')[0].click();
        await settle();
        assert.equal(app.query("[data-address]").value, "https://example.com/");

        const described = await executeAgentTool({ id: "agent-describe", name: "read_tab", args: {} }, "describe");
        assert.ok(!described.error, `describe should not error: ${described.error}`);
        assert.match(described.url ?? "", /example\.com/);
        assert.ok(described.title, "describe should return the tab title");

        const frameElement = app.state.frames[0]?.element ?? app.query("iframe");
        const doc = frameElement?.contentDocument;
        assert.ok(doc?.body, "proxied iframe should expose a writable document");
        doc.body.innerHTML = `<button type="button">Agent Click</button><input placeholder="Agent input">`;
        const button = doc.body.querySelector("button");
        const input = doc.body.querySelector("input");
        assert.ok(button && input, "fixture iframe content should contain a button and an input");
        const clicks = [];
        const inputEvents = [];
        button.addEventListener("click", () => clicks.push("click"));
        input.addEventListener("input", () => inputEvents.push(input.value));
        // Let the fixture iframe's pending load event flush before read_tab
        // populates refs; the load handler clears any previously stored refs.
        await new Promise((resolve) => setTimeout(resolve, 10));

        const read = await executeAgentTool({ id: "agent-read", name: "read_tab", args: {} }, "execute");
        assert.ok(!read.error, `read_tab should not error: ${read.error}`);
        const elements = read.output?.elements;
        assert.ok(Array.isArray(elements) && elements.length > 0, "read_tab should return output.elements");
        const buttonEntry = elements.find((entry) => {
            const text = typeof entry === "string" ? entry : JSON.stringify(entry);
            return entry?.tag === "button" || entry?.tagName === "BUTTON" || text.includes("Agent Click");
        });
        const inputEntry = elements.find((entry) => {
            const text = typeof entry === "string" ? entry : JSON.stringify(entry);
            return entry?.tag === "input" || entry?.tagName === "INPUT" || text.includes("Agent input");
        });
        assert.ok(buttonEntry, "read_tab elements should contain the button");
        assert.ok(inputEntry, "read_tab elements should contain the input");
        const buttonRef = agentEntryRef(buttonEntry);
        const inputRef = agentEntryRef(inputEntry);
        assert.ok(buttonRef !== undefined && buttonRef !== null && buttonRef !== "", "button element should have a ref");
        assert.ok(inputRef !== undefined && inputRef !== null && inputRef !== "", "input element should have a ref");
        assert.notEqual(inputRef, buttonRef);
        const tabArgs = read.tabId !== undefined && read.tabId !== null ? { tabId: read.tabId } : {};

        const clicked = await executeAgentTool(
            { id: "agent-click", name: "click", args: { ...tabArgs, ref: buttonRef } },
            "execute",
        );
        assert.ok(!clicked.error, `click should not error: ${clicked.error}`);
        assert.equal(clicked.output?.clicked, buttonRef);
        assert.deepEqual(clicks, ["click"]);

        const filled = await executeAgentTool(
            { id: "agent-fill", name: "fill", args: { ...tabArgs, ref: inputRef, value: "agent filled", text: "agent filled" } },
            "execute",
        );
        assert.ok(!filled.error, `fill should not error: ${filled.error}`);
        assert.equal(input.value, "agent filled");
        assert.ok(inputEvents.includes("agent filled"), "fill should fire an input event");

        const unknownRef = typeof buttonRef === "number" ? buttonRef + 10000 : `${buttonRef}-missing`;
        const unknown = await executeAgentTool(
            { id: "agent-unknown-ref", name: "click", args: { ...tabArgs, ref: unknownRef } },
            "execute",
        );
        assert.ok(unknown.error, "clicking an unknown ref should return an error result");

        const navigationsBefore = [...app.state.navigations];
        const rejected = await executeAgentTool(
            { id: "agent-navigate-js", name: "navigate", args: { ...tabArgs, url: "javascript:alert(1)" } },
            "execute",
        );
        assert.ok(rejected.error, "navigate to a javascript: URL should return an error result");
        assert.deepEqual(app.state.navigations, navigationsBefore);
    } finally { app.close(); }
});

test("AI panel agent executor describe errors without a proxied tab", async () => {
    const app = await fixture();
    try {
        await app.go("sf://ai");
        const executeAgentTool = agentExecutorFor(app);
        const described = await executeAgentTool({ id: "agent-describe-empty", name: "read_tab", args: {} }, "describe");
        assert.ok(described.error, "describe without an iframe tab should return an error result");
    } finally { app.close(); }
});

test("AI panel agent executor refuses sensitive fills and private or own-origin navigation", async () => {
    const app = await fixture();
    try {
        await app.go("https://example.com/");
        await app.go("sf://ai");
        const executeAgentTool = agentExecutorFor(app);
        app.root.querySelectorAll('[data-action="select-tab"]')[0].click();
        await settle();

        const frameElement = app.state.frames[0]?.element ?? app.query("iframe");
        const doc = frameElement?.contentDocument;
        assert.ok(doc?.body, "proxied iframe should expose a writable document");
        doc.body.innerHTML = `<input type="password" placeholder="Password" value="hunter2secret"><button type="button">Delete account</button>`;
        const password = doc.body.querySelector("input");
        await new Promise((resolve) => setTimeout(resolve, 10));

        const read = await executeAgentTool({ id: "sec-read", name: "read_tab", args: {} }, "execute");
        assert.ok(!read.error, `read_tab should not error: ${read.error}`);
        const serialized = JSON.stringify(read.output);
        assert.ok(!serialized.includes("hunter2secret"), "snapshot must never leak input values");
        const passwordEntry = read.output.elements.find((entry) => entry.type === "password");
        assert.ok(passwordEntry, "password field should still be listed (redacted)");
        assert.equal(passwordEntry.text, "[sensitive field]");

        const describedFill = await executeAgentTool({ id: "sec-describe-fill", name: "fill", args: { ref: passwordEntry.ref, value: "pwned" } }, "describe");
        assert.equal(describedFill.requiresApproval, true, "sensitive fill must always require approval");
        const filled = await executeAgentTool({ id: "sec-fill", name: "fill", args: { ref: passwordEntry.ref, value: "pwned" } }, "execute");
        assert.ok(filled.error, "filling a password field must be refused");
        assert.equal(password.value, "hunter2secret");

        const deleteEntry = read.output.elements.find((entry) => entry.tag === "button");
        const describedClick = await executeAgentTool({ id: "sec-describe-click", name: "click", args: { ref: deleteEntry.ref } }, "describe");
        assert.equal(describedClick.requiresApproval, true, "destructive click must require approval");
        assert.match(describedClick.target ?? "", /Delete account/);
        assert.equal(describedClick.host, "example.com");

        const ownOrigin = await executeAgentTool({ id: "sec-nav-own", name: "navigate", args: { url: "https://nebula.example/en_US/settings/" } }, "execute");
        assert.ok(ownOrigin.error, "agent navigation to the app origin must be refused");
        const privateHost = await executeAgentTool({ id: "sec-nav-private", name: "navigate", args: { url: "http://192.168.1.1/router" } }, "execute");
        assert.ok(privateHost.error, "agent navigation to a private address must be refused");
    } finally { app.close(); }
});

test("partner link in the AI panel opens a workspace tab, not a real browser tab", async () => {
    const app = await fixture();
    try {
        await app.go("sf://ai");
        const panel = app.query(".workspace-ai-panel");
        assert.ok(panel, "AI panel should be open");
        // The fixture markup is unrendered Astro, so synthesize the partner
        // anchor exactly as AIChat.astro emits it (href + data-partner-link,
        // no target=_blank); the shipped markup is asserted separately below.
        const aiSource = await readFile(new URL("../components/AIChat.astro", import.meta.url), "utf8");
        assert.match(aiSource, /data-partner-link/);
        assert.doesNotMatch(aiSource, /href=\{partnerBrowserUrl\(lang\)\}\s+target=/, "partner link must not target a real new tab");
        const host = panel.firstElementChild;
        const partner = app.window.document.createElement("a");
        partner.dataset.partnerLink = "";
        partner.href = `/en_US/browser/?url=${encodeURIComponent("https://gpt.crax.lol")}`;
        partner.textContent = "Get a free API key";
        host.append(partner);
        const tabsBefore = app.root.querySelectorAll('[data-action="select-tab"]').length;
        partner.click();
        await settle();
        await settle();
        const tabsAfter = app.root.querySelectorAll('[data-action="select-tab"]').length;
        assert.equal(tabsAfter, tabsBefore + 1, "clicking the partner link should open a new workspace tab");
        assert.ok(
            app.state.navigations.some((url) => String(url).includes("gpt.crax.lol")),
            `partner destination should load through the proxy, navigations: ${JSON.stringify(app.state.navigations)}`,
        );
        assert.equal(app.window.location.href, "https://nebula.example/en_US/browser/", "the real tab must not navigate away");
    } finally { app.close(); }
});

test("embedded-page open-tab messages open a workspace tab", async () => {
    const app = await fixture();
    try {
        await app.go("sf://ai");
        const tabsBefore = app.root.querySelectorAll('[data-action="select-tab"]').length;
        app.window.dispatchEvent(new app.window.MessageEvent("message", {
            data: { type: "superfission-open-tab", url: "https://example.com/bridge" },
            origin: "https://nebula.example",
        }));
        await settle();
        await settle();
        const tabsAfter = app.root.querySelectorAll('[data-action="select-tab"]').length;
        assert.equal(tabsAfter, tabsBefore + 1, "embedded link should open a new workspace tab");
        assert.ok(
            app.state.navigations.some((url) => String(url).includes("example.com/bridge")),
            `bridged destination should load through the proxy, navigations: ${JSON.stringify(app.state.navigations)}`,
        );
    } finally { app.close(); }
});

test("internal links and static-format index.svg URLs stay inside the workspace without full reloads", async () => {
    const app = await fixture();
    try {
        await app.go("sf://ai");
        const aiPanel = app.query(".workspace-ai-panel");
        assert.ok(aiPanel, "AI panel should open");

        // Re-opening sf://ai reuses the exact same panel without cloning or resetting chat state.
        await app.go("sf://ai");
        assert.equal(app.query(".workspace-ai-panel"), aiPanel, "AI panel should be reused");

        // Clicking an SVG-rewritten same-origin settings link opens an internal tab in-workspace.
        const link = app.window.document.createElement("a");
        link.href = "https://nebula.example/en_US/settings/appearance/index.svg";
        link.textContent = "Appearance";
        app.root.append(link);
        link.click();
        await settle();
        assert.equal(app.query("[data-address]").value, "sf://settings");
        assert.equal(app.state.frames.length, 0, "internal settings must not be proxied");

        // Clicking an SVG-rewritten Home link opens/focuses the browser's own
        // new-tab view instead of nesting a second browser or leaving the app.
        const homeLink = app.window.document.createElement("a");
        homeLink.href = "https://nebula.example/en_US/index.svg";
        homeLink.textContent = "Home";
        app.root.append(homeLink);
        homeLink.click();
        await settle();
        assert.equal(app.query("[data-empty]").hidden, false, "home opens the browser new-tab view");
        assert.equal(app.window.location.href, "https://nebula.example/en_US/browser/");
    } finally { app.close(); }
});

test("proxied iframe auto-recovers once if a CDN 404 lands on the proxy prefix", async () => {
    const app = await fixture();
    try {
        const googleShortcut = app.query('[data-action="open-shortcut"]');
        assert.equal(googleShortcut.dataset.url, "https://www.google.com/");
        googleShortcut.click();
        await settle();
        assert.equal(app.state.navigations.length, 1);
        assert.equal(app.state.navigations[0], "https://www.google.com/");

        // Simulate a same-origin CDN 404 landing inside the proxied iframe.
        const iframe = app.query("iframe");
        Object.defineProperty(iframe, "contentWindow", {
            configurable: true,
            value: {
                location: {
                    origin: "https://nebula.example",
                    pathname: "/study/science/0/NB2HI4DTHIXS653XO4XGO33PM5WGKLTDN5WS6",
                    href: "https://nebula.example/study/science/0/NB2HI4DTHIXS653XO4XGO33PM5WGKLTDN5WS6",
                },
            },
        });
        Object.defineProperty(iframe, "contentDocument", {
            configurable: true,
            value: {
                title: "",
                body: { textContent: "Couldn't find the requested file /dist/study/science/0/NB2HI4DTHIXS653XO4XGO33PM5WGKLTDN5WS6 in 3mpr/Superfission." },
            },
        });
        iframe.dispatchEvent(new app.window.Event("load"));
        await settle();
        assert.equal(app.state.navigations.length, 2, "first missed proxy 404 triggers one automatic retry");
        assert.equal(app.state.navigations[1], "https://www.google.com/");

        // A second 404 on the same navigation must not loop forever.
        iframe.dispatchEvent(new app.window.Event("load"));
        await settle();
        assert.equal(app.state.navigations.length, 2, "auto-recovery is bounded to one retry");
    } finally { app.close(); }
});

test("dynamic hover tooltips use English on en_US routes and Japanese on jp routes", async () => {
    const en = await fixture(null, { url: "https://nebula.example/en_US/browser/" });
    try {
        await en.go("https://example.com/");
        assert.equal(en.query('[data-action="bookmark"]').title, "Bookmark this page");
        assert.equal(en.query('[data-action="close-tab"]').title, "Close example.com");
        await en.click("bookmark");
        assert.equal(en.query('[data-action="bookmark"]').title, "Edit bookmark");
    } finally { en.close(); }

    const jp = await fixture(null, { url: "https://nebula.example/jp/browser/" });
    try {
        await jp.go("https://example.com/");
        assert.equal(jp.query('[data-action="bookmark"]').title, "このページをブックマーク");
        assert.equal(jp.query('[data-action="close-tab"]').title, "example.com を閉じる");
        await jp.click("bookmark");
        assert.equal(jp.query('[data-action="bookmark"]').title, "ブックマークを編集");
    } finally { jp.close(); }
});

test("mobile bottom navigation bar stays synchronized with desktop toolbar controls", async () => {
    const app = await fixture();
    try {
        const backButtons = Array.from(app.root.querySelectorAll('[data-action="back"]'));
        const lensButtons = Array.from(app.root.querySelectorAll('[data-action="lens-start"]'));
        assert.ok(backButtons.length >= 2, "renders both desktop and mobile back buttons");
        assert.ok(lensButtons.length >= 2, "renders both desktop and mobile Lens buttons");
        for (const btn of backButtons) assert.equal(btn.disabled, true, "back disabled on empty tab");

        await app.go("https://example.com/");
        for (const btn of backButtons) assert.equal(btn.disabled, true, "single-entry history keeps Back disabled on every bar");
        assert.equal(app.query('[data-action="reload"]').disabled, false, "reload enables once a page loads");

        // Trigger Lens from the mobile bottom bar button and verify all Lens buttons sync aria-pressed.
        const mobileLens = app.query('.workspace-mobile-bar [data-action="lens-start"]');
        assert.ok(mobileLens);
        mobileLens.click();
        await settle();
        assert.equal(app.query("[data-lens-overlay]").hidden, false);
        for (const btn of lensButtons) assert.equal(btn.getAttribute("aria-pressed"), "true");

        await app.click("lens-cancel");
        for (const btn of lensButtons) assert.equal(btn.getAttribute("aria-pressed"), "false");

        // Mobile bottom bar New tab button creates a new tab cleanly.
        const mobileNewTab = app.query('.workspace-mobile-bar [data-action="new-tab"]');
        mobileNewTab.click();
        await settle();
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 2);
    } finally { app.close(); }
});

test("vertical tabs toggle, rail collapse, and settings postMessage work live and persist", async () => {
    const app = await fixture();
    try {
        assert.equal(app.root.classList.contains("is-vertical-tabs"), false);
        await app.click("toggle-vertical-tabs");
        assert.equal(app.root.classList.contains("is-vertical-tabs"), true);
        assert.equal(app.window.localStorage.getItem("superfission-vertical-tabs"), "1");
        assert.equal(app.query('[data-action="toggle-vertical-tabs"]').getAttribute("aria-pressed"), "true");

        await app.click("toggle-rail-collapse");
        assert.equal(app.root.classList.contains("is-rail-collapsed"), true);

        // ArrowDown / ArrowUp navigate vertical tabs.
        await app.click("new-tab");
        const activeTab = app.query('[role="tab"][aria-selected="true"]');
        activeTab.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
        await settle();
        assert.equal(app.root.querySelectorAll('[role="tab"]')[0].getAttribute("aria-selected"), "true");

        // Embedded Appearance settings can toggle vertical tabs live via postMessage.
        app.window.dispatchEvent(new app.window.MessageEvent("message", {
            origin: "https://nebula.example",
            data: { type: "superfission-vertical-tabs", enabled: false },
        }));
        await settle();
        assert.equal(app.root.classList.contains("is-vertical-tabs"), false);
        assert.equal(app.root.classList.contains("is-rail-collapsed"), false);
        assert.equal(app.window.localStorage.getItem("superfission-vertical-tabs"), "0");
    } finally { app.close(); }
});

test("split view: open via tab menu, swap on secondary select, divider drag, lens guard, close semantics", async () => {
    const app = await fixture();
    try {
        await app.go("https://one.example/");
        await app.click("new-tab");
        await app.go("https://two.example/");
        await app.click("new-tab");
        await app.go("https://three.example/");
        const wrappers = () => Array.from(app.root.querySelectorAll(".workspace-tab"));
        const selectTab = (i) => app.root.querySelectorAll('[data-action="select-tab"]')[i].click();
        const iframes = () => Array.from(app.root.querySelectorAll("iframe"));
        const stage = () => app.query("[data-stage]");
        const divider = () => app.query("[data-split-divider]");
        const openCtxFor = (index) => {
            wrappers()[index].dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        };
        const pointer = (type, target, clientX, pointerId = 7) => {
            const event = new app.window.MouseEvent(type, { bubbles: true, cancelable: true, clientX, button: 0 });
            Object.defineProperties(event, {
                pointerId: { value: pointerId },
                isPrimary: { value: true },
                pointerType: { value: "mouse" },
            });
            target.dispatchEvent(event);
        };

        selectTab(0);
        await settle();
        openCtxFor(1);
        assert.match(app.query("[data-ctx-split-label]").textContent, /Open in split view/);
        assert.equal(app.query('[data-action="tab-ctx-split"]').disabled, false);
        await app.click("tab-ctx-split");
        assert.equal(stage().classList.contains("is-split"), true);
        assert.equal(divider().hidden, false);
        assert.equal(iframes()[0].hidden, false, "primary visible");
        assert.equal(iframes()[1].hidden, false, "secondary visible");
        assert.equal(iframes()[2].hidden, true, "third tab stays hidden");
        assert.equal(iframes()[0].style.order, "1");
        assert.equal(iframes()[1].style.order, "3");
        assert.match(iframes()[0].style.flexBasis, /50%/);
        assert.equal(wrappers()[1].classList.contains("is-split-secondary"), true);

        // Lens refuses to start while split is active.
        await app.click("lens-start");
        assert.equal(app.query("[data-lens-overlay]").hidden, true);

        // Clicking the secondary swaps panes.
        selectTab(1);
        await settle();
        assert.equal(app.query("[data-address]").value, "https://two.example/");
        assert.equal(app.query('[role="tab"][aria-selected="true"]').dataset.id, wrappers()[1].dataset.id);
        assert.equal(iframes()[1].style.order, "1", "new primary is first pane");
        assert.equal(iframes()[0].style.order, "3", "old primary became secondary");
        assert.equal(wrappers()[0].classList.contains("is-split-secondary"), true);

        // Divider drag resizes and persists only on release (clamped 20%).
        const rect = { x: 0, y: 0, width: 1000, height: 800, left: 0, top: 0, right: 1000, bottom: 800, toJSON: () => ({}) };
        stage().getBoundingClientRect = () => rect;
        pointer("pointerdown", divider(), 500);
        pointer("pointermove", divider(), 300);
        assert.match(iframes()[1].style.flexBasis, /30%/, "primary follows divider");
        assert.equal(app.window.localStorage.getItem("superfission-split-ratio"), null, "not persisted mid-drag");
        pointer("pointermove", divider(), 50);
        assert.match(iframes()[1].style.flexBasis, /20%/, "ratio clamped");
        pointer("pointerup", divider(), 50);
        assert.equal(app.window.localStorage.getItem("superfission-split-ratio"), "0.2");

        // Selecting a third tab closes the split.
        selectTab(2);
        await settle();
        assert.equal(stage().classList.contains("is-split"), false);
        assert.equal(divider().hidden, true);
        assert.equal(iframes()[2].hidden, false);
        assert.equal(iframes()[0].hidden, true);

        // Reopen (active=three, secondary=one), then close the secondary pane.
        openCtxFor(0);
        await app.click("tab-ctx-split");
        assert.equal(stage().classList.contains("is-split"), true);
        const secondaryId = wrappers()[0].dataset.id;
        app.root.querySelector(`[data-action="close-tab"][data-id="${secondaryId}"]`).click();
        await settle();
        assert.equal(stage().classList.contains("is-split"), false, "closing secondary closes split");
        assert.equal(iframes().length, 2);
        assert.equal(app.query("[data-address]").value, "https://three.example/");

        // Reopen (secondary=two), then close the primary: secondary takes over alone.
        const twoIndex = wrappers().findIndex((w) => w.querySelector('[role="tab"]').getAttribute("aria-label")?.startsWith("two.example"));
        openCtxFor(twoIndex);
        await app.click("tab-ctx-split");
        assert.equal(stage().classList.contains("is-split"), true);
        const primaryId = app.query('[role="tab"][aria-selected="true"]').dataset.id;
        app.root.querySelector(`[data-action="close-tab"][data-id="${primaryId}"]`).click();
        await settle();
        assert.equal(stage().classList.contains("is-split"), false);
        assert.equal(app.query("[data-address]").value, "https://two.example/");
    } finally { app.close(); }
});

test("extension side panel: open/toggle, action-click precedence, per-tab path and disable sync", async () => {
    const hosts = [];
    const renders = [];
    let disableSecondTab = false;
    const fakeManifest = {
        name: "Panel Ext",
        action: { default_title: "Panel Ext" },
        side_panel: { default_path: "panel.html" },
    };
    const fakeRecord = { id: "ext-a", enabled: true, name: "Panel Ext", manifest: fakeManifest };
    class FakeHost {
        constructor(callbacks) {
            this.callbacks = callbacks;
            this.clicked = [];
            hosts.push(this);
        }
        async start() {}
        dispose() {}
        async listExtensions() { return [fakeRecord]; }
        extensionActionPopupFor() { return null; }
        async dispatchActionClicked(extId) { this.clicked.push(extId); return true; }
        extensionSidePanelFor(extId, tabId) {
            if (tabId === 2 && disableSecondTab) return { path: "alt.html", enabled: false };
            return { path: tabId === 2 ? "alt.html" : "panel.html", enabled: true };
        }
        extensionSidePanelOpenOnActionClick() { return true; }
        broadcastTabsEvent() {}
        broadcastTabGroupsEvent() {}
        async applyContentScripts() {}
    }
    const app = await fixture(null, {
        dependencies: {
            "./extensions/host": { ExtensionHost: FakeHost },
            "./extensions/store": {
                getExtension: async () => fakeRecord,
                listExtensions: async () => [fakeRecord],
            },
            "./extensions/popup": {
                renderExtensionPopup: async (body, ext, opts) => {
                    renders.push(opts?.popupOverride);
                    body.replaceChildren(body.ownerDocument.createElement("iframe"));
                    return true;
                },
                revokeExtensionPopupBlobUrls: () => {},
            },
        },
    });
    try {
        await settle(); await settle(); await settle(); await settle();
        const host = hosts[0];
        assert.ok(host, "fake extension host constructed");
        await app.go("https://one.example/");
        const tabsNow = await host.callbacks.queryTabs({});
        const firstId = tabsNow[0].id;

        // chrome.sidePanel.open via the host callback renders the manifest panel docked.
        host.callbacks.openSidePanel("ext-a", firstId);
        await settle(); await settle(); await settle();
        const panel = () => app.query("[data-extension-sidepanel]");
        assert.ok(panel(), "side panel mounted in stage");
        assert.equal(panel().hidden, false);
        assert.equal(app.query("[data-stage]").classList.contains("is-ext-sidepanel-docked"), true);
        assert.deepEqual(renders, ["panel.html"]);
        assert.match(panel().querySelector(".workspace-ext-sidepanel-title").textContent, /Panel Ext/);

        // Repeat open toggles it closed.
        host.callbacks.openSidePanel("ext-a", firstId);
        await settle();
        assert.equal(panel(), null, "second open toggles closed");

        // Toolbar action with openPanelOnActionClick opens the panel and suppresses onClicked.
        const actionBtn = app.query('[data-action="extension-action"][data-ext-id="ext-a"]');
        assert.ok(actionBtn, "extension toolbar button rendered");
        actionBtn.click();
        await settle(); await settle(); await settle();
        assert.ok(panel(), "action click opened the side panel");
        assert.deepEqual(host.clicked, [], "dispatchActionClicked suppressed");

        // Switching to a tab with a different per-tab path re-renders that path.
        await app.click("new-tab");
        await app.go("https://two.example/");
        await settle(); await settle(); await settle();
        assert.equal(renders.at(-1), "alt.html", "per-tab path applied on tab switch");
        assert.equal(panel().hidden, false);

        // Disabling the panel for the active tab hides (but keeps) it on next select.
        disableSecondTab = true;
        const selectTab = (i) => app.root.querySelectorAll('[data-action="select-tab"]')[i].click();
        selectTab(0);
        await settle(); await settle(); await settle();
        selectTab(1);
        await settle();
        assert.ok(panel(), "panel stays mounted while disabled");
        assert.equal(panel().hidden, true);
        assert.equal(app.query("[data-stage]").classList.contains("is-ext-sidepanel-docked"), false);

        // Escape closes it entirely.
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await settle();
        assert.equal(panel(), null);
    } finally { app.close(); }
});

test("extras: Ctrl+Shift+K cloak toggles title/icon, Ctrl+Shift+C copies URL, group chip hover preview", async () => {
    const app = await fixture();
    try {
        await app.go("https://first.example/");
        await app.click("new-tab");
        await app.go("https://second.example/");
        const key = (init) => app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { bubbles: true, ...init }));

        // Cloak on/off restores the original title.
        app.window.document.title = "Superfission";
        key({ key: "k", ctrlKey: true, shiftKey: true });
        await settle();
        assert.equal(app.window.document.title, "Google Docs");
        assert.ok(app.window.document.querySelector('link[rel="icon"]'), "cloak favicon link present");
        key({ key: "k", ctrlKey: true, shiftKey: true });
        await settle();
        assert.equal(app.window.document.title, "Superfission");
        assert.equal(app.window.document.querySelector('link[rel="icon"]'), null, "created cloak icon removed on restore");

        // Copy page URL shortcut.
        let copied = "";
        Object.defineProperty(app.window.navigator, "clipboard", {
            configurable: true,
            value: { writeText: async (text) => { copied = text; } },
        });
        key({ key: "c", ctrlKey: true, shiftKey: true });
        await settle();
        assert.equal(copied, "https://second.example/");

        // Group both tabs cyan and hover the chip: preview lists members.
        const openCtxFor = (index) => {
            app.root.querySelectorAll(".workspace-tab")[index]
                .dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        };
        openCtxFor(0);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        openCtxFor(1);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        const chip = app.query(".workspace-tab-group-chip");
        assert.ok(chip);
        chip.dispatchEvent(new app.window.MouseEvent("pointerover", { bubbles: true, clientX: 10, clientY: 10 }));
        await new Promise((resolve) => setTimeout(resolve, 500));
        const preview = app.query("[data-tab-preview]");
        assert.equal(preview.hidden, false);
        assert.match(app.query("[data-tab-preview-title]").textContent, /Cyan/);
        assert.match(app.query("[data-tab-preview-sub]").textContent, /first\.example/);
        assert.match(app.query("[data-tab-preview-meta]").textContent, /2 tabs/);
        chip.dispatchEvent(new app.window.MouseEvent("pointerout", { bubbles: true }));
        await settle();
        assert.equal(preview.hidden, true);
    } finally { app.close(); }
});

test("translate: menu and tab-context actions open a translate.goog tab for web pages only", async () => {
    const app = await fixture();
    try {
        await app.go("https://news.example.com/story?x=1");
        const tabsBefore = app.root.querySelectorAll(".workspace-tab").length;
        await app.click("translate-page");
        await settle();
        assert.equal(app.root.querySelectorAll(".workspace-tab").length, tabsBefore + 1, "translate opens a new tab");
        const dest = app.state.navigations.at(-1);
        assert.match(dest, /news-example-com-translate\.goog\/story\?x=1&_x_tr_sl=auto&_x_tr_tl=en/);

        // Tab context menu on a web tab is enabled; on an internal tab disabled.
        const openCtx = (index) => app.root.querySelectorAll(".workspace-tab")[index]
            .dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        openCtx(0);
        assert.equal(app.query('[data-action="tab-ctx-translate"]').disabled, false);
        app.query("[data-tab-menu]").hidden = true;

        // Site info translate button follows the same gating.
        await app.click("toggle-site-info");
        assert.equal(app.query("[data-site-translate-btn]").disabled, false);
        await app.click("close-site-info");

        await app.go("sf://ai");
        const aiIndex = Array.from(app.root.querySelectorAll(".workspace-tab")).findIndex((w) => w.classList.contains("is-active"));
        openCtx(aiIndex);
        assert.equal(app.query('[data-action="tab-ctx-translate"]').disabled, true, "internal tabs cannot be translated");
    } finally { app.close(); }
});

test("reading list: tab menu + popover add, badge counts unread, opening marks read, remove is independent", async () => {
    const app = await fixture();
    try {
        await app.go("https://article.example/story");
        const openCtx = () => {
            app.root.querySelector(".workspace-tab")
                .dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        };
        const stored = () => JSON.parse(app.window.localStorage.getItem("superfission-reading-list") ?? "[]");

        // Tab menu: add to reading list.
        openCtx();
        assert.match(app.query("[data-ctx-reading-label]").textContent, /Add to reading list/);
        assert.equal(app.query('[data-action="tab-ctx-reading"]').disabled, false);
        await app.click("tab-ctx-reading");
        assert.equal(stored().length, 1);
        assert.equal(stored()[0].url, "https://article.example/story");
        assert.equal(stored()[0].read, false);
        assert.equal(app.query("[data-reading-unread-badge]").hidden, false);
        assert.equal(app.query("[data-reading-unread-badge]").textContent, "1");
        assert.match(app.query('[data-library-tab="reading"]').getAttribute("aria-label"), /1 unread/);

        // Reopening the menu offers removal; adding again via the popover keeps one entry.
        openCtx();
        assert.match(app.query("[data-ctx-reading-label]").textContent, /Remove from reading list/);
        app.query("[data-tab-menu]").hidden = true;
        await app.click("bookmark");
        assert.equal(app.query("[data-bookmark-reading]").checked, true, "popover reflects reading membership");
        app.query("[data-bookmark-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        assert.equal(stored().length, 1, "popover save does not duplicate the entry");

        // Library: reading tab lists the entry unread; folder select hidden.
        await app.click("show-reading");
        assert.equal(app.query("[data-library]").hidden, false);
        assert.equal(app.query("[data-library-title]").textContent, "Reading list");
        assert.equal(app.query("[data-library-folder]").hidden, true);
        const row = app.query('[data-library-items] [data-action="open-page"]');
        assert.equal(row.dataset.read, "false");
        assert.match(row.getAttribute("aria-label"), /\(unread\)/);

        // Opening from the library marks it read and clears the badge.
        await app.click("open-page");
        await settle();
        assert.equal(stored()[0].read, true);
        assert.equal(app.query("[data-reading-unread-badge]").hidden, true);

        // Remove via library row; the bookmark must survive.
        await app.click("show-reading");
        await app.click("remove-page");
        assert.equal(stored().length, 0);
        assert.match(app.state.raw ?? "", /article\.example/, "bookmark persists independently");
    } finally { app.close(); }
});

test("chrome.tabGroups: lifecycle events fire on group/rename/collapse/close and move() reorders as a block", async () => {
    const hosts = [];
    class FakeHost {
        constructor(callbacks) {
            this.callbacks = callbacks;
            this.groupEvents = [];
            this.tabsEvents = [];
            hosts.push(this);
        }
        async start() {}
        dispose() {}
        async listExtensions() { return []; }
        broadcastTabsEvent(payload) { this.tabsEvents.push(JSON.parse(JSON.stringify(payload))); }
        broadcastTabGroupsEvent(payload) { this.groupEvents.push(JSON.parse(JSON.stringify(payload))); }
    }
    const app = await fixture(null, { dependencies: { "./extensions/host": { ExtensionHost: FakeHost } } });
    try {
        await settle(); await settle(); await settle();
        const host = hosts[0];
        assert.ok(host, "fake extension host constructed");
        await app.go("https://first.example/");
        await app.click("new-tab");
        await app.go("https://second.example/");
        await app.click("new-tab");
        await app.go("https://third.example/");
        const wrappers = () => Array.from(app.root.querySelectorAll(".workspace-tab"));
        const order = () => wrappers().map((w) => w.dataset.id);
        const openCtxFor = (index) => {
            wrappers()[index].dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        };
        const names = () => host.groupEvents.map((e) => e.name);

        // Group first tab -> created; second tab joins same color -> no new group event.
        openCtxFor(0);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        assert.deepEqual(names(), ["created"]);
        const groupId = host.groupEvents[0].group.id;
        assert.equal(host.groupEvents[0].group.color, "cyan");
        openCtxFor(1);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        assert.deepEqual(names(), ["created"], "joining an existing group fires no group event");

        // Rename -> updated with same id.
        openCtxFor(0);
        const nameInput = app.query("[data-tab-group-name]");
        nameInput.value = "Work";
        nameInput.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await settle();
        assert.deepEqual(names(), ["created", "updated"]);
        assert.equal(host.groupEvents[1].group.id, groupId);
        assert.equal(host.groupEvents[1].group.title, "Work");

        // Collapse via chip -> updated{collapsed:true}; activating a member expands -> updated{collapsed:false}.
        app.query(".workspace-tab-group-chip").click();
        await settle();
        assert.equal(host.groupEvents.at(-1).name, "updated");
        assert.equal(host.groupEvents.at(-1).group.collapsed, true);
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true }));
        await settle();
        assert.equal(host.groupEvents.at(-1).name, "updated");
        assert.equal(host.groupEvents.at(-1).group.collapsed, false);

        // move() to the end, then back to 0: block moves, per-tab + group moved events fire.
        const initialOrder = order();
        host.groupEvents.length = 0;
        host.tabsEvents.length = 0;
        const movedGroup = await host.callbacks.moveTabGroup(groupId, { index: -1 });
        assert.equal(movedGroup.id, groupId);
        assert.deepEqual(order(), [initialOrder[2], initialOrder[0], initialOrder[1]]);
        assert.deepEqual(names(), ["moved"]);
        assert.equal(host.tabsEvents.filter((e) => e.name === "moved").length, 2);
        await host.callbacks.moveTabGroup(groupId, { index: 0 });
        assert.deepEqual(order(), initialOrder);

        // Errors: unknown id, missing index.
        await assert.rejects(() => host.callbacks.moveTabGroup(9999, { index: 0 }), /No tab group with id: 9999/);
        await assert.rejects(() => host.callbacks.moveTabGroup(groupId, {}), /Missing index/);

        // Pinned boundary: pin the third tab, then move(0) must clamp behind it (no-op here).
        openCtxFor(2);
        await app.click("tab-ctx-pin");
        assert.equal(wrappers()[0].classList.contains("is-pinned"), true);
        host.groupEvents.length = 0;
        await host.callbacks.moveTabGroup(groupId, { index: 0 });
        assert.equal(wrappers()[0].classList.contains("is-pinned"), true, "group did not enter the pinned prefix");
        assert.deepEqual(names(), [], "clamped no-op move fires no group event");

        // One API update with title+collapsed coalesces to a single updated event.
        await host.callbacks.updateTabGroup(groupId, { title: "Work2", collapsed: true });
        assert.equal(host.groupEvents.length, 1);
        assert.equal(host.groupEvents[0].name, "updated");
        assert.equal(host.groupEvents[0].group.title, "Work2");
        assert.equal(host.groupEvents[0].group.collapsed, true);
        await host.callbacks.updateTabGroup(groupId, { collapsed: false });

        // Closing members one by one: removed fires only with the last member.
        host.groupEvents.length = 0;
        const memberIds = wrappers().filter((w) => w.dataset.groupName === "Work2").map((w) => w.dataset.id);
        assert.equal(memberIds.length, 2);
        const closeById = (id) => app.root.querySelector(`[data-action="close-tab"][data-id="${id}"]`).click();
        closeById(memberIds[0]);
        await settle();
        assert.deepEqual(names(), [], "group survives with one member");
        closeById(memberIds[1]);
        await settle();
        assert.deepEqual(names(), ["removed"]);
        assert.equal(host.groupEvents[0].group.id, groupId);
        assert.equal(host.groupEvents[0].group.title, "Work2");
    } finally { app.close(); }
});

test("keyboard: Ctrl+T/W, Ctrl+Shift+PageDown moves the tab, F11 fullscreen, sf://shortcuts popover", async () => {
    const app = await fixture();
    try {
        await app.go("https://first.example/");
        await app.click("new-tab");
        await app.go("https://second.example/");
        await app.click("new-tab");
        await app.go("https://third.example/");
        const wrappers = () => Array.from(app.root.querySelectorAll(".workspace-tab"));
        const key = (init) => app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { bubbles: true, ...init }));

        key({ key: "t", ctrlKey: true });
        await settle();
        assert.equal(wrappers().length, 4, "Ctrl+T opens a new tab");
        key({ key: "w", ctrlKey: true });
        await settle();
        assert.equal(wrappers().length, 3, "Ctrl+W closes the current tab");

        // Move the first tab one step right via Ctrl+Shift+PageDown.
        wrappers()[0].querySelector('[role="tab"]').click();
        await settle();
        const before = wrappers().map((w) => w.dataset.id);
        key({ key: "PageDown", ctrlKey: true, shiftKey: true });
        await settle();
        const after = wrappers().map((w) => w.dataset.id);
        assert.deepEqual(after, [before[1], before[0], before[2]], "active tab moved right");

        // F11 toggles fullscreen (stubbed element API).
        let fullscreenCalls = 0;
        app.window.document.documentElement.requestFullscreen = async () => { fullscreenCalls++; };
        key({ key: "F11" });
        await settle();
        assert.equal(fullscreenCalls, 1);

        // sf://shortcuts opens the reference popover; Escape closes it.
        await app.go("sf://shortcuts");
        assert.equal(app.query("[data-shortcuts-pop]").hidden, false);
        assert.match(app.query("[data-shortcuts-list]").textContent, /Ctrl\+Shift\+S/);
        assert.match(app.query("[data-shortcuts-list]").textContent, /Screenshot/);
        key({ key: "Escape" });
        assert.equal(app.query("[data-shortcuts-pop]").hidden, true);
    } finally { app.close(); }
});

test("screenshot: menu action captures the active tab into Downloads", async () => {
    const app = await fixture(null, {
        captureLensSelection: async (iframe, stage, rect, meta) => ({
            dataUrl: "data:image/jpeg;base64,SHOT",
            extractedText: "",
            imageAlts: [],
            pageTitle: meta.pageTitle,
            pageUrl: meta.pageUrl,
            captureMode: "dom-canvas",
        }),
    });
    try {
        assert.ok(app.query('[data-action="screenshot"]'), "screenshot menu item exists");
        await app.go("https://alpha.example/article");
        const iframe = app.query("iframe");
        const rect = { x: 0, y: 0, width: 1280, height: 800, left: 0, top: 0, right: 1280, bottom: 800, toJSON: () => ({}) };
        app.query("[data-stage]").getBoundingClientRect = () => rect;
        iframe.getBoundingClientRect = () => rect;
        const prefix = app.state.frames[app.state.frames.length - 1].prefix;
        Object.defineProperty(iframe, "contentWindow", {
            configurable: true,
            value: {
                location: {
                    origin: "https://nebula.example",
                    pathname: `${prefix}${encodeURIComponent("https://alpha.example/article")}`,
                    href: `https://nebula.example${prefix}${encodeURIComponent("https://alpha.example/article")}`,
                },
            },
        });
        Object.defineProperty(iframe, "contentDocument", {
            configurable: true,
            value: { title: "Alpha", body: { textContent: "alpha" }, querySelectorAll: () => [] },
        });
        iframe.dispatchEvent(new app.window.Event("load"));
        await settle();
        await settle();
        await app.click("screenshot");
        await settle();
        await app.go("sf://downloads");
        const rows = app.root.querySelectorAll('[data-library-items] [data-action="open-page"]');
        assert.equal(rows.length, 1);
        assert.match(rows[0].textContent, /Alpha-screenshot-.*\.jpg/);
    } finally { app.close(); }
});

test("custom New Tab shortcuts: add/remove persists, bookmarks bar overflow appears", async () => {
    const bookmarks = Array.from({ length: 8 }, (_, i) => ({
        url: `https://bar${i + 1}.example/`, title: `Bar ${i + 1}`, visitedAt: 1,
    }));
    const app = await fixture(JSON.stringify({ version: 1, bookmarks }));
    try {
        const overflow = app.query('[data-bookmarks-bar] [data-action="show-bookmarks"]');
        assert.ok(overflow, "overflow chip rendered when bar exceeds six");
        assert.match(overflow.title, /2 more bookmarks/);

        const nameInput = app.query("[data-shortcut-name]");
        const urlInput = app.query("[data-shortcut-url]");
        urlInput.value = "https://docs.example/guide";
        nameInput.value = "Docs";
        app.query("[data-shortcut-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        const tile = app.query('[data-action="open-shortcut"][data-url="https://docs.example/guide"]');
        assert.ok(tile, "custom shortcut tile rendered");
        assert.match(tile.textContent, /Docs/);
        assert.match(app.window.localStorage.getItem("superfission-custom-shortcuts") ?? "", /docs\.example/);
        await app.click("remove-shortcut");
        assert.equal(app.query('[data-action="open-shortcut"][data-url="https://docs.example/guide"]'), null, "remove deletes the custom tile");
        assert.equal(app.window.localStorage.getItem("superfission-custom-shortcuts"), "[]");
    } finally { app.close(); }
});

test("dragging onto a group chip joins the group; chip menu ungroups and closes the group", async () => {
    const app = await fixture();
    try {
        await app.go("https://first.example/");
        await app.click("new-tab");
        await app.go("https://second.example/");
        await app.click("new-tab");
        await app.go("https://third.example/");
        await app.click("new-tab");
        await app.go("https://fourth.example/");
        const openCtxFor = (index) => {
            app.root.querySelectorAll(".workspace-tab")[index]
                .dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        };
        const wrappers = () => Array.from(app.root.querySelectorAll(".workspace-tab"));
        const chip = () => app.root.querySelector(".workspace-tab-group-chip");

        openCtxFor(0);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        openCtxFor(1);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        assert.ok(chip());

        // Drag the third (ungrouped) tab onto the chip.
        const third = wrappers()[2];
        third.dispatchEvent(new app.window.Event("dragstart", { bubbles: true }));
        chip().dispatchEvent(new app.window.Event("dragover", { bubbles: true, cancelable: true }));
        assert.equal(chip().classList.contains("is-drop-target"), true, "chip highlights as drop target");
        chip().dispatchEvent(new app.window.Event("drop", { bubbles: true, cancelable: true }));
        await settle();
        assert.equal(wrappers().filter((w) => w.dataset.groupColor === "cyan").length, 3, "dragged tab joined the group");
        assert.match(chip().textContent, /3/);

        // Chip context menu -> ungroup the whole group.
        chip().dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 30 }));
        assert.equal(app.query("[data-group-menu]").hidden, false);
        await app.click("group-ctx-ungroup");
        assert.equal(chip(), null, "chip disappears after ungroup");
        assert.equal(wrappers().filter((w) => w.dataset.groupColor).length, 0);

        // Re-group two tabs, then close the group from its menu.
        openCtxFor(0);
        app.query('[data-action="tab-ctx-group"][data-color="red"]').click();
        await settle();
        openCtxFor(1);
        app.query('[data-action="tab-ctx-group"][data-color="red"]').click();
        await settle();
        assert.ok(chip());
        chip().dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 30 }));
        await app.click("group-ctx-close");
        assert.equal(wrappers().length, 2, "group tabs closed, others remain");
    } finally { app.close(); }
});

test("named tab groups: rename propagates, chip collapses, activation expands, ungroup is per-tab", async () => {
    const app = await fixture();
    try {
        await app.go("https://first.example/");
        await app.click("new-tab");
        await app.go("https://second.example/");
        await app.click("new-tab");
        await app.go("https://third.example/");

        const openCtxFor = (index) => {
            const tabEl = app.root.querySelectorAll(".workspace-tab")[index];
            tabEl.dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        };
        const chip = () => app.root.querySelector(".workspace-tab-group-chip");
        const wrappers = () => Array.from(app.root.querySelectorAll(".workspace-tab"));

        // Same color on two tabs makes one (unnamed) group with a chip.
        openCtxFor(0);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        openCtxFor(1);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        assert.ok(chip(), "two same-color tabs render a group chip");
        assert.match(chip().textContent, /Cyan/);
        assert.match(chip().textContent, /2/);

        // Renaming via Enter in the menu input renames the whole cohort.
        openCtxFor(0);
        const nameInput = app.query("[data-tab-group-name]");
        assert.equal(nameInput.value, "");
        nameInput.value = " Work ";
        nameInput.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        await settle();
        assert.equal(app.query("[data-tab-menu]").hidden, true, "Enter applies and closes the menu");
        assert.deepEqual(wrappers().slice(0, 2).map((w) => w.dataset.groupName), ["Work", "Work"]);
        assert.match(chip().textContent, /Work/);

        // Duplicating a member joins the group (count grows to 3).
        openCtxFor(0);
        await app.click("tab-ctx-duplicate");
        assert.equal(wrappers().length, 4);
        assert.match(chip().textContent, /3/);

        // Collapsing hides members, persists state, and moves activation out.
        chip().click();
        await settle();
        assert.equal(wrappers().length, 1, "only the ungrouped tab remains visible");
        assert.equal(chip().getAttribute("aria-expanded"), "false");
        assert.match(app.window.localStorage.getItem("superfission-collapsed-tab-groups") ?? "", /cyan\|work/);

        // Ctrl+Tab cycles onto a member, which auto-expands the group.
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Tab", ctrlKey: true, bubbles: true }));
        await settle();
        assert.equal(wrappers().length, 4, "activating a member expands its group");
        assert.equal(chip().getAttribute("aria-expanded"), "true");
        assert.equal(app.query('[role="tab"][aria-selected="true"]').dataset.id, wrappers()[0].dataset.id);

        // Ungrouping one member leaves the rest of the group intact.
        openCtxFor(0);
        app.query('[data-action="tab-ctx-group"][data-color=""]').click();
        await settle();
        assert.equal(wrappers()[0].dataset.groupColor, undefined);
        assert.equal(wrappers().filter((w) => w.dataset.groupName === "Work").length, 2);
        assert.match(chip().textContent, /2/);

        // Collapsing again, then closing every member prunes persisted state.
        chip().click();
        await settle();
        const thirdIndex = wrappers().findIndex((w) => !w.dataset.groupColor);
        openCtxFor(thirdIndex);
        await app.click("tab-ctx-close-others");
        await settle();
        assert.equal(wrappers().length, 1);
        assert.doesNotMatch(app.window.localStorage.getItem("superfission-collapsed-tab-groups") ?? "", /cyan\|work/, "stale collapse state is pruned");
    } finally { app.close(); }
});

test("Chrome tab features: pinning, real media muting, grouping, duplicating, closing others, and Ctrl+Shift+T reopen", async () => {
    const app = await fixture();
    try {
        await app.go("https://first.example/");
        await app.click("new-tab");
        await app.go("https://second.example/");
        await app.click("new-tab");
        await app.go("https://third.example/");

        const openCtxFor = (index) => {
            const tabEl = app.root.querySelectorAll(".workspace-tab")[index];
            tabEl.dispatchEvent(new app.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
        };

        // Pin the second tab -> moves to index 0 ahead of unpinned tabs.
        openCtxFor(1);
        assert.equal(app.query("[data-tab-menu]").hidden, false);
        await app.click("tab-ctx-pin");
        const afterPin = Array.from(app.root.querySelectorAll(".workspace-tab"));
        assert.equal(afterPin[0].classList.contains("is-pinned"), true);
        assert.match(afterPin[0].querySelector('[role="tab"]').getAttribute("aria-label"), /^second\.example, pinned/);

        // Enable vertical tabs -> pinned/unpinned divider renders between pinned and regular tabs.
        await app.click("toggle-vertical-tabs");
        assert.ok(app.query(".workspace-tab-pinned-divider"), "vertical mode separates pinned tabs from regular tabs");

        // Mute the pinned tab (second.example) -> mutes <video> inside its iframe and shows mute badge.
        const secondIframe = Array.from(app.root.querySelectorAll("iframe"))[1];
        const fakeVideo = { muted: false };
        Object.defineProperty(secondIframe, "contentDocument", {
            configurable: true,
            value: {
                documentElement: null,
                querySelectorAll: (sel) => (sel === "audio, video" ? [fakeVideo] : []),
            },
        });
        openCtxFor(0);
        await app.click("tab-ctx-mute");
        assert.equal(fakeVideo.muted, true, "tab mute mutes media elements inside the tab");
        assert.ok(app.query(".workspace-tab.is-muted .workspace-tab-mute"), "muted tab shows clickable mute badge");

        // Clicking the mute badge on the tab unmutes the media element directly.
        app.query(".workspace-tab-mute").click();
        await settle();
        assert.equal(fakeVideo.muted, false, "unmuting restores media element muted state");
        assert.equal(app.query(".workspace-tab-mute"), null);

        // Group color swatch applies data-group-color="cyan" to the tab.
        openCtxFor(1);
        app.query('[data-action="tab-ctx-group"][data-color="cyan"]').click();
        await settle();
        assert.equal(app.root.querySelectorAll(".workspace-tab")[1].dataset.groupColor, "cyan");

        // Duplicate clones the tab (including URL & group color) right beside it.
        const countBeforeDup = app.root.querySelectorAll(".workspace-tab").length;
        openCtxFor(1);
        await app.click("tab-ctx-duplicate");
        await settle();
        assert.equal(app.root.querySelectorAll(".workspace-tab").length, countBeforeDup + 1);
        assert.equal(app.root.querySelectorAll(".workspace-tab")[2].dataset.groupColor, "cyan");

        // Close other tabs keeps the pinned tab (index 0) and the selected target tab (index 1).
        openCtxFor(1);
        await app.click("tab-ctx-close-others");
        await settle();
        assert.equal(app.root.querySelectorAll(".workspace-tab").length, 2, "pinned tab + kept tab survive close-others");

        // Ctrl+Shift+T reopens the most recently closed tab!
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "T", ctrlKey: true, shiftKey: true, bubbles: true }));
        await settle();
        assert.equal(app.root.querySelectorAll(".workspace-tab").length, 3, "Ctrl+Shift+T reopens a closed tab");
    } finally { app.close(); }
});

test("Chrome Find in Page, per-tab Zoom, Omnibox autocomplete, Tab Search, Site Info, Downloads, View Source, and Ctrl+1..9 shortcuts", async () => {
    const app = await fixture();
    try {
        await app.go("https://alpha.example/article");
        const iframe = app.query("iframe");
        const doc = app.window.document.implementation.createHTMLDocument("Alpha Article");
        doc.body.innerHTML = "<p>Superfission splits atoms. Superfission is fast. superfission!</p>";
        Object.defineProperty(iframe, "contentDocument", { configurable: true, value: doc });

        // 1. Find in Page via Ctrl+F: counts case-insensitive vs case-sensitive matches and cycles cleanly.
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true }));
        await settle();
        assert.equal(app.query("[data-find-bar]").hidden, false);
        const findInput = app.query("[data-find-input]");
        findInput.value = "Superfission";
        findInput.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        assert.equal(app.query("[data-find-count]").textContent, "1 / 3");
        await app.click("find-next");
        assert.equal(app.query("[data-find-count]").textContent, "2 / 3");
        await app.click("find-case");
        assert.equal(app.query("[data-find-count]").textContent, "1 / 2", "case-sensitive excludes lowercase match");
        await app.click("find-close");
        assert.equal(app.query("[data-find-bar]").hidden, true);

        // 2. Per-tab Zoom via Ctrl+= / badge reset.
        assert.equal(app.query("[data-zoom-badge]").hidden, true);
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "=", ctrlKey: true, bubbles: true }));
        assert.equal(app.query("[data-zoom-badge]").hidden, false);
        assert.equal(app.query("[data-zoom-badge]").textContent, "110%");
        assert.equal(doc.documentElement.style.zoom, "110%");
        await app.click("zoom-reset");
        assert.equal(app.query("[data-zoom-badge]").hidden, true);
        assert.equal(doc.documentElement.style.zoom, "");

        // 3. Site Info popover opens from the address bar icon.
        await app.click("toggle-site-info");
        assert.equal(app.query("[data-site-info]").hidden, false);
        assert.equal(app.query("[data-site-info-host]").textContent, "alpha.example");
        await app.click("close-site-info");
        assert.equal(app.query("[data-site-info]").hidden, true);

        // 4. View Page Source (Ctrl+U) opens a safe view-source tab.
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "u", ctrlKey: true, bubbles: true }));
        await settle();
        assert.equal(app.root.querySelectorAll('[role="tab"]').length, 2);
        assert.match(app.query("[data-address]").value, /^view-source:https:\/\/alpha\.example\/article/);

        // 5. Omnibox autocomplete offers "Switch to tab" for other open tabs and sf:// pages.
        const address = app.query("[data-address]");
        address.value = "alpha";
        address.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        assert.equal(app.query("[data-omnibox-list]").hidden, false);
        assert.match(app.query("[data-omnibox-list]").textContent, /Switch to tab/);
        address.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        app.query("[data-address-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        assert.equal(app.query("[data-address]").value, "https://alpha.example/article", "selecting Switch to tab focuses tab 1");

        // 6. Ctrl+2 switches straight to tab 2; Ctrl+1 switches back to tab 1.
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "2", ctrlKey: true, bubbles: true }));
        assert.match(app.query("[data-address]").value, /^view-source:/);
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "1", ctrlKey: true, bubbles: true }));
        assert.equal(app.query("[data-address]").value, "https://alpha.example/article");

        // 7. Tab Search (Ctrl+Shift+A) filters open tabs and switches on Enter.
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "A", ctrlKey: true, shiftKey: true, bubbles: true }));
        assert.equal(app.query("[data-tab-search]").hidden, false);
        const tsInput = app.query("[data-tab-search-input]");
        tsInput.value = "view-source";
        tsInput.dispatchEvent(new app.window.Event("input", { bubbles: true }));
        tsInput.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        await settle();
        assert.equal(app.query("[data-tab-search]").hidden, true);
        assert.match(app.query("[data-address]").value, /^view-source:/);

        // 8. Downloads Manager via sf://downloads & Ctrl+J.
        await app.go("sf://downloads");
        assert.equal(app.query("[data-library]").hidden, false);
        assert.equal(app.query("[data-library-title]").textContent, "Downloads");
    } finally { app.close(); }
});

test("devtools: hooks the frame console, evaluates JavaScript, inspects elements and lists network", async () => {
    const app = await fixture();
    try {
        await app.go("https://one.example/");
        const iframe = app.query("iframe");
        const frameWin = iframe.contentWindow;
        const frameDoc = iframe.contentDocument;
        assert.ok(frameWin && frameDoc, "frame window/document available");

        await app.click("toggle-devtools");
        assert.equal(app.query("[data-devtools]").hidden, false, "devtools panel opens");
        assert.equal(frameWin.__sfDevtoolsHooked, true, "frame hook installed on open");

        // Page console output is mirrored into the panel.
        frameWin.console.log("hello from the page");
        frameWin.console.warn("careful now");
        app.query('[data-action="devtools-tab"][data-devtools-tab-btn="console"]').click();
        await settle();
        let logsText = app.query("[data-devtools-logs]").textContent;
        assert.match(logsText, /hello from the page/);
        assert.match(logsText, /careful now/);

        // Console eval runs in the frame and shows the result.
        const input = app.query("[data-devtools-console-input]");
        input.value = "21 * 2";
        app.query("[data-devtools-console-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        logsText = app.query("[data-devtools-logs]").textContent;
        assert.match(logsText, /21 \* 2/);
        assert.ok(
            Array.from(app.query("[data-devtools-logs]").querySelectorAll(".workspace-devtools-log"))
                .some((row) => row.textContent.trim() === "42"),
            "result row shows 42",
        );
        assert.equal(frameWin["$_"], 42, "$_ holds the last result");

        // Elements: build DOM in the frame, refresh, select, inspect.
        frameDoc.body.innerHTML = '<div id="app" class="card big" data-role="main">Hi there</div>';
        app.query('[data-action="devtools-tab"][data-devtools-tab-btn="elements"]').click();
        await settle();
        app.query('[data-action="devtools-refresh-elements"]').click();
        await settle();
        const treeText = app.query("[data-devtools-tree]").textContent;
        assert.match(treeText, /div#app\.card\.big/);
        const row = app.query('[data-devtools-tree] [data-action="devtools-select-element"]');
        Array.from(app.query("[data-devtools-tree]").querySelectorAll("button"))
            .find((btn) => btn.textContent.includes("div#app"))?.click();
        await settle();
        const detailText = app.query("[data-devtools-detail]").textContent;
        assert.match(detailText, /data-role/);
        assert.match(detailText, /main/);
        assert.ok(row, "element rows rendered");
        frameWin.eval("window.__dtEl = document.querySelector('#app')");
        input.value = "$0.id";
        app.query("[data-devtools-console-form]").dispatchEvent(new app.window.Event("submit", { bubbles: true, cancelable: true }));
        await settle();
        assert.match(app.query("[data-devtools-logs]").textContent, /"app"/, "$0 resolves to the selected element");

        // Network: hooked entries render with status/type and decode.
        frameWin.__sfDevtoolsNetwork.push({
            url: "https://api.one.example/items", method: "GET", status: 200,
            type: "fetch", durationMs: 25, sizeBytes: 1234, time: Date.now(),
        });
        app.query('[data-action="devtools-tab"][data-devtools-tab-btn="network"]').click();
        await settle();
        app.query('[data-action="devtools-refresh-network"]').click();
        await settle();
        const netText = app.query("[data-devtools-network-list]").textContent;
        assert.match(netText, /api\.one\.example\/items/);
        assert.match(netText, /200/);
        assert.match(app.query("[data-devtools-network-summary]").textContent, /1 requests/);

        // Esc closes the panel (global keydown on the workspace window).
        app.window.dispatchEvent(new app.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        await settle();
        assert.equal(app.query("[data-devtools]").hidden, true, "Escape closes devtools");
    } finally { app.close(); }
});

test("internal destinations preserve CDN package prefix even when hosted at root or locale root", async () => {
    for (const [hostUrl, expectedSrc] of [
        ["https://cdn.jsdelivr.net/gh/3mpr/Superfission@abc/dist/index.svg", "https://cdn.jsdelivr.net/gh/3mpr/Superfission@abc/dist/en_US/catalog/index.svg?page=1#nebula-embed"],
        ["https://cdn.jsdelivr.net/gh/3mpr/Superfission@abc/dist/en_US/", "https://cdn.jsdelivr.net/gh/3mpr/Superfission@abc/dist/en_US/catalog/?page=1#nebula-embed"],
        ["https://cdn.jsdelivr.net/gh/3mpr/Superfission@abc/dist/en_US/browser/", "https://cdn.jsdelivr.net/gh/3mpr/Superfission@abc/dist/en_US/catalog/?page=1#nebula-embed"],
    ]) {
        const app = await fixture(null, { url: hostUrl });
        try {
            await app.go("sf://catalog");
            assert.equal(
                app.query("iframe").getAttribute("src"),
                expectedSrc,
                `package prefix preserved from ${hostUrl}`,
            );
        } finally { app.close(); }
    }
});
