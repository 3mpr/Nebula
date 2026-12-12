import assert from "node:assert/strict";
import test from "node:test";
import {
    CWS_CRX_MAX_BYTES,
    amoXpiHandler,
    buildCwsUpstreamUrl,
    buildEdgeCwsUpstreamUrl,
    cwsCrxHandler,
    fetchCwsCrx,
    fetchEdgeCrx,
    fetchFirefoxXpi,
    isValidAmoSlugOrId,
    isValidChromeExtensionId,
    resolveAmoDownloadUrl,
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

// ---- Edge / AMO extensions ----

const AMO_GUID = "{12345678-1234-1234-1234-123456789abc}";
const AMO_SLUG = "my-addon";
const AMO_DOWNLOAD_URL =
    "https://addons.mozilla.org/firefox/downloads/file/123/my-addon-1.2.3.xpi";
const pkBytes = (suffix = "-payload") =>
    new Uint8Array([0x50, 0x4b, 0x03, 0x04, ...enc.encode(suffix)]);
const amoApiResponse = (overrides = {}) =>
    new Response(
        JSON.stringify({
            guid: AMO_GUID,
            id: "12345",
            slug: AMO_SLUG,
            current_version: {
                version: "1.2.3",
                file: { url: AMO_DOWNLOAD_URL },
            },
            ...overrides,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
    );
const amoLatestUrl = (slug) =>
    `https://addons.mozilla.org/firefox/downloads/latest/${encodeURIComponent(slug)}/latest.xpi`;

test("buildEdgeCwsUpstreamUrl uses the edge extensionwebstorebase format", () => {
    const url = buildEdgeCwsUpstreamUrl(VALID_ID);
    assert.ok(url.startsWith("https://edge.microsoft.com/extensionwebstorebase/v1/crx?"));
    assert.ok(url.includes("response=redirect"));
    assert.ok(url.includes("prodversion=131.0.6778.86"));
    assert.ok(url.includes("acceptformat=crx3"));
    assert.ok(url.includes(`x=id%3D${VALID_ID}`));
    assert.ok(url.includes("%26installsource%3Dondemand%26uc"));

    const parsed = new URL(url);
    assert.equal(parsed.hostname, "edge.microsoft.com");
    assert.equal(parsed.pathname, "/extensionwebstorebase/v1/crx");
    assert.equal(parsed.searchParams.get("response"), "redirect");
    assert.equal(parsed.searchParams.get("prodversion"), "131.0.6778.86");
    assert.equal(parsed.searchParams.get("acceptformat"), "crx3");
    assert.equal(parsed.searchParams.get("x"), `id=${VALID_ID}&installsource=ondemand&uc`);

    const custom = new URL(buildEdgeCwsUpstreamUrl(VALID_ID, "140.0.0.0"));
    assert.equal(custom.searchParams.get("prodversion"), "140.0.0.0");
});

test("fetchEdgeCrx succeeds from the Edge endpoint", async () => {
    const bytes = crxBytes("-edge");
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        return new Response(bytes);
    };

    const result = await fetchEdgeCrx(` ${VALID_ID.toUpperCase()} `, fetchImpl);
    assert.equal(result.ok, true);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, buildEdgeCwsUpstreamUrl(VALID_ID));
});

test("fetchEdgeCrx falls back to Google when Edge returns 404", async () => {
    const bytes = crxBytes("-edge-fallback");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        if (url.startsWith("https://edge.microsoft.com/")) {
            return { ok: false, status: 404, body: null };
        }
        return new Response(bytes);
    };

    const result = await fetchEdgeCrx(VALID_ID, fetchImpl);
    assert.equal(result.ok, true);
    assert.deepEqual(result.bytes, bytes);
    assert.deepEqual(calls, [
        buildEdgeCwsUpstreamUrl(VALID_ID),
        buildCwsUpstreamUrl(VALID_ID),
    ]);
});

test("fetchEdgeCrx falls back to Google when Edge throws", async () => {
    const bytes = crxBytes("-edge-network-fallback");
    const fetchImpl = async (url) => {
        if (url.startsWith("https://edge.microsoft.com/")) {
            throw new Error("edge unreachable");
        }
        return new Response(bytes);
    };

    const result = await fetchEdgeCrx(VALID_ID, fetchImpl);
    assert.equal(result.ok, true);
    assert.deepEqual(result.bytes, bytes);
});

