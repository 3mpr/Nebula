import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";
import { JSDOM } from "jsdom";
import ts from "typescript";

const settle = async () => {
    for (let index = 0; index < 150; index++) await Promise.resolve();
};

test("AI chat UI discovers models and sends a conversation through the real Wisp-only helper", async () => {
    const source = await readFile(new URL("../components/AIChat.astro", import.meta.url), "utf8");
    const markup = source.split("<script>")[0].replace(/^---[\s\S]*?---/, "");
    const dom = new JSDOM(markup, {
        url: "https://nebula.example/en_US/ai/",
        runScripts: "outside-only"
    });
    const { window } = dom;
    const requests = [];
    let directFetches = 0;
    window.fetch = () => { directFetches++; throw new Error("Native fetch must not carry AI credentials"); };
    window.controller = {};
    window.client = {
        async fetch(url, init) {
            requests.push({ url: String(url), init });
            return Response.json(String(url).endsWith("/models")
                ? { data: [{ id: "test-chat-model" }] }
                : { choices: [{ message: { content: "A reply received through Wisp." } }] });
        }
    };
    const context = dom.getInternalVMContext();
    context.TextDecoder = TextDecoder;
    context.TextEncoder = TextEncoder;
    context.Response = Response;
    context.Uint8Array = Uint8Array;
    const dependencies = {};
    context.require = (name) => {
        assert.ok(name in dependencies, `Unexpected dependency ${name}`);
        return dependencies[name];
    };
    async function load(name) {
        const text = await readFile(new URL(`${name}.ts`, import.meta.url), "utf8");
        const exports = {};
        const compiled = ts.transpileModule(text, {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
        }).outputText;
        const initialize = vm.runInContext(`(function(exports, require) {\n${compiled}\n})`, context);
        initialize(exports, context.require);
        dependencies[name] = exports;
        return exports;
    }
    try {
        await load("./proxyContext-ready");
        await load("./agentTools");
        await load("./aiChat");
        const workspace = await load("./aiChatWorkspace");
        workspace.defineAIChat();
        await settle();
        const root = window.document.querySelector("nebula-ai-chat");
        const field = (selector) => root.querySelector(selector);
        assert.equal(requests.length, 0);
        field("[data-base-url]").value = "https://gpt.crax.lol/v1";
        field("[data-api-key]").value = "test-key-not-real";
        field('[data-action="load-models"]').click();
        await settle();
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, "https://gpt.crax.lol/v1/models");
        assert.equal(field("[data-model]").value, "test-chat-model");

        for (const message of ["First message", "A follow-up"]) {
            field("[data-message]").value = message;
            field("[data-composer]").dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
            await settle();
        }
        assert.equal(requests.length, 3);
        for (const request of requests) {
            assert.equal(new URL(request.url).search, "");
            assert.equal(request.init.redirect, "error");
            assert.equal(new Headers(request.init.headers).get("Authorization"), "Bearer test-key-not-real");
            assert.ok(Array.isArray(request.init.headers));
        }
        assert.equal(requests[1].url, "https://gpt.crax.lol/v1/chat/completions");
        const payload = JSON.parse(requests[2].init.body);
        assert.equal(payload.model, "test-chat-model");
        assert.equal(payload.stream, false);
        assert.deepEqual(payload.messages, [
            { role: "user", content: "First message" },
            { role: "assistant", content: "A reply received through Wisp." },
            { role: "user", content: "A follow-up" }
        ]);
        assert.match(field("[data-thread]").textContent, /A reply received through Wisp/);
        assert.equal(directFetches, 0);
        assert.equal(window.localStorage.length, 0);
        assert.equal(window.sessionStorage.length, 0);
        assert.doesNotMatch(window.location.href, /test-key-not-real/);
    } finally {
        window.document.querySelector("nebula-ai-chat")?.remove();
        dom.window.close();
    }
});
