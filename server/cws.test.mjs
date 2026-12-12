import assert from "node:assert/strict";
import test from "node:test";
import {
    CWS_CRX_MAX_BYTES,
    buildCwsUpstreamUrl,
    cwsCrxHandler,
    fetchCwsCrx,
    isValidChromeExtensionId,
} from "./cws.ts";

const VALID_ID = "abcdefghijklmnopabcdefghijklmnop";
const enc = new TextEncoder();
const crxBytes = (suffix = "-payload") => enc.encode(`Cr24${suffix}`);

function fakeReply({ chain = true } = {}) {
    const reply = {
        statusCode: undefined,
        headers: {},
        body: undefined,
        code(statusCode) {
            this.statusCode = statusCode;
            return chain ? this : undefined;
        },
        header(name, value) {
            this.headers[name] = value;
            return chain ? this : undefined;
        },
        send(payload) {
            this.body = payload;
            return this;
        },
    };
    return reply;
}

test("CWS_CRX_MAX_BYTES is 200 MiB", () => {
    assert.equal(CWS_CRX_MAX_BYTES, 200 * 1024 * 1024);
});

test("isValidChromeExtensionId validation table", () => {
    const valid = [
        VALID_ID,
        "a".repeat(32),
        "p".repeat(32),
        `  ${VALID_ID}  `,
        `\t${VALID_ID}\n`,
        VALID_ID.toUpperCase(),
        ` ${VALID_ID.toUpperCase()} `,
    ];
    for (const id of valid) {
        assert.equal(isValidChromeExtensionId(id), true, JSON.stringify(id));
    }

    const invalid = [
        "",
        "   ",
        "abc",
        "a".repeat(31),
        "a".repeat(33),
        "z".repeat(32),
        "q".repeat(32),
        `${VALID_ID.slice(0, 31)}1`,
        `${VALID_ID.slice(0, 31)}-`,
        `${VALID_ID.slice(0, 16)} ${VALID_ID.slice(16)}`,
        null,
        undefined,
        123,
        true,
        {},
        [],
        [VALID_ID],
    ];
    for (const id of invalid) {
        assert.equal(isValidChromeExtensionId(id), false, String(id));
    }
    assert.equal(isValidChromeExtensionId(`${VALID_ID} `), true);

    const original = ` ${VALID_ID.toUpperCase()} `;
    assert.equal(isValidChromeExtensionId(original), true);
    assert.equal(original, ` ${VALID_ID.toUpperCase()} `);
});

test("buildCwsUpstreamUrl uses the clients2 update2 format", () => {
    const url = buildCwsUpstreamUrl(VALID_ID);
    assert.ok(url.startsWith("https://clients2.google.com/service/update2/crx?"));
    assert.ok(url.includes("response=redirect"));
    assert.ok(url.includes("prodversion=131.0.6778.86"));
    assert.ok(url.includes("acceptformat=crx3"));
    assert.ok(url.includes(`x=id%3D${VALID_ID}`));
    assert.ok(url.includes("%26installsource%3Dondemand%26uc"));

    const parsed = new URL(url);
    assert.equal(parsed.hostname, "clients2.google.com");
    assert.equal(parsed.pathname, "/service/update2/crx");
    assert.equal(parsed.searchParams.get("response"), "redirect");
    assert.equal(parsed.searchParams.get("prodversion"), "131.0.6778.86");
    assert.equal(parsed.searchParams.get("acceptformat"), "crx3");
    assert.equal(parsed.searchParams.get("x"), `id=${VALID_ID}&installsource=ondemand&uc`);

    const custom = new URL(buildCwsUpstreamUrl(VALID_ID, "140.0.0.0"));
    assert.equal(custom.searchParams.get("prodversion"), "140.0.0.0");
});

test("fetchCwsCrx rejects invalid ids without fetching", async () => {
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        throw new Error("must not be called");
    };
    for (const id of ["bad", "", null, undefined, 42, "z".repeat(32)]) {
        const result = await fetchCwsCrx(id, fetchImpl);
        assert.deepEqual(result, {
            ok: false,
            status: 400,
            error: "Invalid Chrome Web Store extension ID",
        });
    }
    assert.equal(calls, 0);
});

test("fetchCwsCrx maps upstream HTTP errors to 502", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        return {
            ok: false,
            status: 404,
            body: null,
            arrayBuffer: async () => {
                throw new Error("body must not be read on HTTP error");
            },
        };
    };

    const result = await fetchCwsCrx(VALID_ID, fetchImpl);
    assert.deepEqual(result, {
        ok: false,
        status: 502,
        error: "Chrome Web Store returned 404",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, buildCwsUpstreamUrl(VALID_ID));
    assert.equal(calls[0].init.redirect, "follow");
    assert.equal(
        calls[0].init.headers["user-agent"],
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    );
    assert.equal(calls[0].init.headers.accept, "application/octet-stream");
    assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("fetchCwsCrx maps fetch failures to 502 without leaking details", async () => {
    const result = await fetchCwsCrx(VALID_ID, async () => {
        throw new Error("secret internal network detail");
    });
    assert.deepEqual(result, {
        ok: false,
        status: 502,
        error: "Could not reach the Chrome Web Store",
    });
});

test("fetchCwsCrx returns a small valid CRX body", async () => {
    const bytes = crxBytes();
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        return new Response(bytes);
    };

    const result = await fetchCwsCrx(` ${VALID_ID.toUpperCase()} `, fetchImpl, {
        chromeVersion: "140.0.0.0",
        timeoutMs: 1234,
    });
    assert.equal(result.ok, true);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(calls.length, 1);
    // Whitespace / case are normalized before the upstream request.
    assert.equal(calls[0].url, buildCwsUpstreamUrl(VALID_ID, "140.0.0.0"));
});

