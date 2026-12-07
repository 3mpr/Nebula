import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";

// Exercise the actual page script without adding a DOM or test-runner dependency.
const page = readFileSync(new URL("./index.astro", import.meta.url), "utf8");
const script = stripTypeScriptTypes(
    page.match(/<script>([\s\S]*?)<\/script>/)[1].replace(/^\s*import[^\n]+;\s*$/gm, "")
);

class Element extends EventTarget {
    constructor(id = "") {
        super();
        this.id = id;
        this.attributes = new Map();
        this.attributeWrites = 0;
        this.children = [];
        this.value = "";
        this.text = "";
        this.classes = new Set();
        this.classList = {
            add: (...names) => names.forEach((name) => this.classes.add(name)),
            remove: (...names) => names.forEach((name) => this.classes.delete(name)),
            contains: (name) => this.classes.has(name),
            toggle: (name, force = !this.classes.has(name)) => {
                if (force) this.classes.add(name);
                else this.classes.delete(name);
                return force;
            }
        };
    }

    get textContent() {
        return this.text + this.children.map((child) => child.textContent).join("");
    }

    set textContent(text) {
        this.text = text;
        this.children = [];
    }

    // Deliberately fail if rendering ever falls back to HTML interpolation.
    set innerHTML(_) {
        throw new Error("Search content must not be assigned as HTML");
    }

    setAttribute(name, value) { this.attributeWrites += 1; this.attributes.set(name, value); }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    removeAttribute(name) { this.attributes.delete(name); }
    appendChild(child) { this.children.push(child); }
    replaceChildren(...children) { this.text = ""; this.children = children; }
    querySelectorAll(selector) {
        assert.equal(selector, '[role="option"]');
        return this.children.filter((child) => child.getAttribute("role") === "option");
    }
}

const settle = async () => {
    // Request, response JSON, timeout wrapper, and submit chains all use microtasks.
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
    });
    return { promise, resolve, reject };
};

const response = (phrases) => ({
    ok: true,
    json: async () => phrases.map((phrase) => ({ phrase }))
});

function createHome({ ready = async () => true, engine = null, navigate } = {}) {
    const ids = ["reset", "nebula-input", "omnibox", "version", "neb-iframe", "omnibox-status"];
    const elements = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
    const document = Object.assign(new EventTarget(), {
        activeElement: elements["nebula-input"],
        getElementById: (id) => elements[id] ?? null,
        createElement: () => new Element()
    });
    const input = elements["nebula-input"];
    const omnibox = elements.omnibox;
    const status = elements["omnibox-status"];
    const iframe = elements["neb-iframe"];
    input.setAttribute("aria-expanded", "false");
    input.classList.add("rounded-b-2xl");
    omnibox.classList.add("hidden");
    iframe.classList.add("hidden");
    status.classList.add("sr-only");

    const timers = new Map();
    const requests = [];
    const navigations = [];
    let now = 0;
    let nextTimer = 0;
    let frames = 0;
    const window = {
        setTimeout: (callback, delay) => {
            const id = ++nextTimer;
            timers.set(id, { callback, due: now + delay });
            return id;
        },
        clearTimeout: (id) => timers.delete(id),
        client: {
            fetch: (url) => {
                const pending = deferred();
                requests.push({ url, ...pending });
                return pending.promise;
            }
        },
        controller: {
            createFrame: (element) => {
                assert.equal(element, iframe);
                frames += 1;
                return { go: (url) => { navigations.push(url); return navigate?.(url); } };
            }
        },
        location: { href: "/en_US/" }
    };
    class EventHandler {
        constructor({ events }) { this.events = events; }
        bind() {
            for (const [name, handler] of Object.entries(this.events)) {
                document.addEventListener(name, handler);
            }
        }
    }

    // Match the existing shared search helper; that helper is intentionally not modified.
    const search = (query, template) => {
        try { return new URL(query).toString(); } catch {}
        try {
            const url = new URL(`http://${query}`);
            if (url.hostname.includes(".")) return url.toString();
        } catch {}
        return template.replace("%s", encodeURIComponent(query));
    };
    vm.runInNewContext(script, {
        window, document, EventHandler, AbortController, URL, search,
        Marketplace: { ready },
        defaultStore: { getVal: async () => engine, clear: async () => {} },
        SettingsVals: { proxy: { searchEngine: "searchEngine" } },
        SearchEngines: {
            ddg: "https://duckduckgo.com/?q=%s",
            bing: "https://bing.com/search?q=%s"
        }
    });
    document.dispatchEvent(new Event("astro:page-load"));

    return {
        input, omnibox, status, iframe, requests, navigations, document, elements,
        get frames() { return frames; },
        type(value) {
            input.value = value;
            input.dispatchEvent(new Event("input"));
        },
        key(key, properties = {}) {
            const event = new Event("keydown", { cancelable: true });
            Object.assign(event, { key, ...properties });
            input.dispatchEvent(event);
            return event;
        },
        blur() {
            document.activeElement = null;
            input.dispatchEvent(new Event("blur"));
        },
        async tick(milliseconds = 180) {
            now += milliseconds;
            for (const [id, timer] of [...timers]) {
                if (timer.due <= now && timers.has(id)) {
                    timers.delete(id);
                    timer.callback();
                }
            }
            await settle();
        },
        async suggest(phrases) {
            this.type("nebula");
            await this.tick();
            requests.at(-1).resolve(response(phrases));
            await settle();
        }
    };
}

