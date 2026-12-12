import assert from "node:assert/strict";
import test from "node:test";
import {
    DEFAULT_LLM_ROUTE_TIMEOUT_MS,
    LLM_STREAMING_ROUTE_TIMEOUT_MS,
    cancelResponseBodyQuietly,
    classifyLlmRouteRequest,
    llmRouteTimeoutDecision,
    llmStreamingRouteTimeoutMs
} from "./llmStreaming.ts";

const chatCompletion = {
    url: "https://chatgpt.com/backend-api/conversation",
    method: "POST",
    mode: "cors",
    destination: "",
    headers: { "content-type": "application/json" }
};

test("chat completion POSTs get the extended streaming budget", () => {
    assert.deepEqual(classifyLlmRouteRequest(chatCompletion), {
        streaming: true,
        reason: "streaming-post"
    });
    assert.equal(llmStreamingRouteTimeoutMs(chatCompletion), LLM_STREAMING_ROUTE_TIMEOUT_MS);
    assert.deepEqual(llmRouteTimeoutDecision(chatCompletion), {
        timeoutMs: LLM_STREAMING_ROUTE_TIMEOUT_MS,
        streaming: true,
        reason: "streaming-post"
    });
});

test("file uploads (multipart POSTs) get the extended budget", () => {
    const upload = {
        url: "https://chatgpt.com/backend-api/files",
        method: "post",
        destination: "",
        headers: new Headers({ "content-type": "multipart/form-data; boundary=x" })
    };
    assert.equal(llmStreamingRouteTimeoutMs(upload), LLM_STREAMING_ROUTE_TIMEOUT_MS);
});

test("navigation POSTs (login forms) keep the base budget", () => {
    for (const destination of ["document", "iframe"]) {
        const req = { ...chatCompletion, destination };
        assert.deepEqual(classifyLlmRouteRequest(req), {
            streaming: false,
            reason: "navigation"
        });
        assert.equal(llmStreamingRouteTimeoutMs(req), DEFAULT_LLM_ROUTE_TIMEOUT_MS);
    }
});

test("EventSource GETs keep the base budget so reconnect still fires", () => {
    const req = {
        url: "https://example.com/stream",
        method: "GET",
        destination: "eventsource",
        headers: [["accept", "text/event-stream"]]
    };
    assert.deepEqual(classifyLlmRouteRequest(req), {
        streaming: false,
        reason: "eventsource"
    });
    assert.equal(llmStreamingRouteTimeoutMs(req), DEFAULT_LLM_ROUTE_TIMEOUT_MS);
});

test("long-poll GETs extend only on known LLM hosts", () => {
    for (const url of [
        "https://chatgpt.com/backend-api/conversation",
        "https://claude.ai/api/event-stream",
        "https://gemini.google.com/_/BardChatUi/data/batchexecute",
        "https://www.chatgpt.com/x"
    ]) {
        const req = { url, method: "GET", destination: "", mode: "cors" };
        assert.equal(llmStreamingRouteTimeoutMs(req), LLM_STREAMING_ROUTE_TIMEOUT_MS, url);
    }
    for (const url of [
        "https://example.com/stream",
        "https://fakechatgpt.com/x",
        "https://chatgpt.com.evil.example/x"
    ]) {
        const req = { url, method: "GET", destination: "", mode: "cors" };
        assert.equal(llmStreamingRouteTimeoutMs(req), DEFAULT_LLM_ROUTE_TIMEOUT_MS, url);
    }
    // A script/asset fetch on an LLM host is not a streaming fetch.
    assert.equal(
        llmStreamingRouteTimeoutMs({
            url: "https://chatgpt.com/cdn/assets/app.js",
            method: "GET",
            destination: "script"
        }),
        DEFAULT_LLM_ROUTE_TIMEOUT_MS
    );
});

test("base budgets are honored and never lowered", () => {
    assert.equal(llmStreamingRouteTimeoutMs(chatCompletion, 10000), LLM_STREAMING_ROUTE_TIMEOUT_MS);
    assert.equal(llmStreamingRouteTimeoutMs(chatCompletion, 600000), 600000);
    assert.equal(
        llmStreamingRouteTimeoutMs({ url: "https://example.com/", method: "GET" }, 10000),
        10000
    );
    for (const base of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "300000"]) {
        assert.equal(
            llmStreamingRouteTimeoutMs({ url: "https://example.com/", method: "GET" }, base),
            DEFAULT_LLM_ROUTE_TIMEOUT_MS
        );
    }
});

test("invalid inputs fail closed to the base budget", () => {
    for (const req of [null, undefined, {}, { url: "not a url" }, { method: 42 }]) {
        assert.equal(llmStreamingRouteTimeoutMs(req), DEFAULT_LLM_ROUTE_TIMEOUT_MS);
        assert.equal(classifyLlmRouteRequest(req).streaming, false);
    }
});

test("cancelResponseBodyQuietly cancels once and swallows errors", async () => {
    let calls = 0;
    await cancelResponseBodyQuietly({
        body: {
            cancel: async () => {
                calls += 1;
            }
        }
    });
    assert.equal(calls, 1);
    await cancelResponseBodyQuietly({
        body: {
            cancel: async () => {
                throw new Error("already closed");
            }
        }
    });
    await cancelResponseBodyQuietly(null);
    await cancelResponseBodyQuietly(undefined);
    await cancelResponseBodyQuietly({});
    await cancelResponseBodyQuietly({ body: null });
});