test("fetchEdgeCrx reports the last HTTP status when both endpoints fail", async () => {
    const fetchImpl = async (url) =>
        url.startsWith("https://edge.microsoft.com/")
            ? { ok: false, status: 404, body: null }
            : { ok: false, status: 503, body: null };

    const result = await fetchEdgeCrx(VALID_ID, fetchImpl);
    assert.deepEqual(result, {
        ok: false,
        status: 502,
        error: "Chrome Web Store returned 503",
    });
});

test("fetchEdgeCrx maps all-network failures to a generic 502", async () => {
    const fetchImpl = async () => {
        throw new Error("secret network detail");
    };
    const result = await fetchEdgeCrx(VALID_ID, fetchImpl);
    assert.deepEqual(result, {
        ok: false,
        status: 502,
        error: "Could not reach the store",
    });
});

test("fetchEdgeCrx returns 413 immediately on oversize without trying Google", async () => {
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        return new Response(crxBytes("-toolongpayload"));
    };

    const result = await fetchEdgeCrx(VALID_ID, fetchImpl, { maxBytes: 8 });
    assert.deepEqual(result, {
        ok: false,
        status: 413,
        error: "Extension package is too large",
    });
    assert.equal(calls, 1);
});

test("fetchEdgeCrx rejects invalid ids without fetching", async () => {
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        throw new Error("must not be called");
    };
    for (const id of ["bad", "", null, undefined, 42, "z".repeat(32)]) {
        const result = await fetchEdgeCrx(id, fetchImpl);
        assert.deepEqual(result, {
            ok: false,
            status: 400,
            error: "Invalid Chrome Web Store extension ID",
        });
    }
    assert.equal(calls, 0);
});

test("isValidAmoSlugOrId validation table", () => {
    const valid = [
        AMO_SLUG,
        "adblock-plus",
        "ab",
        "a" + "b".repeat(99),
        `  ${AMO_SLUG}  `,
        AMO_GUID,
        AMO_GUID.toUpperCase(),
        ` ${AMO_GUID} `,
        "user@example.com",
        "user+tag@sub.example.org",
        `  user@example.com  `,
    ];
    for (const value of valid) {
        assert.equal(isValidAmoSlugOrId(value), true, JSON.stringify(value));
    }

    const invalid = [
        "",
        "   ",
        "a",
        "a" + "b".repeat(100),
        "My-Addon",
        "-my-addon",
        "my_addon",
        "my.addon",
        "my addon",
        "my/addon",
        "user name@example.com",
        "user/name@example.com",
        "user\\name@example.com",
        "user\u0001@example.com",
        "a".repeat(250) + "@example.com",
        "{1234}",
        "{12345678-1234-1234-1234-123456789ab}",
        "{12345678-1234-1234-1234-123456789abg}",
        null,
        undefined,
        123,
        true,
        {},
        [],
    ];
    for (const value of invalid) {
        assert.equal(isValidAmoSlugOrId(value), false, String(value));
    }
});