test("markup exposes a labelled combobox, listbox, and live status", () => {
    assert.match(page, /role="combobox"/);
    assert.match(page, /aria-autocomplete="list"/);
    assert.match(page, /aria-controls="omnibox"/);
    assert.match(page, /role="listbox"/);
    assert.match(page, /role="status"/);
    assert.doesNotMatch(script, /\.innerHTML\s*=/);
});

test("the hidden proxy iframe defers its loading document until it is needed", () => {
    const iframe = page.match(/<iframe\b[^>]*id="neb-iframe"[^>]*>/)[0];
    assert.match(iframe, /loading="lazy"/);
    assert.match(iframe, /src="\/loading\/"/);
});

test("the shared layout defers its font runtime after configuring it", () => {
    const layout = readFileSync(new URL("../../layouts/Layout.astro", import.meta.url), "utf8");
    const scripts = [...layout.matchAll(/<script\b[^>]*\bsrc="\/ob-fonts\.js"[^>]*>/g)];
    assert.equal(scripts.length, 1);
    assert.match(scripts[0][0], /\bdefer\b/);
    assert.match(scripts[0][0], /\bis:inline\b/);
    assert.ok(layout.indexOf("window.FONT_OBFUSCATION_CONFIG") < scripts[0].index);
});

test("typing is debounced and uses an encoded, trimmed query", async () => {
    const home = createHome();
    home.type("ne");
    await home.tick();
    assert.equal(home.requests.length, 0);
    home.type("neb");
    await home.tick(100);
    home.type(" nebula & stars ");
    await home.tick(100);
    assert.equal(home.requests.length, 0);
    assert.equal(home.input.getAttribute("aria-expanded"), "false");
    await home.tick(80);
    assert.equal(home.requests.length, 1);
    assert.match(home.requests[0].url, /q=nebula%20%26%20stars&format=json$/);
});

test("older success and failure responses cannot replace current results", async () => {
    for (const rejectOld of [false, true]) {
        const home = createHome();
        home.type("older");
        await home.tick();
        home.type("newer");
        await home.tick();
        home.requests[1].resolve(response(["newer result"]));
        await settle();
        if (rejectOld) home.requests[0].reject(new Error("offline"));
        else home.requests[0].resolve(response(["older result"]));
        await settle();
        assert.equal(home.omnibox.textContent, "newer result");
        assert.equal(home.input.getAttribute("aria-expanded"), "true");
    }
});

test("Escape, blur, shortening, and navigation invalidate pending results", async () => {
    for (const dismiss of [
        (home) => home.key("Escape"),
        (home) => home.blur(),
        (home) => home.type("ne"),
        (home) => home.document.dispatchEvent(new Event("astro:before-swap"))
    ]) {
        const home = createHome();
        home.type("nebula");
        await home.tick();
        dismiss(home);
        home.requests[0].resolve(response(["late result"]));
        await settle();
        assert.equal(home.omnibox.textContent, "");
        assert.equal(home.input.getAttribute("aria-expanded"), "false");
        assert.equal(home.input.classList.contains("rounded-b-2xl"), true);
        assert.equal(home.input.getAttribute("aria-activedescendant"), null);
        assert.equal(home.status.textContent, "");
    }
});

