import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { JSDOM } from "jsdom";
import ts from "typescript";

const source = await readFile(new URL("../pages/[lang]/catalog/index.astro", import.meta.url), "utf8");
const markup = source.split("<script>")[0].replace(/^---[\s\S]*?---/, "").replace("data-lang={lang}", 'data-lang="en_US"');
const compiled = ts.transpileModule(source.split("<script>")[1].split("</script>")[0], {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const settle = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };
const assets = {
    moon: { title: "Moon", author: "Luna", description: "A dark theme", image: "moon.png", tags: ["night"], version: "1.0", type: "theme" },
    sun: { title: "Sun", author: "Sol", description: "A light theme", image: "sun.png", tags: ["day"], version: "1.0", type: "theme" },
    plugin: { title: "Moon tools", author: "Luna", description: "Page tools", image: "tools.png", tags: ["night"], version: "1.0", type: "plugin-page" },
};

async function fixture(query = "") {
    const dom = new JSDOM(markup, { url: `https://nebula.example/en_US/catalog/${query}`, runScripts: "outside-only" });
    const { window } = dom;
    window.history.replaceState({ astro: "preserved" }, "");
    const state = { requests: [], media: [], history: [], frames: new Map(), nextFrame: 0 };
    const replaceState = window.history.replaceState.bind(window.history);
    window.history.replaceState = (...args) => { state.history.push(args); return replaceState(...args); };
    window.requestAnimationFrame = (callback) => {
        const id = ++state.nextFrame;
        state.frames.set(id, callback);
        return id;
    };
    window.cancelAnimationFrame = (id) => state.frames.delete(id);
    const dependencies = {
        "@utils/catalogFetch": {
            async catalogFetch(path) { state.requests.push(path); return Response.json({ assets, pages: 10 }); },
            async applyCatalogMedia(root) { state.media.push(Array.from(root.children, (card) => !card.hidden)); },
        },
        "@utils/events": { EventHandler: class {
            constructor({ events }) { this.events = events; }
            bind() { for (const [name, callback] of Object.entries(this.events)) window.document.addEventListener(name, callback); }
        } },
    };
    const context = dom.getInternalVMContext();
    context.exports = {};
    context.require = (name) => {
        assert.ok(name in dependencies, `Unexpected dependency ${name}`);
        return dependencies[name];
    };
    vm.runInContext(compiled, context);
    window.document.dispatchEvent(new window.Event("astro:page-load"));
    await settle();
    return {
        window, state,
        query: (selector) => window.document.querySelector(selector),
        cards: () => Array.from(window.document.querySelectorAll("[data-catalog-card]")),
        input(value) {
            const input = window.document.querySelector("#catalog-query");
            input.value = value;
            input.dispatchEvent(new window.Event("input", { bubbles: true }));
        },
        async flushFrames() {
            const frames = Array.from(state.frames.values());
            state.frames.clear();
            for (const callback of frames) callback(0);
            await settle();
        },
        close() { window.document.dispatchEvent(new window.Event("astro:before-swap")); window.close(); },
    };
}

test("initial catalog filters apply before lazy media registration and pagination remains bounded", async () => {
    const app = await fixture("?page=5&q=moon&type=theme");
    try {
        assert.deepEqual(app.state.requests, ["/api/catalog-assets?page=5"]);
        assert.deepEqual(app.state.media, [[true, false, false]]);
        assert.equal(app.query("#catalog-status").textContent, "1 of 3 packages shown on page 5 of 10.");
        assert.equal(app.query("#catalog-filters").disabled, false);
        assert.ok(app.query("#catalog-pagination").children.length < 10);
        for (const image of app.query("#catalog-cards").querySelectorAll("img")) {
            assert.equal(image.getAttribute("loading"), "lazy");
            assert.equal(image.getAttribute("decoding"), "async");
            assert.equal(image.hasAttribute("src"), false);
        }
        for (const link of app.query("#catalog-pagination").querySelectorAll("a")) {
            assert.equal(new URL(link.href).searchParams.get("q"), "moon");
            assert.equal(new URL(link.href).searchParams.get("type"), "theme");
        }
    } finally { app.close(); }
});

test("rapid search input batches into one frame and preserves cards, media, and history state", async () => {
    const app = await fixture();
    try {
        const original = app.cards();
        app.input("m");
        app.input("mo");
        app.input("moon");
        assert.equal(app.state.frames.size, 1);
        assert.deepEqual(app.cards().map((card) => card.hidden), [false, false, false]);
        await app.flushFrames();
        assert.deepEqual(app.cards(), original);
        assert.deepEqual(app.cards().map((card) => card.hidden), [false, true, false]);
        assert.equal(app.state.media.length, 1);
        assert.equal(app.state.requests.length, 1);
        assert.equal(app.state.history.length, 1);
        assert.deepEqual(app.state.history[0][0], { astro: "preserved" });
        assert.equal(new URL(app.window.location.href).searchParams.get("q"), "moon");
    } finally { app.close(); }
});

test("equivalent filters do not rewrite hidden attributes and unchanged matches keep their nodes", async () => {
    const app = await fixture();
    try {
        const mutations = [];
        const observer = new app.window.MutationObserver((records) => mutations.push(...records));
        observer.observe(app.query("#catalog-cards"), { attributes: true, subtree: true, attributeFilter: ["hidden"] });
        app.input("moon");
        await app.flushFrames();
        assert.equal(mutations.length, 1);
        app.input(" MOON ");
        await app.flushFrames();
        assert.equal(mutations.length, 1);
        app.input("moo");
        await app.flushFrames();
        assert.equal(mutations.length, 1);
        observer.disconnect();
        assert.equal(app.query("#catalog-status").textContent, "2 of 3 packages shown on page 1 of 10.");
    } finally { app.close(); }
});

test("type changes, clear, and form submit flush scheduled filters without leaving stale work", async () => {
    const app = await fixture();
    try {
        app.input("moon");
        app.query("#catalog-type").value = "plugin";
        app.query("#catalog-type").dispatchEvent(new app.window.Event("change"));
        assert.equal(app.state.frames.size, 0);
        assert.deepEqual(app.cards().map((card) => card.hidden), [true, true, false]);
        app.input("nothing");
        app.query("#catalog-clear").click();
        assert.equal(app.state.frames.size, 0);
        assert.deepEqual(app.cards().map((card) => card.hidden), [false, false, false]);
        assert.equal(app.query("#catalog-clear").disabled, true);
        app.input("no matches");
        app.query("#catalog-search").dispatchEvent(new app.window.Event("submit", { cancelable: true }));
        assert.equal(app.state.frames.size, 0);
        assert.equal(app.query("#catalog-empty").hidden, false);
        assert.equal(new URL(app.window.location.href).searchParams.get("q"), "no matches");
    } finally { app.close(); }
});

test("navigation cancels scheduled catalog filtering", async () => {
    const app = await fixture();
    try {
        app.input("moon");
        assert.equal(app.state.frames.size, 1);
        app.window.document.dispatchEvent(new app.window.Event("astro:before-swap"));
        assert.equal(app.state.frames.size, 0);
        await app.flushFrames();
        assert.deepEqual(app.cards().map((card) => card.hidden), [false, false, false]);
        assert.equal(app.state.history.length, 0);
    } finally { app.close(); }
});
