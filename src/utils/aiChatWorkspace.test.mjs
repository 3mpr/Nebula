import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { JSDOM } from "jsdom";

const source = await readFile(new URL("./aiChatWorkspace.ts", import.meta.url), "utf8");
const component = await readFile(new URL("../components/AIChat.astro", import.meta.url), "utf8");
const markup = component.slice(component.indexOf("<nebula-ai-chat"), component.indexOf("</nebula-ai-chat>") + "</nebula-ai-chat>".length)
    .replace("value={AI_PARTNER.apiBase}", 'value="https://api.example/v1"');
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

class AIChatError extends Error {}

async function fixture(options = {}) {
    const dom = new JSDOM(markup, { url: "https://nebula.example/en_US/ai/", runScripts: "outside-only" });
    const { window } = dom;
    const state = { models: [], chats: [], storage: [], directRequests: [], logs: [] };
    for (const name of ["localStorage", "sessionStorage", "indexedDB"]) {
        Object.defineProperty(window, name, { configurable: true, get() {
            state.storage.push(name);
            throw new Error("Chat must not access storage");
        } });
    }
    window.fetch = (...args) => { state.directRequests.push(args); throw new Error("Direct fetch is forbidden"); };
    for (const name of ["log", "warn", "error", "info", "debug"]) {
        window.console[name] = (...args) => { state.logs.push({ name, args }); };
    }
    const dependencies = {
        "./aiChat": {
            AIChatError,
            fetchAIModels(connection, signal) {
                state.models.push({ connection: { ...connection }, signal });
                return options.models ? options.models(connection, signal) : Promise.resolve(["example-model", "other-model"]);
            },
            requestAIChat(connection, messages, signal) {
                state.chats.push({ connection: { ...connection }, messages: Array.from(messages, (message) => ({ ...message })), signal });
                return options.chat ? options.chat(connection, messages, signal) : Promise.resolve("Example response");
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
    context.exports.defineAIChat();
    await settle();
    const root = window.document.querySelector("nebula-ai-chat");
    const query = (selector) => root.querySelector(selector);
    return {
        state, window, root, query,
        define: () => context.exports.defineAIChat(),
        async input(selector, value, event = "input") {
            const input = query(selector);
            input.value = value;
            input.dispatchEvent(new window.Event(event, { bubbles: true }));
            await settle();
        },
        async configure(values = {}) {
            for (const [selector, value] of [
                ["[data-base-url]", values.baseUrl ?? "https://api.example/v1"],
                ["[data-api-key]", values.apiKey ?? "secret-test-key"],
                ["[data-model]", values.model ?? "manual-model"],
            ]) {
                const input = query(selector);
                input.value = value;
                input.dispatchEvent(new window.Event("input", { bubbles: true }));
            }
            await settle();
        },
        async click(action) { query(`[data-action="${action}"]`).click(); await settle(); },
        async send(value) {
            if (value !== undefined) {
                query("[data-message]").value = value;
                query("[data-message]").dispatchEvent(new window.Event("input", { bubbles: true }));
            }
            query("[data-composer]").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
            await settle();
        },
        async reconnect() {
            root.remove();
            window.document.body.append(root);
            await settle();
        },
        close() { root.remove(); window.close(); },
    };
}

function assertBusy(app, expected) {
    assert.equal(app.query("[data-thread]").getAttribute("aria-busy"), String(expected));
    assert.equal(app.query('[data-action="stop"]').hidden, !expected);
    for (const selector of ["[data-base-url]", "[data-api-key]", "[data-model]", '[data-action="load-models"]', "[data-send]"]) {
        assert.equal(app.query(selector).disabled, expected, selector);
    }
    assert.equal(app.query('[data-action="new-chat"]').disabled, false);
}

function contents(app) {
    return Array.from(app.root.querySelectorAll(".ai-message-content"), (element) => element.textContent);
}

test("registration is idempotent and connection/editing never starts a request", async () => {
    const app = await fixture();
    try {
        app.define();
        app.define();
        app.root.connectedCallback();
        assert.equal(app.query("[data-empty]").hidden, false);
        assertBusy(app, false);
        await app.configure();
        await app.input("[data-model]", "another-manual-model", "change");
        await app.input("[data-message]", "Only a draft");
        assert.deepEqual(app.state.models, []);
        assert.deepEqual(app.state.chats, []);
        assert.deepEqual(app.state.directRequests, []);
        assert.deepEqual(app.state.storage, []);
        assert.deepEqual(app.state.logs, []);
    } finally { app.close(); }
});

test("send uses native validity for the endpoint, trimmed key, model, and draft", async () => {
    const app = await fixture();
    try {
        const reported = [];
        for (const selector of ["[data-base-url]", "[data-api-key]", "[data-model]", "[data-message]"]) {
            const input = app.query(selector);
            const original = input.reportValidity.bind(input);
            input.reportValidity = () => { reported.push(selector); return original(); };
        }
        await app.configure({ baseUrl: "", apiKey: "", model: "" });
        await app.send("A message");
        assert.deepEqual(reported.splice(0), ["[data-base-url]"]);
        await app.input("[data-base-url]", "not-a-url");
        await app.send();
        assert.deepEqual(reported.splice(0), ["[data-base-url]"]);
        await app.input("[data-base-url]", "https://api.example/v1");
        await app.input("[data-api-key]", "   ");
        await app.send();
        assert.deepEqual(reported.splice(0), ["[data-base-url]", "[data-api-key]"]);
        assert.equal(app.query("[data-api-key]").validity.customError, true);
        await app.input("[data-api-key]", "valid-key");
        await app.input("[data-model]", " \n ");
        await app.send();
        assert.deepEqual(reported.splice(0), ["[data-base-url]", "[data-api-key]", "[data-model]"]);
        await app.input("[data-model]", "manual-model");
        await app.send(" \n\t ");
        assert.deepEqual(reported.splice(0), ["[data-base-url]", "[data-api-key]", "[data-model]", "[data-message]"]);
        assert.equal(app.query("[data-message]").validity.customError, true);
        assert.equal(app.query("[data-status]").dataset.error, "true");
        assert.deepEqual(app.state.chats, []);
        assert.deepEqual(app.state.models, []);
        assertBusy(app, false);
        await app.send("Now valid");
        assert.equal(app.state.chats.length, 1);
        assert.equal(app.query("[data-status]").dataset.error, "false");
    } finally { app.close(); }
});

test("model loading validates only endpoint/key and inserts model IDs as literal text", async () => {
    const model = '<img src=x onerror="alert(1)">';
    const app = await fixture({ models: async () => [model, "another-model"] });
    try {
        await app.click("load-models");
        assert.equal(app.state.models.length, 0);
        await app.configure({ baseUrl: " https://api.example/v1 ", apiKey: "  valid-key  ", model: "" });
        await app.click("load-models");
        assert.equal(app.state.models.length, 1);
        assert.deepEqual(app.state.models[0].connection, { baseUrl: "https://api.example/v1", apiKey: "valid-key" });
        assert.ok(app.state.models[0].signal instanceof app.window.AbortSignal);
        const options = app.query("[data-models]").children;
        assert.equal(options.length, 2);
        assert.equal(options[0].value, model);
        assert.equal(options[0].textContent, model);
        assert.equal(app.query("[data-models] img"), null);
        assert.equal(app.query("[data-model]").value, model);
        assert.equal(app.query("[data-status]").dataset.error, "false");
        assert.match(app.query("[data-status]").textContent, /Loaded 2 models/);
        assertBusy(app, false);
        await app.input("[data-model]", "my-manual-model");
        await app.click("load-models");
        assert.equal(app.query("[data-model]").value, "my-manual-model");
    } finally { app.close(); }
});

test("an empty model list leaves manual model entry available", async () => {
    const app = await fixture({ models: async () => [] });
    try {
        await app.configure({ model: "" });
        await app.click("load-models");
        assert.equal(app.query("[data-models]").children.length, 0);
        assert.equal(app.query("[data-model]").value, "");
        assert.match(app.query("[data-status]").textContent, /Enter a model ID manually/);
        assert.equal(app.query("[data-status]").dataset.error, "false");
        await app.input("[data-model]", "a-manual-model");
        await app.send("No model listing is required");
        assert.equal(app.state.chats.length, 1);
    } finally { app.close(); }
});

test("large model lists replace the live datalist in one DOM mutation", async () => {
    const models = Array.from({ length: 2000 }, (_, index) => `model-${index}`);
    const app = await fixture({ models: async () => models });
    try {
        await app.configure({ model: "" });
        const list = app.query("[data-models]");
        const mutations = [];
        const observer = new app.window.MutationObserver((records) => mutations.push(...records));
        observer.observe(list, { childList: true });
        await app.click("load-models");
        observer.disconnect();
        assert.equal(list.children.length, models.length);
        assert.equal(mutations.length, 1);
        assert.equal(mutations[0].addedNodes.length, models.length);
        assert.equal(list.lastElementChild.value, "model-1999");
        assert.equal(app.query("[data-model]").value, "model-0");
    } finally { app.close(); }
});

test("model loading locks competing actions and Stop aborts without accepting a late result", async () => {
    const old = deferred();
    const next = deferred();
    let calls = 0;
    const app = await fixture({ models: () => (++calls === 1 ? old.promise : next.promise) });
    try {
        await app.configure({ model: "" });
        await app.click("load-models");
        assertBusy(app, true);
        await app.click("load-models");
        await app.send("Blocked while loading");
        assert.equal(app.state.models.length, 1);
        assert.equal(app.state.chats.length, 0);
        await app.click("stop");
        assert.equal(app.state.models[0].signal.aborted, true);
        assertBusy(app, false);
        await app.click("load-models");
        old.resolve(["stale-model"]);
        await settle();
        assert.equal(app.query("[data-models]").children.length, 0);
        assertBusy(app, true);
        next.resolve(["current-model"]);
        await settle();
        assert.equal(app.query("[data-model]").value, "current-model");
        assertBusy(app, false);
    } finally { app.close(); }
});

test("model loading errors cannot reveal credentials or arbitrary exception text", async () => {
    const key = "private-key-DO-NOT-RENDER";
    const app = await fixture({ models: async () => { throw new Error(`<img src=x> Authorization: Bearer ${key}`); } });
    try {
        await app.configure({ apiKey: key, model: "" });
        await app.click("load-models");
        assert.equal(app.query("[data-status]").dataset.error, "true");
        assert.match(app.query("[data-status]").textContent, /Could not load models/);
        assert.equal(app.query("[data-status]").textContent.includes(key), false);
        assert.equal(app.query("[data-status] img"), null);
        assertBusy(app, false);
        await app.input("[data-model]", "manually-chosen");
        await app.send("Manual entry works after a model-list failure");
        assert.equal(app.state.chats.length, 1);
        assert.equal(app.query("[data-status]").dataset.error, "false");
    } finally { app.close(); }
});

test("safe transport errors expose actionable authentication and rate-limit feedback", async () => {
    const app = await fixture({
        models: async () => { throw new AIChatError("AI provider rejected the request (HTTP 401). Check your API key."); },
        chat: async () => { throw new AIChatError("AI provider rate or usage limit reached (HTTP 429). Check your quota and try again later."); }
    });
    try {
        await app.configure();
        await app.click("load-models");
        assert.match(app.query("[data-status]").textContent, /HTTP 401/);
        await app.send("A retryable draft");
        assert.match(app.query("[data-status]").textContent, /HTTP 429/);
        assert.match(app.query("[data-status]").textContent, /draft has been kept/);
        assert.equal(app.query("[data-message]").value, "A retryable draft");
        assertBusy(app, false);
    } finally { app.close(); }
});

test("manual-model sends include only successful history and render both roles literally", async () => {
    const prompt = '<img src=x onerror="alert(1)">\n**not Markdown**';
    const response = '<script>alert("unsafe")</script>\n[link](javascript:alert(1))';
    const app = await fixture({ chat: async () => response });
    try {
        await app.configure({ apiKey: "  trim-this-key  ", model: " manual-model " });
        Object.defineProperty(app.query("[data-thread]"), "scrollHeight", { configurable: true, value: 240 });
        await app.send(`  ${prompt}  `);
        assert.equal(app.state.models.length, 0);
        assert.deepEqual(app.state.chats[0].connection, { baseUrl: "https://api.example/v1", apiKey: "trim-this-key", model: "manual-model" });
        assert.deepEqual(app.state.chats[0].messages, [{ role: "user", content: prompt }]);
        assert.deepEqual(contents(app), [prompt, response]);
        assert.equal(app.query("[data-thread] img, [data-thread] script, [data-thread] a, [data-thread] strong"), null);
        assert.equal(app.query("[data-message]").value, "");
        assert.equal(app.query("[data-empty]").hidden, true);
        assert.equal(app.query("[data-thread]").scrollTop, 240);
        assert.equal(app.window.document.activeElement, app.query("[data-message]"));
        await app.send("Follow-up");
        assert.deepEqual(app.state.chats[1].messages, [
            { role: "user", content: prompt },
            { role: "assistant", content: response },
            { role: "user", content: "Follow-up" },
        ]);
        assert.equal(app.root.querySelectorAll(".ai-message").length, 4);
        assertBusy(app, false);
    } finally { app.close(); }
});

test("a shared tab image attaches to the next message with a preview", async () => {
    const app = await fixture();
    try {
        await app.configure();
        app.root.dispatchEvent(new app.window.CustomEvent("sf:ai-attach-image", { detail: { dataUrl: "data:image/jpeg;base64,AAAA" } }));
        await settle();
        assert.equal(app.query("[data-attachments]").hidden, false);
        assert.ok(app.query("[data-attachment-thumbs] img"));
        await app.send("What is in this tab?");
        const sent = app.state.chats[0].messages.at(-1);
        assert.deepEqual(JSON.parse(JSON.stringify(sent.content)), [
            { type: "text", text: "What is in this tab?" },
            { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
        ]);
        assert.equal(app.query("[data-attachments]").hidden, true);
        assert.deepEqual(contents(app), ["What is in this tab?", "Example response"]);
    } finally { app.close(); }
});

test("duplicate sends are blocked and stopped drafts retry without a duplicate turn", async () => {
    const old = deferred();
    const next = deferred();
    let calls = 0;
    const app = await fixture({ chat: () => (++calls === 1 ? old.promise : next.promise) });
    try {
        await app.configure();
        await app.send("Retry this draft");
        assertBusy(app, true);
        await app.send();
        app.query("[data-send]").click();
        await app.click("load-models");
        assert.equal(app.state.chats.length, 1);
        assert.equal(app.state.models.length, 0);
        await app.click("stop");
        assert.equal(app.state.chats[0].signal.aborted, true);
        assert.equal(app.query("[data-message]").value, "Retry this draft");
        assert.deepEqual(contents(app), []);
        assert.match(app.query("[data-status]").textContent, /draft is ready to retry/);
        assertBusy(app, false);
        await app.send();
        assert.deepEqual(app.state.chats[1].messages, [{ role: "user", content: "Retry this draft" }]);
        old.resolve("Cancelled response");
        await settle();
        assert.deepEqual(contents(app), []);
        assertBusy(app, true);
        next.resolve("Retried response");
        await settle();
        assert.deepEqual(contents(app), ["Retry this draft", "Retried response"]);
        assert.equal(app.query("[data-message]").value, "");
        assertBusy(app, false);
    } finally { app.close(); }
});

test("successful replies only append new message nodes and preserve earlier text ranges", async () => {
    const app = await fixture();
    try {
        await app.configure();
        await app.send("The first question");
        const thread = app.query("[data-thread]");
        const firstPair = Array.from(thread.children);
        const selectedText = firstPair[0].querySelector("p").firstChild;
        const range = app.window.document.createRange();
        range.setStart(selectedText, 4);
        range.setEnd(selectedText, 9);
        const mutations = [];
        const observer = new app.window.MutationObserver((records) => mutations.push(...records));
        observer.observe(thread, { childList: true });
        for (let index = 0; index < 20; index++) await app.send(`Follow-up ${index}`);
        observer.disconnect();
        assert.equal(thread.children.length, 42);
        assert.equal(thread.children[0], firstPair[0]);
        assert.equal(thread.children[1], firstPair[1]);
        assert.equal(range.startContainer, selectedText);
        assert.equal(range.toString(), "first");
        assert.equal(mutations.length, 20);
        assert.ok(mutations.every((record) => record.addedNodes.length === 2 && record.removedNodes.length === 0));
        await app.click("new-chat");
        assert.equal(thread.children.length, 0);
        assert.equal(app.query("[data-empty]").hidden, false);
        await app.send("Fresh chat");
        assert.equal(thread.children.length, 2);
        assert.notEqual(thread.firstElementChild, firstPair[0]);
    } finally { app.close(); }
});

test("a failed send retains its draft and prior pairs, then retries without duplicate history", async () => {
    let calls = 0;
    const key = "secret-retry-key";
    const app = await fixture({ chat: async () => {
        calls++;
        if (calls === 2) throw new Error(`Failed request https://api.example/?key=${encodeURIComponent(key)}; Authorization: ${key}`);
        return calls === 1 ? "First reply" : "Retried reply";
    } });
    try {
        await app.configure({ apiKey: key });
        await app.send("First question");
        await app.send("Second question");
        assert.equal(app.query("[data-message]").value, "Second question");
        assert.deepEqual(contents(app), ["First question", "First reply"]);
        assert.equal(app.query("[data-status]").dataset.error, "true");
        assert.equal(app.query("[data-status]").textContent.includes(key), false);
        assert.match(app.query("[data-status]").textContent, /draft has been kept/);
        assertBusy(app, false);
        await app.send();
        const expected = [
            { role: "user", content: "First question" },
            { role: "assistant", content: "First reply" },
            { role: "user", content: "Second question" },
        ];
        assert.deepEqual(app.state.chats[1].messages, expected);
        assert.deepEqual(app.state.chats[2].messages, expected);
        assert.deepEqual(contents(app), ["First question", "First reply", "Second question", "Retried reply"]);
        assert.equal(app.query("[data-status]").dataset.error, "false");
    } finally { app.close(); }
});

test("New chat aborts active sends and clears history without letting late results affect a new request", async () => {
    const old = deferred();
    const next = deferred();
    let calls = 0;
    const app = await fixture({ chat: () => {
        calls++;
        return calls === 1 ? Promise.resolve("Previous reply") : calls === 2 ? old.promise : next.promise;
    } });
    try {
        await app.configure();
        await app.send("Previous question");
        await app.send("Cancelled question");
        await app.click("new-chat");
        assert.equal(app.state.chats[1].signal.aborted, true);
        assert.deepEqual(contents(app), []);
        assert.equal(app.query("[data-message]").value, "");
        assert.equal(app.query("[data-empty]").hidden, false);
        assert.equal(app.query("[data-api-key]").value, "secret-test-key");
        assertBusy(app, false);
        await app.send("Fresh question");
        assert.deepEqual(app.state.chats[2].messages, [{ role: "user", content: "Fresh question" }]);
        old.resolve("Stale reply");
        await settle();
        assert.deepEqual(contents(app), []);
        assert.equal(app.query("[data-message]").value, "Fresh question");
        assertBusy(app, true);
        next.resolve("Fresh reply");
        await settle();
        assert.deepEqual(contents(app), ["Fresh question", "Fresh reply"]);
        assertBusy(app, false);
    } finally { app.close(); }
});

test("New chat also cancels pending model loading", async () => {
    const pending = deferred();
    const app = await fixture({ models: () => pending.promise });
    try {
        await app.configure({ model: "" });
        await app.click("load-models");
        await app.click("new-chat");
        const status = app.query("[data-status]").textContent;
        assert.equal(app.state.models[0].signal.aborted, true);
        pending.resolve(["stale-model"]);
        await settle();
        assert.equal(app.query("[data-models]").children.length, 0);
        assert.equal(app.query("[data-model]").value, "");
        assert.equal(app.query("[data-status]").textContent, status);
        assertBusy(app, false);
    } finally { app.close(); }
});

for (const [selector, value, event] of [
    ["[data-base-url]", "https://different-provider.example/v1", "input"],
    ["[data-api-key]", "different-account-key", "change"],
]) {
    test(`changing ${selector} aborts requests and isolates conversation/model data`, async () => {
        const old = deferred();
        const next = deferred();
        let calls = 0;
        const app = await fixture({ chat: () => {
            calls++;
            return calls === 1 ? Promise.resolve("Old connection reply") : calls === 2 ? old.promise : next.promise;
        } });
        try {
            await app.configure();
            await app.click("load-models");
            await app.send("Old connection question");
            await app.send("Still retryable");
            await app.input(selector, value, event);
            assert.equal(app.state.chats[1].signal.aborted, true);
            assert.deepEqual(contents(app), []);
            assert.equal(app.query("[data-models]").children.length, 0);
            assert.equal(app.query("[data-message]").value, "Still retryable");
            assertBusy(app, false);
            await app.send();
            assert.deepEqual(app.state.chats[2].messages, [{ role: "user", content: "Still retryable" }]);
            assert.equal(app.state.chats[2].connection[selector === "[data-base-url]" ? "baseUrl" : "apiKey"], value);
            old.reject(new Error("Old connection failed late"));
            await settle();
            assertBusy(app, true);
            assert.equal(app.query("[data-status]").dataset.error, "false");
            next.resolve("New connection reply");
            await settle();
            assert.deepEqual(contents(app), ["Still retryable", "New connection reply"]);
        } finally { app.close(); }
    });
}

test("credential changes invalidate pending model lists", async () => {
    const pending = deferred();
    const app = await fixture({ models: () => pending.promise });
    try {
        await app.configure({ model: "" });
        await app.click("load-models");
        await app.input("[data-api-key]", "new-key");
        assert.equal(app.state.models[0].signal.aborted, true);
        pending.resolve(["private-old-model"]);
        await settle();
        assert.equal(app.query("[data-models]").children.length, 0);
        assert.equal(app.query("[data-model]").value, "");
        assertBusy(app, false);
    } finally { app.close(); }
});

test("even silent credential changes prevent a completed response from being committed", async () => {
    const pending = deferred();
    const app = await fixture({ chat: () => pending.promise });
    try {
        await app.configure();
        await app.send("Do not commit under different credentials");
        app.query("[data-api-key]").value = "silently-replaced-key";
        pending.resolve("Stale response");
        await settle();
        assert.equal(app.state.chats[0].signal.aborted, true);
        assert.deepEqual(contents(app), []);
        assert.equal(app.query("[data-message]").value, "Do not commit under different credentials");
        assert.match(app.query("[data-status]").textContent, /Connection changed/);
        assertBusy(app, false);
    } finally { app.close(); }
});

test("changing models aborts an active send but keeps successful pairs on the same connection", async () => {
    const pending = deferred();
    let calls = 0;
    const app = await fixture({ chat: () => (++calls === 2 ? pending.promise : Promise.resolve("A reply")) });
    try {
        await app.configure();
        await app.send("Successful question");
        await app.send("Retry on another model");
        await app.input("[data-model]", "different-model");
        assert.equal(app.state.chats[1].signal.aborted, true);
        assert.deepEqual(contents(app), ["Successful question", "A reply"]);
        await app.send();
        assert.equal(app.state.chats[2].connection.model, "different-model");
        assert.deepEqual(app.state.chats[2].messages, [
            { role: "user", content: "Successful question" },
            { role: "assistant", content: "A reply" },
            { role: "user", content: "Retry on another model" },
        ]);
        pending.resolve("Old model response");
        await settle();
        assert.equal(app.query("[data-thread]").textContent.includes("Old model response"), false);
    } finally { app.close(); }
});

test("disconnect clears secrets/history, removes listeners, and cannot revive stale sends on reconnect", async () => {
    const old = deferred();
    const next = deferred();
    let calls = 0;
    const app = await fixture({ chat: () => {
        calls++;
        return calls === 1 ? Promise.resolve("Remembered only in memory") : calls === 2 ? old.promise : next.promise;
    } });
    try {
        await app.configure();
        await app.send("Old conversation");
        await app.send("Abandoned draft");
        app.root.remove();
        assert.equal(app.state.chats[1].signal.aborted, true);
        assert.equal(app.query("[data-api-key]").value, "");
        assert.equal(app.query("[data-api-key]").defaultValue, "");
        assert.equal(app.query("[data-message]").value, "");
        assert.deepEqual(contents(app), []);
        await app.send("Detached submit");
        await app.click("load-models");
        assert.equal(app.state.chats.length, 2);
        assert.equal(app.state.models.length, 0);
        app.window.document.body.append(app.root);
        await settle();
        assert.equal(app.state.chats.length, 2);
        await app.configure({ apiKey: "fresh-session-key" });
        await app.send("Fresh session");
        assert.equal(app.state.chats.length, 3);
        assert.deepEqual(app.state.chats[2].messages, [{ role: "user", content: "Fresh session" }]);
        old.resolve("Old session result");
        await settle();
        assert.deepEqual(contents(app), []);
        assertBusy(app, true);
        next.resolve("New session result");
        await settle();
        assert.deepEqual(contents(app), ["Fresh session", "New session result"]);
        await app.reconnect();
        await app.configure();
        await app.click("load-models");
        assert.equal(app.state.models.length, 1);
    } finally { app.close(); }
});

test("disconnect rejects stale model results even after the same element reconnects", async () => {
    const pending = deferred();
    const app = await fixture({ models: () => pending.promise });
    try {
        await app.configure({ model: "" });
        await app.click("load-models");
        await app.reconnect();
        assert.equal(app.state.models[0].signal.aborted, true);
        pending.resolve(["stale-model"]);
        await settle();
        assert.equal(app.query("[data-models]").children.length, 0);
        assert.equal(app.query("[data-model]").value, "");
        assert.equal(app.query("[data-api-key]").value, "");
        assert.equal(app.state.models.length, 1);
        assertBusy(app, false);
    } finally { app.close(); }
});

test("API keys and chat history never touch storage, URLs, logs, or serialized key attributes", async () => {
    const app = await fixture();
    const key = "unique-private-credential-12345";
    const message = "Private conversation text";
    try {
        const location = app.window.location.href;
        const historyLength = app.window.history.length;
        await app.configure({ apiKey: key });
        await app.click("load-models");
        await app.send(message);
        assert.deepEqual(app.state.storage, []);
        assert.deepEqual(app.state.logs, []);
        assert.deepEqual(app.state.directRequests, []);
        assert.equal(app.window.location.href, location);
        assert.equal(app.window.history.length, historyLength);
        assert.equal(app.root.outerHTML.includes(key), false);
        for (const element of app.root.querySelectorAll("[href], [src]")) {
            assert.equal(element.outerHTML.includes(key), false);
            assert.equal(element.outerHTML.includes(message), false);
        }
        app.root.remove();
        assert.equal(app.query("[data-api-key]").value, "");
        assert.equal(app.root.outerHTML.includes(message), false);
        assert.deepEqual(app.state.storage, []);
        assert.deepEqual(app.state.logs, []);
    } finally { app.close(); }
});

test("full-document navigation clears credentials and rejects replies after back/forward cache restoration", async () => {
    const pending = deferred();
    let calls = 0;
    const app = await fixture({ chat: () => (++calls === 2 ? pending.promise : Promise.resolve("A reply")) });
    try {
        await app.configure();
        await app.send("Previous conversation");
        await app.send("A pending draft");
        app.window.dispatchEvent(new app.window.PageTransitionEvent("pagehide", { persisted: true }));
        assert.equal(app.state.chats[1].signal.aborted, true);
        assert.equal(app.query("[data-api-key]").value, "");
        assert.equal(app.query("[data-message]").value, "");
        assert.deepEqual(contents(app), []);
        assertBusy(app, false);
        pending.resolve("A stale reply");
        await settle();
        assert.deepEqual(contents(app), []);
        await app.configure({ apiKey: "new-page-key" });
        await app.send("Fresh question after returning");
        assert.deepEqual(app.state.chats[2].messages, [{ role: "user", content: "Fresh question after returning" }]);
        assert.deepEqual(contents(app), ["Fresh question after returning", "A reply"]);
    } finally { app.close(); }
});