test("Escape cancels a scheduled request without changing the typed query", async () => {
    const home = createHome();
    home.type("nebula");
    home.key("Escape");
    await home.tick();
    assert.equal(home.requests.length, 0);
    assert.equal(home.input.value, "nebula");
});

test("arrows wrap selection, expose ARIA state, and Enter uses that selection", async () => {
    const home = createHome();
    await home.suggest(["first result", "second result", "last result"]);
    const options = home.omnibox.children;
    assert.equal(home.key("ArrowUp").defaultPrevented, true);
    assert.equal(home.input.getAttribute("aria-activedescendant"), options[2].id);
    assert.equal(options[2].getAttribute("aria-selected"), "true");
    assert.equal(options[2].classList.contains("bg-lighter"), true);
    home.key("ArrowDown");
    assert.equal(home.input.getAttribute("aria-activedescendant"), options[0].id);
    assert.equal(options[2].getAttribute("aria-selected"), "false");
    home.key("ArrowDown");
    assert.equal(home.input.value, "nebula");
    home.key("Enter");
    await settle();
    assert.equal(home.navigations[0], "https://duckduckgo.com/?q=second%20result");
    assert.equal(home.input.value, "second result");
    assert.equal(home.input.getAttribute("aria-expanded"), "false");
});

test("pointer selection keeps input focus and clicks submit directly", async () => {
    const home = createHome();
    await home.suggest(["first result", "clicked result"]);
    const option = home.omnibox.children[1];
    const press = new Event("pointerdown", { cancelable: true });
    option.dispatchEvent(press);
    assert.equal(press.defaultPrevented, true);
    option.dispatchEvent(new Event("pointermove"));
    assert.equal(home.input.getAttribute("aria-activedescendant"), option.id);
    option.dispatchEvent(new Event("click"));
    await settle();
    assert.equal(home.navigations[0], "https://duckduckgo.com/?q=clicked%20result");
});

test("pointer movement within the active suggestion does not rewrite ARIA state", async () => {
    const home = createHome();
    await home.suggest(["one", "two", "three", "four", "five", "six"]);
    const option = home.omnibox.children[1];
    option.dispatchEvent(new Event("pointermove"));
    const elements = [home.input, ...home.omnibox.children];
    const before = elements.reduce((total, element) => total + element.attributeWrites, 0);

    for (let i = 0; i < 100; i += 1) option.dispatchEvent(new Event("pointermove"));

    const after = elements.reduce((total, element) => total + element.attributeWrites, 0);
    assert.equal(after - before, 0);
    assert.equal(home.input.getAttribute("aria-activedescendant"), option.id);
    home.key("ArrowDown");
    assert.equal(home.input.getAttribute("aria-activedescendant"), home.omnibox.children[2].id);
});

test("IME composition does not submit or request incomplete text", async () => {
    const home = createHome();
    home.input.dispatchEvent(new Event("compositionstart"));
    home.type("日本語検索");
    home.key("Enter", { isComposing: true });
    await home.tick();
    assert.equal(home.requests.length, 0);
    assert.equal(home.navigations.length, 0);
    home.input.dispatchEvent(new Event("compositionend"));
    await home.tick();
    assert.equal(home.requests.length, 1);
});

test("empty and unsafe submissions never reach the proxy controller", async () => {
    for (const query of ["   ", "javascript:alert(1)", "JaVa\nScript:alert(1)", "data:text/html,hello", "file:///etc/hosts", "ftp://example.com", "custom://example.com"]) {
        const home = createHome();
        home.type(query);
        home.key("Enter");
        await settle();
        await home.tick();
        assert.equal(home.frames, 0);
        assert.equal(home.requests.length, 0);
        assert.equal(home.input.getAttribute("aria-invalid"), "true");
        assert.equal(home.status.classList.contains("sr-only"), false);
        assert.equal(home.iframe.classList.contains("hidden"), true);
    }
});

test("raw Enter trims input, respects engine settings, and falls back for unknown keys", async () => {
    for (const engine of ["bing", "missing", "__proto__"]) {
        const home = createHome({ engine });
        home.type("  search terms  ");
        home.key("Enter");
        await settle();
        assert.equal(home.input.value, "search terms");
        assert.equal(home.navigations[0], engine === "bing"
            ? "https://bing.com/search?q=search%20terms"
            : "https://duckduckgo.com/?q=search%20terms");
    }
    const home = createHome();
    home.type("  https://example.com/path  ");
    home.key("Enter");
    await settle();
    assert.equal(home.navigations[0], "https://example.com/path");
});