test("resolveAmoDownloadUrl resolves trusted API file URL with metadata", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
        calls.push({ url, init });
        return amoApiResponse();
    };

    const result = await resolveAmoDownloadUrl(AMO_SLUG, fetchImpl);
    assert.deepEqual(result, {
        downloadUrl: AMO_DOWNLOAD_URL,
        addonId: AMO_GUID,
        slug: AMO_SLUG,
        version: "1.2.3",
    });
    assert.equal(calls.length, 1);
    assert.equal(
        calls[0].url,
        `https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(AMO_SLUG)}/`,
    );
    assert.equal(calls[0].init.headers.accept, "application/json");
    assert.equal(
        calls[0].init.headers["user-agent"],
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    );
    assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test("resolveAmoDownloadUrl trusts amazonaws file URLs and falls back to id for addonId", async () => {
    const downloadUrl = "https://s3.amazonaws.com/example-bucket/my-addon.xpi";
    const fetchImpl = async () =>
        new Response(
            JSON.stringify({
                id: "999",
                slug: AMO_SLUG,
                current_version: {
                    version: "9.9.9",
                    file: { url: downloadUrl },
                },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
        );

    const result = await resolveAmoDownloadUrl(AMO_SLUG, fetchImpl);
    assert.deepEqual(result, {
        downloadUrl,
        addonId: "999",
        slug: AMO_SLUG,
        version: "9.9.9",
    });
});

test("resolveAmoDownloadUrl falls back to latest.xpi for slug on untrusted file URL", async () => {
    const fetchImpl = async () =>
        amoApiResponse({
            current_version: {
                version: "1.2.3",
                file: { url: "https://evil.com/bad.xpi" },
            },
        });

    const result = await resolveAmoDownloadUrl(AMO_SLUG, fetchImpl);
    assert.deepEqual(result, { downloadUrl: amoLatestUrl(AMO_SLUG), slug: AMO_SLUG });
});

test("resolveAmoDownloadUrl throws Untrusted for GUID on untrusted file URL", async () => {
    const fetchImpl = async () =>
        amoApiResponse({
            current_version: {
                version: "1.2.3",
                file: { url: "https://evil.com/bad.xpi" },
            },
        });

    await assert.rejects(
        resolveAmoDownloadUrl(AMO_GUID, fetchImpl),
        /Untrusted AMO download URL/,
    );
});

test("resolveAmoDownloadUrl falls back to latest.xpi for slug on API 404", async () => {
    const fetchImpl = async () => new Response("not found", { status: 404 });

    const result = await resolveAmoDownloadUrl(AMO_SLUG, fetchImpl);
    assert.deepEqual(result, { downloadUrl: amoLatestUrl(AMO_SLUG), slug: AMO_SLUG });
});

test("resolveAmoDownloadUrl falls back to latest.xpi for slug when API JSON throws", async () => {
    const fetchImpl = async () => ({
        ok: true,
        status: 200,
        json: async () => {
            throw new Error("invalid json");
        },
    });

    const result = await resolveAmoDownloadUrl(AMO_SLUG, fetchImpl);
    assert.deepEqual(result, { downloadUrl: amoLatestUrl(AMO_SLUG), slug: AMO_SLUG });
});

test("resolveAmoDownloadUrl throws for GUID when the API fails", async () => {
    const fetchImpl = async () => new Response("not found", { status: 404 });

    await assert.rejects(
        resolveAmoDownloadUrl(AMO_GUID, fetchImpl),
        /Could not resolve that Firefox add-on on AMO/,
    );
});

test("fetchFirefoxXpi returns PK bytes with resolution metadata", async () => {
    const bytes = pkBytes("-xpi");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        if (url.includes("/api/v5/addons/addon/")) return amoApiResponse();
        return new Response(bytes);
    };

    const result = await fetchFirefoxXpi(AMO_SLUG, fetchImpl);
    assert.equal(result.ok, true);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(result.addonId, AMO_GUID);
    assert.equal(result.version, "1.2.3");
    assert.equal(result.slug, AMO_SLUG);
    assert.equal(calls[1], AMO_DOWNLOAD_URL);
});

test("fetchFirefoxXpi rejects a CRX body as a magic mismatch", async () => {
    const fetchImpl = async (url) => {
        if (url.includes("/api/v5/addons/addon/")) return amoApiResponse();
        return new Response(crxBytes("-not-an-xpi"));
    };

    const result = await fetchFirefoxXpi(AMO_SLUG, fetchImpl);
    assert.deepEqual(result, {
        ok: false,
        status: 502,
        error: "Downloaded package is not a ZIP file",
    });
});

test("fetchFirefoxXpi returns 413 on oversize", async () => {
    const fetchImpl = async (url) => {
        if (url.includes("/api/v5/addons/addon/")) return amoApiResponse();
        return new Response(pkBytes("-toolongpayload"));
    };

    const result = await fetchFirefoxXpi(AMO_SLUG, fetchImpl, { maxBytes: 8 });
    assert.deepEqual(result, {
        ok: false,
        status: 413,
        error: "Extension package is too large",
    });
});

test("fetchFirefoxXpi rejects invalid slugs without fetching", async () => {
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        throw new Error("must not be called");
    };

    for (const value of ["Bad Slug!", "", "   ", null, undefined, 42, "-bad", "a"]) {
        const result = await fetchFirefoxXpi(value, fetchImpl);
        assert.deepEqual(result, {
            ok: false,
            status: 400,
            error: "Invalid Firefox add-on slug or ID",
        });
    }
    assert.equal(calls, 0);
});