test("fetchCwsCrx rejects a non-CRX body", async () => {
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        body: null,
        arrayBuffer: async () => enc.encode("PNG-not-a-crx").buffer,
    });
    const result = await fetchCwsCrx(VALID_ID, fetchImpl);
    assert.deepEqual(result, {
        ok: false,
        status: 502,
        error: "Downloaded package is not a CRX file",
    });
});

test("fetchCwsCrx rejects an empty body", async () => {
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        body: null,
        arrayBuffer: async () => new ArrayBuffer(0),
    });
    const result = await fetchCwsCrx(VALID_ID, fetchImpl);
    assert.deepEqual(result, {
        ok: false,
        status: 502,
        error: "Empty response from the Chrome Web Store",
    });
});

test("fetchCwsCrx streams multi-chunk bodies into one byte array", async () => {
    const chunks = [enc.encode("Cr"), enc.encode("24ab"), enc.encode("cd")];
    let index = 0;
    const reader = {
        async read() {
            if (index < chunks.length) return { done: false, value: chunks[index++] };
            return { done: true, value: undefined };
        },
        async cancel() {},
    };
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        body: { getReader: () => reader },
        arrayBuffer: async () => {
            throw new Error("arrayBuffer must not be used when a reader is available");
        },
    });

    const result = await fetchCwsCrx(VALID_ID, fetchImpl);
    assert.equal(result.ok, true);
    assert.deepEqual(result.bytes, enc.encode("Cr24abcd"));
});

test("fetchCwsCrx cancels a streaming body that exceeds maxBytes", async () => {
    let cancelled = false;
    let index = 0;
    const chunks = [enc.encode("Cr24xxxx"), enc.encode("yyyyyyyy")];
    const reader = {
        async read() {
            if (index < chunks.length) return { done: false, value: chunks[index++] };
            return { done: true, value: undefined };
        },
        async cancel() {
            cancelled = true;
        },
    };
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        body: { getReader: () => reader },
        arrayBuffer: async () => {
            throw new Error("arrayBuffer must not be used when a reader is available");
        },
    });

    const result = await fetchCwsCrx(VALID_ID, fetchImpl, { maxBytes: 10 });
    assert.deepEqual(result, {
        ok: false,
        status: 413,
        error: "Extension package is too large",
    });
    assert.equal(cancelled, true);
});

test("fetchCwsCrx falls back to arrayBuffer when there is no readable body", async () => {
    const bytes = crxBytes("-fallback");
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        body: null,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });

    const result = await fetchCwsCrx(VALID_ID, fetchImpl);
    assert.equal(result.ok, true);
    assert.deepEqual(result.bytes, bytes);
});

test("fetchCwsCrx rejects an arrayBuffer body that exceeds maxBytes", async () => {
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        body: null,
        arrayBuffer: async () => enc.encode("Cr24toolongpayload").buffer,
    });
    const result = await fetchCwsCrx(VALID_ID, fetchImpl, { maxBytes: 8 });
    assert.deepEqual(result, {
        ok: false,
        status: 413,
        error: "Extension package is too large",
    });
});

test("cwsCrxHandler sends CRX bytes with octet-stream headers", async () => {
    const bytes = crxBytes("-handler");
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        return {
            ok: true,
            status: 200,
            body: null,
            arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        };
    };

    const handler = cwsCrxHandler(fetchImpl);
    const reply = fakeReply();
    await handler({ query: { id: VALID_ID } }, reply);

    assert.equal(calls, 1);
    assert.equal(reply.statusCode, 200);
    assert.equal(reply.headers["content-type"], "application/octet-stream");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["content-length"], String(bytes.byteLength));
    assert.ok(Buffer.isBuffer(reply.body));
    assert.deepEqual(reply.body, Buffer.from(bytes));
    assert.equal(reply.body.subarray(0, 4).toString("utf8"), "Cr24");
});

test("cwsCrxHandler rejects invalid ids without fetching", async () => {
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        throw new Error("must not be called");
    };
    const handler = cwsCrxHandler(fetchImpl);

    for (const request of [{ query: { id: "nope" } }, { query: {} }, {}]) {
        const reply = fakeReply();
        await handler(request, reply);
        assert.equal(reply.statusCode, 400);
        assert.equal(reply.headers["cache-control"], "no-store");
        assert.deepEqual(reply.body, { error: "Invalid Chrome Web Store extension ID" });
    }
    assert.equal(calls, 0);
});

test("cwsCrxHandler works when code/header do not return the reply", async () => {
    const bytes = crxBytes("-nochain");
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        body: null,
        arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    });

    const handler = cwsCrxHandler(fetchImpl);
    const reply = fakeReply({ chain: false });
    await handler({ query: { id: VALID_ID } }, reply);
    assert.equal(reply.statusCode, 200);
    assert.equal(reply.headers["content-length"], String(bytes.byteLength));
    assert.deepEqual(reply.body, Buffer.from(bytes));

    const badReply = fakeReply({ chain: false });
    await handler({ query: { id: "bad" } }, badReply);
    assert.equal(badReply.statusCode, 400);
    assert.deepEqual(badReply.body, { error: "Invalid Chrome Web Store extension ID" });
});

test("cwsCrxHandler sends upstream errors as JSON with no-store", async () => {
    const fetchImpl = async () => ({ ok: false, status: 503, body: null });
    const handler = cwsCrxHandler(fetchImpl);
    const reply = fakeReply();
    await handler({ query: { id: VALID_ID } }, reply);
    assert.equal(reply.statusCode, 502);
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.deepEqual(reply.body, { error: "Chrome Web Store returned 503" });
});