test("submissions are deduplicated while readiness is pending", async () => {
    const pending = deferred();
    const home = createHome({ ready: () => pending.promise });
    home.type("search terms");
    home.key("Enter");
    home.key("Enter");
    assert.equal(home.input.getAttribute("aria-busy"), "true");
    pending.resolve(true);
    await settle();
    assert.equal(home.frames, 1);
    assert.equal(home.input.getAttribute("aria-busy"), null);
});

test("holding Enter cannot create repeated proxy frames", async () => {
    const home = createHome();
    home.type("search terms");
    home.key("Enter");
    await settle();
    home.key("Enter", { repeat: true });
    await settle();
    assert.equal(home.frames, 1);
});

test("colon search operators remain search text rather than custom-scheme navigation", async () => {
    const home = createHome();
    home.type("site:example.com");
    home.key("Enter");
    await settle();
    assert.equal(home.navigations[0], "https://duckduckgo.com/?q=site%3Aexample.com");
});

test("navigation failures restore the home UI and permit a retry", async () => {
    let fail = true;
    const home = createHome({ navigate: () => fail ? Promise.reject(new Error("failed")) : undefined });
    home.type("search terms");
    home.key("Enter");
    await settle();
    assert.equal(home.iframe.classList.contains("hidden"), true);
    assert.equal(home.elements.version.classList.contains("hidden"), false);
    assert.equal(home.status.classList.contains("sr-only"), false);
    assert.match(home.status.textContent, /Please try again/);
    fail = false;
    home.key("Enter");
    await settle();
    assert.equal(home.frames, 2);
    assert.equal(home.iframe.classList.contains("hidden"), false);
});

test("malformed, empty, failed, and timed-out suggestion responses close cleanly", async () => {
    for (const result of [
        { ok: false },
        { ok: true, json: async () => { throw new Error("invalid JSON"); } },
        { ok: true, json: async () => ({ unexpected: "shape" }) },
        response([]),
        null
    ]) {
        const home = createHome();
        home.type("nebula");
        await home.tick();
        if (result) home.requests[0].resolve(result);
        else await home.tick(6000);
        await settle();
        assert.equal(home.input.getAttribute("aria-expanded"), "false");
        assert.equal(home.omnibox.getAttribute("aria-busy"), "false");
        assert.equal(home.omnibox.children.length, 0);
        home.key("Enter");
        await settle();
        assert.equal(home.frames, 1);
    }
});

test("suggestions validate response entries, cap at six, and render literal text", async () => {
    const home = createHome();
    home.type("nebula");
    await home.tick();
    const literal = '<img src=x onerror="alert(1)">';
    home.requests[0].resolve({
        ok: true,
        json: async () => [null, {}, { phrase: 123 }, { phrase: " " },
            ...[literal, "two", "three", "four", "five", "six", "seven"].map((phrase) => ({ phrase }))]
    });
    await settle();
    assert.equal(home.omnibox.children.length, 6);
    assert.equal(home.omnibox.children[0].textContent, literal);
    assert.equal(home.omnibox.children[0].children.length, 1);
});

test("page reinitialization does not duplicate listeners and departed pages cannot navigate", async () => {
    const home = createHome();
    home.document.dispatchEvent(new Event("astro:page-load"));
    home.type("nebula");
    await home.tick();
    assert.equal(home.requests.length, 1);

    const pending = deferred();
    const leaving = createHome({ ready: () => pending.promise });
    leaving.type("search terms");
    leaving.key("Enter");
    leaving.document.dispatchEvent(new Event("astro:before-swap"));
    pending.resolve(true);
    await settle();
    assert.equal(leaving.frames, 0);
});

test("readiness timeouts show retry feedback without opening the iframe", async () => {
    const home = createHome({ ready: () => new Promise(() => {}) });
    home.type("search terms");
    home.key("Enter");
    await home.tick(15000);
    assert.equal(home.frames, 0);
    assert.equal(home.iframe.classList.contains("hidden"), true);
    assert.equal(home.input.getAttribute("aria-busy"), null);
    assert.match(home.status.textContent, /Please try again/);
});