test("fetchFirefoxXpi maps unresolvable GUIDs to 502 without downloading", async () => {
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        return new Response("not found", { status: 404 });
    };

    const result = await fetchFirefoxXpi(AMO_GUID, fetchImpl);
    assert.deepEqual(result, {
        ok: false,
        status: 502,
        error: "Could not resolve that Firefox add-on on AMO",
    });
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes("/api/v5/addons/addon/"));
});

test("fetchFirefoxXpi downloads via latest.xpi fallback for slug when API fails", async () => {
    const bytes = pkBytes("-latest");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        if (url.includes("/api/v5/addons/addon/")) {
            return new Response("not found", { status: 404 });
        }
        return new Response(bytes);
    };

    const result = await fetchFirefoxXpi(AMO_SLUG, fetchImpl);
    assert.equal(result.ok, true);
    assert.deepEqual(result.bytes, bytes);
    assert.equal(result.slug, AMO_SLUG);
    assert.equal(result.addonId, undefined);
    assert.equal(result.version, undefined);
    assert.equal(calls[1], amoLatestUrl(AMO_SLUG));
});

test("cwsCrxHandler honors source=edge via the Edge fetcher", async () => {
    const bytes = crxBytes("-edge-handler");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        return new Response(bytes);
    };

    const handler = cwsCrxHandler(fetchImpl);
    const reply = fakeReply();
    await handler({ query: { id: VALID_ID, source: "edge" } }, reply);

    assert.deepEqual(calls, [buildEdgeCwsUpstreamUrl(VALID_ID)]);
    assert.equal(reply.statusCode, 200);
    assert.equal(reply.headers["content-type"], "application/octet-stream");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["content-length"], String(bytes.byteLength));
    assert.deepEqual(reply.body, Buffer.from(bytes));
});

test("cwsCrxHandler defaults to Google for missing or other sources", async () => {
    const bytes = crxBytes("-default-source");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        return new Response(bytes);
    };

    const handler = cwsCrxHandler(fetchImpl);
    for (const query of [{ id: VALID_ID }, { id: VALID_ID, source: "chrome" }]) {
        const reply = fakeReply();
        await handler({ query }, reply);
        assert.equal(reply.statusCode, 200);
    }
    assert.deepEqual(calls, [
        buildCwsUpstreamUrl(VALID_ID),
        buildCwsUpstreamUrl(VALID_ID),
    ]);
});

test("amoXpiHandler sends XPI bytes with amo headers", async () => {
    const bytes = pkBytes("-handler");
    const fetchImpl = async (url) => {
        if (url.includes("/api/v5/addons/addon/")) return amoApiResponse();
        return new Response(bytes);
    };

    const handler = amoXpiHandler(fetchImpl);
    const reply = fakeReply();
    await handler({ query: { slug: AMO_SLUG } }, reply);

    assert.equal(reply.statusCode, 200);
    assert.equal(reply.headers["content-type"], "application/octet-stream");
    assert.equal(reply.headers["cache-control"], "no-store");
    assert.equal(reply.headers["content-length"], String(bytes.byteLength));
    assert.equal(reply.headers["x-amox-addon-id"], AMO_GUID);
    assert.equal(reply.headers["x-amox-version"], "1.2.3");
    assert.ok(Buffer.isBuffer(reply.body));
    assert.deepEqual(reply.body, Buffer.from(bytes));
});

test("amoXpiHandler rejects invalid slugs without fetching", async () => {
    let calls = 0;
    const fetchImpl = async () => {
        calls++;
        throw new Error("must not be called");
    };
    const handler = amoXpiHandler(fetchImpl);

    for (const request of [{ query: { slug: "Bad Slug!" } }, { query: {} }, {}]) {
        const reply = fakeReply();
        await handler(request, reply);
        assert.equal(reply.statusCode, 400);
        assert.equal(reply.headers["cache-control"], "no-store");
        assert.deepEqual(reply.body, { error: "Invalid Firefox add-on slug or ID" });
    }
    assert.equal(calls, 0);
});
