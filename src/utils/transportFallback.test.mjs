import assert from "node:assert/strict";
import test from "node:test";
import { isRetryableTransportError, wrapTransportWithFallback } from "./transportFallback.ts";

function fakeTransport(name, failWith, calls = []) {
    return {
        ready: true,
        async init() {},
        async request(remote, method, body) {
            calls.push({ transport: name, url: String(remote), method, hasBody: body !== null && body !== undefined });
            if (failWith) throw failWith;
            return { body: name, status: 200 };
        },
        connect(url, protocols, headers, onopen, onmessage, onclose, onerror) {
            calls.push({ transport: name, connect: String(url) });
            queueMicrotask(() => {
                if (failWith) onerror(String(failWith?.message ?? failWith));
                else onopen("", "");
            });
            return [() => {}, () => {}];
        },
    };
}

const url = (host) => new URL(`https://${host}/asset.js`);

test("isRetryableTransportError classifies TLS/connect failures", () => {
    assert.equal(isRetryableTransportError(new Error("Request failed with error code 35: SSL connect error")), true);
    assert.equal(isRetryableTransportError(new Error("handshake failure")), true);
    assert.equal(isRetryableTransportError(Object.assign(new Error("x"), { code: 35 })), true);
    assert.equal(isRetryableTransportError(new Error("HTTP 404")), false);
    assert.equal(isRetryableTransportError(new Error("Invalid URL")), false);
    assert.equal(isRetryableTransportError(null), false);
});

test("falls back to the other transport on SSL errors and learns per-host preference", async () => {
    const calls = [];
    const primary = fakeTransport("primary", new Error("Request failed with error code 35: SSL connect error"), calls);
    const fallback = fakeTransport("fallback", null, calls);
    let factoryCalls = 0;
    const transport = wrapTransportWithFallback(primary, async () => {
        factoryCalls += 1;
        return fallback;
    });

    const first = await transport.request(url("www.google.com"), "GET", null, [], undefined);
    assert.equal(first.body, "fallback");
    assert.deepEqual(calls.map((c) => c.transport), ["primary", "fallback"]);
    assert.equal(factoryCalls, 1, "fallback created lazily once");

    calls.length = 0;
    const second = await transport.request(url("www.google.com"), "GET", null, [], undefined);
    assert.equal(second.body, "fallback");
    assert.deepEqual(calls.map((c) => c.transport), ["fallback"], "learned host goes to the winner first");

    calls.length = 0;
    await transport.request(url("example.com"), "GET", null, [], undefined).catch(() => {});
    assert.deepEqual(calls.map((c) => c.transport), ["primary", "fallback"], "other hosts still try primary first");
});

test("does not retry non-retryable errors, streamed bodies, or when aborted", async () => {
    const calls = [];
    const primary = fakeTransport("primary", new Error("HTTP 500 from origin"), calls);
    const fallback = fakeTransport("fallback", null, calls);
    const transport = wrapTransportWithFallback(primary, async () => fallback);
    await assert.rejects(() => transport.request(url("a.example"), "GET", null, [], undefined), /HTTP 500/);
    assert.deepEqual(calls.map((c) => c.transport), ["primary"]);

    const sslCalls = [];
    const sslTransport = wrapTransportWithFallback(
        fakeTransport("primary", new Error("code 35: SSL connect error"), sslCalls),
        async () => fakeTransport("fallback", null, sslCalls),
    );
    const streamBody = new ReadableStream({ start() {} });
    await assert.rejects(
        () => sslTransport.request(url("a.example"), "POST", streamBody, [], undefined),
        /code 35/,
    );
    assert.deepEqual(sslCalls.map((c) => c.transport), ["primary"], "streamed body is not replayed");

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => sslTransport.request(url("a.example"), "GET", null, [], controller.signal));
});

test("websocket upgrade failure before open lazily creates the fallback transport", async () => {
    const calls = [];
    const primary = fakeTransport("primary", new Error("code 35: SSL connect error"), calls);
    const fallback = fakeTransport("fallback", null, calls);
    let factoryCalls = 0;
    const transport = wrapTransportWithFallback(primary, async () => {
        factoryCalls += 1;
        return fallback;
    });

    const opened = await new Promise((resolve) => {
        transport.connect(
            new URL("wss://socket.example/ws"),
            [],
            [],
            () => resolve(true),
            () => {},
            () => resolve(false),
            () => resolve(false),
        );
    });
    assert.equal(opened, true);
    assert.equal(factoryCalls, 1, "fallback created on demand, without HTTP warm-up");
    assert.deepEqual(calls.map((c) => c.transport), ["primary", "fallback"]);
});

test("websocket upgrade failure before open retries via an instantiated fallback", async () => {
    const calls = [];
    const primary = fakeTransport("primary", new Error("code 35: SSL connect error"), calls);
    const fallback = fakeTransport("fallback", null, calls);
    const transport = wrapTransportWithFallback(primary, async () => fallback);
    // Instantiate the fallback through an HTTP request first.
    await transport.request(url("warm.example"), "GET", null, [], undefined);
    calls.length = 0;

    const opened = await new Promise((resolve) => {
        transport.connect(
            new URL("wss://socket.example/ws"),
            [],
            [],
            () => resolve(true),
            () => {},
            () => resolve(false),
            () => resolve(false),
        );
    });
    assert.equal(opened, true);
    assert.deepEqual(calls.map((c) => c.transport), ["primary", "fallback"]);
});
