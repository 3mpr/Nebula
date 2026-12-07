import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { JSDOM } from "jsdom";
import ts from "typescript";

const source = await readFile(new URL("./catalogFetch.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;
const settle = async () => { for (let index = 0; index < 30; index++) await Promise.resolve(); };

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

function fixture(options = {}) {
    const dom = new JSDOM(`<main>${options.markup ?? '<img data-catalog-src="/image.png">'}</main>`, {
        url: "https://nebula.example/en_US/catalog/", runScripts: "outside-only",
    });
    const { window } = dom;
    const state = { requests: [], direct: [], created: [], revoked: [], observers: [], warnings: [], ready: 0 };
    window.console.warn = (...args) => state.warnings.push(args);
    window.URL.createObjectURL = (blob) => {
        const url = `blob:https://nebula.example/${state.created.length + 1}`;
        state.created.push({ url, blob });
        return url;
    };
    window.URL.revokeObjectURL = (url) => state.revoked.push(url);
    if (options.proxy !== false) {
        window.client = { async fetch(url) {
            state.requests.push(url);
            return options.proxy ? options.proxy(url) : new Response("image bytes");
        } };
    }
    window.fetch = async (url) => {
        state.direct.push(url);
        return new Response("direct response");
    };
    if (options.intersection !== false) {
        window.IntersectionObserver = class {
            constructor(callback, init) {
                this.callback = callback;
                this.init = init;
                this.targets = new Set();
                state.observers.push(this);
            }
            observe(element) { this.targets.add(element); }
            unobserve(element) { this.targets.delete(element); }
            disconnect() { this.targets.clear(); }
        };
    }
    const dependencies = {
        "astro:env/client": { CATALOG_ORIGIN: options.origin ?? "https://catalog.example/", STATIC_MARKETPLACE: options.static ?? false },
        "./marketplace": { Marketplace: { ready() { state.ready++; return options.ready ?? Promise.resolve(); } } },
    };
    const context = dom.getInternalVMContext();
    context.exports = {};
    context.require = (name) => {
        assert.ok(name in dependencies, `Unexpected dependency ${name}`);
        return dependencies[name];
    };
    vm.runInContext(compiled, context);
    return {
        window, state, api: context.exports,
        root: window.document.querySelector("main"),
        image: window.document.querySelector("img"),
        async intersect(element, isIntersecting = true) {
            for (const observer of state.observers) {
                if (observer.targets.has(element)) observer.callback([{ target: element, isIntersecting }]);
            }
            await settle();
        },
        async apply() { await context.exports.applyCatalogMedia(window.document); await settle(); },
        close() {
            window.dispatchEvent(new window.PageTransitionEvent("pagehide"));
            window.close();
        },
    };
}

test("catalog transport preserves same-origin, proxy, fallback, and static readiness routes", async () => {
    for (const options of [{ origin: "" }, {}, { proxy: false }, { static: true }]) {
        const app = fixture(options);
        try {
            await app.api.catalogFetch("/api/catalog-assets?page=2");
            const expected = options.origin === "" || options.static
                ? "/api/catalog-assets?page=2" : "https://catalog.example/api/catalog-assets?page=2";
            assert.deepEqual(app.state.requests, !options.static && options.origin !== "" && options.proxy !== false ? [expected] : []);
            assert.deepEqual(app.state.direct, app.state.requests.length ? [] : [expected]);
            assert.equal(app.state.ready, options.static ? 1 : 0);
            assert.equal(app.api.catalogUrl("/image.png"), options.origin === "" ? "/image.png" : "https://catalog.example/image.png");
        } finally { app.close(); }
    }
});

test("offscreen and filtered media do not start proxy requests until intersection", async () => {
    const app = fixture({ markup: '<img data-catalog-src="/visible.png"><a hidden><img data-catalog-src="/hidden.png"></a><img data-catalog-src="/offscreen.png">' });
    try {
        await app.apply();
        await app.apply();
        const images = app.root.querySelectorAll("img");
        assert.equal(app.state.observers.length, 1);
        assert.equal(app.state.observers[0].init.rootMargin, "200px");
        assert.equal(app.state.observers[0].targets.size, 3);
        assert.deepEqual(app.state.requests, []);
        assert.ok(Array.from(images).every((image) => !image.hasAttribute("src")));
        await app.intersect(images[2], false);
        await app.intersect(images[1]);
        assert.deepEqual(app.state.requests, [], "Queued intersections must not load newly hidden cards");
        await app.intersect(images[0]);
        assert.deepEqual(app.state.requests, ["https://catalog.example/visible.png"]);
        assert.equal(images[0].src, app.state.created[0].url);
        assert.equal(images[1].hasAttribute("src"), false);
        assert.equal(images[2].hasAttribute("src"), false);
        images[1].parentElement.hidden = false;
        await app.intersect(images[1]);
        await app.apply();
        assert.equal(app.state.requests.length, 2);
        assert.equal(app.state.created.length, 2);
        assert.equal(app.state.direct.length, 0);
    } finally { app.close(); }
});

test("backgrounds and videos share lazy resolution and release URLs when their subtree is removed", async () => {
    const app = fixture({ markup: '<section><video data-catalog-src="/video.webm"></video><div data-catalog-bg="/background.png"></div></section>' });
    try {
        await app.apply();
        const video = app.root.querySelector("video");
        const background = app.root.querySelector("[data-catalog-bg]");
        await app.intersect(video);
        await app.intersect(background);
        assert.equal(video.src, app.state.created[0].url);
        assert.ok(background.style.backgroundImage.includes(app.state.created[1].url));
        app.root.replaceChildren();
        await settle();
        assert.deepEqual(app.state.revoked, app.state.created.map(({ url }) => url));
        assert.equal(app.state.observers[0].targets.size, 0);
        app.window.document.dispatchEvent(new app.window.Event("astro:before-swap"));
        assert.equal(app.state.revoked.length, 2, "Already released URLs must not be revoked twice");
    } finally { app.close(); }
});

test("same-origin and static media also wait for visibility without creating object URLs", async () => {
    for (const options of [{ origin: "" }, { static: true }]) {
        const ready = deferred();
        const app = fixture({ ...options, ready: ready.promise });
        try {
            await app.apply();
            assert.equal(app.state.ready, 0);
            await app.intersect(app.image);
            assert.equal(app.image.hasAttribute("src"), !options.static);
            ready.resolve();
            await settle();
            assert.equal(app.image.getAttribute("src"), "/image.png");
            assert.equal(app.state.ready, options.static ? 1 : 0);
            assert.deepEqual(app.state.requests, []);
            assert.deepEqual(app.state.created, []);
        } finally { app.close(); }
    }
});

test("browsers without IntersectionObserver load media and reuse pending and completed work", async () => {
    const pending = deferred();
    const app = fixture({ intersection: false, proxy: () => pending.promise });
    try {
        const first = app.api.applyCatalogMedia();
        const repeated = app.api.applyCatalogMedia();
        assert.equal(app.state.requests.length, 1);
        pending.resolve(new Response("image bytes"));
        await Promise.all([first, repeated]);
        await app.apply();
        assert.equal(app.state.requests.length, 1);
        assert.equal(app.state.created.length, 1);
        assert.equal(app.image.src, app.state.created[0].url);
    } finally { app.close(); }
});

test("removed cards release pending blob results instead of updating detached elements", async () => {
    const pending = deferred();
    const app = fixture({ proxy: () => pending.promise });
    try {
        await app.apply();
        await app.intersect(app.image);
        app.image.remove();
        await settle();
        pending.resolve(new Response("late bytes"));
        await settle();
        assert.equal(app.state.created.length, 1);
        assert.deepEqual(app.state.revoked, [app.state.created[0].url]);
        assert.equal(app.image.hasAttribute("src"), false);
    } finally { app.close(); }
});

test("moving an existing card within the document preserves its loaded URL", async () => {
    const app = fixture();
    try {
        await app.apply();
        await app.intersect(app.image);
        const url = app.image.src;
        const destination = app.window.document.createElement("section");
        app.root.append(destination);
        destination.append(app.image);
        await settle();
        await app.apply();
        assert.equal(app.image.src, url);
        assert.deepEqual(app.state.revoked, []);
        assert.equal(app.state.requests.length, 1);
    } finally { app.close(); }
});

test("replaced sources cannot be overwritten by stale requests and release superseded URLs", async () => {
    const pending = deferred();
    const app = fixture({ proxy: (url) => url.endsWith("/image.png") ? pending.promise : new Response("new bytes") });
    try {
        await app.apply();
        await app.intersect(app.image);
        app.image.setAttribute("data-catalog-src", "/new.png");
        await app.apply();
        await app.intersect(app.image);
        const currentUrl = app.image.src;
        pending.resolve(new Response("stale bytes"));
        await settle();
        assert.equal(app.image.src, currentUrl);
        assert.deepEqual(app.state.revoked, [app.state.created[1].url]);
        app.image.setAttribute("data-catalog-src", "/newer.png");
        await app.apply();
        assert.ok(app.state.revoked.includes(currentUrl));
        await app.intersect(app.image);
        assert.equal(app.image.src, app.state.created[2].url);
    } finally { app.close(); }
});

test("navigation releases both managed and standalone URLs and prevents late blob allocation", async () => {
    const pending = deferred();
    const app = fixture({ markup: '<img data-catalog-src="/image.png"><img data-catalog-src="/slow.png">', proxy: (url) => url.endsWith("/slow.png") ? pending.promise : new Response("bytes") });
    try {
        await app.apply();
        for (const image of app.root.querySelectorAll("img")) await app.intersect(image);
        await app.api.catalogImage("/standalone.png");
        assert.equal(app.state.created.length, 2);
        app.window.document.dispatchEvent(new app.window.Event("astro:before-swap"));
        assert.deepEqual(app.state.revoked, app.state.created.map(({ url }) => url));
        pending.resolve(new Response("late bytes"));
        await settle();
        assert.equal(app.state.created.length, 2);
        assert.equal(app.root.lastElementChild.hasAttribute("src"), false);
        app.root.innerHTML = '<img data-catalog-src="/next-page.png">';
        await app.apply();
        await app.intersect(app.root.firstElementChild);
        assert.equal(app.state.created.length, 3);
    } finally { app.close(); }
});

test("back/forward cache restoration resolves media again after pagehide cleanup", async () => {
    const app = fixture();
    try {
        await app.apply();
        await app.intersect(app.image);
        const previousUrl = app.image.src;
        app.window.dispatchEvent(new app.window.PageTransitionEvent("pagehide", { persisted: true }));
        assert.deepEqual(app.state.revoked, [previousUrl]);
        app.window.dispatchEvent(new app.window.PageTransitionEvent("pageshow", { persisted: true }));
        await settle();
        await app.intersect(app.image);
        assert.equal(app.state.requests.length, 2);
        assert.notEqual(app.image.src, previousUrl);
    } finally { app.close(); }
});

test("missing proxies and failed media responses preserve direct fallback without blob leaks", async () => {
    for (const options of [{ proxy: false }, { proxy: async () => new Response("not an image", { status: 404 }) }, { proxy: async () => { throw new Error("offline"); } }]) {
        const app = fixture({ ...options, intersection: false });
        try {
            await app.apply();
            assert.equal(app.image.src, "https://catalog.example/image.png");
            assert.deepEqual(app.state.created, []);
            assert.deepEqual(app.state.revoked, []);
        } finally { app.close(); }
    }
});
