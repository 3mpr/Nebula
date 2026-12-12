import assert from "node:assert/strict";
import { test } from "node:test";
import {
    GOOGLE_CRX_DOWNLOAD_BASE,
    buildCrxDownloadUrl,
    buildEdgeCrxDownloadUrl,
    fetchExtensionPackage,
    installExtensionFromStore,
    parseStoreInput,
    resolveAmoDownloadUrl
} from "./extensionStores.ts";
import { ExtensionError } from "./errors.ts";

const CHROME_ID = "abcdefghijklmnopabcdefghijklmnop"; // 32 chars, all a-p
const EDGE_ID = "ponmlkjihgfedcbaponmlkjihgfedcba"; // 32 chars, all a-p reversed
const encoder = new TextEncoder();

assert.equal(CHROME_ID.length, 32);
assert.equal(EDGE_ID.length, 32);

function encode(text) {
    return encoder.encode(text);
}

function concatBytes(parts) {
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

// --- Minimal stored-method ZIP + CRX3 fixture builder (copied pattern
// --- from chromeWebStore.test.mjs) ---------------------------------------

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(bytes) {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZip(entries) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const entry of entries) {
        const nameBytes = encode(entry.name);
        const data = typeof entry.data === "string" ? encode(entry.data) : entry.data;
        const crc = crc32(data);
        const flags = 0x0800; // UTF-8 filename

        const local = new Uint8Array(30);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(6, flags, true);
        lv.setUint16(8, 0, true); // stored
        lv.setUint16(10, 0, true);
        lv.setUint16(12, 33, true);
        lv.setUint32(14, crc, true);
        lv.setUint32(18, data.length, true);
        lv.setUint32(22, data.length, true);
        lv.setUint16(26, nameBytes.length, true);
        lv.setUint16(28, 0, true);
        localParts.push(local, nameBytes, data);

        const central = new Uint8Array(46);
        const cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(8, flags, true);
        cv.setUint16(10, 0, true);
        cv.setUint16(12, 0, true);
        cv.setUint16(14, 33, true);
        cv.setUint32(16, crc, true);
        cv.setUint32(20, data.length, true);
        cv.setUint32(24, data.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint16(30, 0, true);
        cv.setUint16(32, 0, true);
        cv.setUint16(34, 0, true);
        cv.setUint16(36, 0, true);
        cv.setUint16(42, offset, true);
        centralParts.push(central, nameBytes);

        offset += local.length + nameBytes.length + data.length;
    }
    const centralStart = offset;
    const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, centralStart, true);
    ev.setUint16(20, 0, true);

    return concatBytes([...localParts, ...centralParts, eocd]);
}

function buildCrx3(entries) {
    const header = new Uint8Array(12);
    header.set(encode("Cr24"), 0);
    const hv = new DataView(header.buffer);
    hv.setUint32(4, 3, true);
    hv.setUint32(8, 0, true); // header length 0
    return concatBytes([header, buildStoredZip(entries)]);
}

function stubCrxBytes(payload = "payload") {
    return encode(`Cr24${payload}`);
}

function stubZipBytes(payload = "payload") {
    return concatBytes([new Uint8Array([0x50, 0x4b, 0x03, 0x04]), encode(payload)]);
}

// --- Fake fetch / store helpers -------------------------------------------

function fakeResponse(body, status = 200, jsonBody = undefined) {
    const bytes = typeof body === "string" ? encode(body) : body;
    return {
        ok: status >= 200 && status < 300,
        status,
        arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
        json: async () => {
            if (jsonBody !== undefined) return jsonBody;
            throw new Error("no json body in fake");
        },
        text: async () =>
            typeof body === "string" ? body : new TextDecoder().decode(bytes)
    };
}

function createFakeStore(existingRecord = null) {
    const state = {
        record: existingRecord,
        saved: null,
        savedFiles: null,
        enabledCalls: [],
        getCalls: []
    };
    const store = {
        getExtension: async (id) => {
            state.getCalls.push(id);
            return state.record && state.record.id === id ? state.record : null;
        },
        saveExtension: async (ext, files) => {
            state.saved = ext;
            state.savedFiles = files;
            state.record = ext;
        },
        setExtensionEnabled: async (id, enabled) => {
            state.enabledCalls.push([id, enabled]);
            if (state.record) state.record.enabled = enabled;
        }
    };
    return { store, state };
}

// --- parseStoreInput -------------------------------------------------------

test("parse: chrome new-store URL with slug + id", () => {
    assert.deepEqual(
        parseStoreInput(`https://chromewebstore.google.com/detail/my-extension/${CHROME_ID}`),
        { kind: "chrome", id: CHROME_ID }
    );
});

test("parse: chrome new-store URL with only id, and schemeless", () => {
    assert.deepEqual(parseStoreInput(`https://chromewebstore.google.com/detail/${CHROME_ID}`), {
        kind: "chrome",
        id: CHROME_ID
    });
    assert.deepEqual(parseStoreInput(`chromewebstore.google.com/detail/foo/${CHROME_ID}`), {
        kind: "chrome",
        id: CHROME_ID
    });
});

test("parse: chrome legacy URL", () => {
    assert.deepEqual(
        parseStoreInput(`https://chrome.google.com/webstore/detail/my-extension/${CHROME_ID}`),
        { kind: "chrome", id: CHROME_ID }
    );
    assert.deepEqual(parseStoreInput(`https://chrome.google.com/webstore/detail/${CHROME_ID}`), {
        kind: "chrome",
        id: CHROME_ID
    });
});

test("parse: bare 32-char id is chrome (lowercased)", () => {
    assert.deepEqual(parseStoreInput(CHROME_ID), { kind: "chrome", id: CHROME_ID });
    assert.deepEqual(parseStoreInput(CHROME_ID.toUpperCase()), {
        kind: "chrome",
        id: CHROME_ID
    });
    assert.deepEqual(parseStoreInput(`  ${CHROME_ID}  `), { kind: "chrome", id: CHROME_ID });
});

test("parse: edge detail URL with slug + id", () => {
    assert.deepEqual(
        parseStoreInput(`https://microsoftedge.microsoft.com/addons/detail/my-ext/${EDGE_ID}`),
        { kind: "edge", id: EDGE_ID }
    );
    assert.deepEqual(
        parseStoreInput(`https://microsoftedge.microsoft.com/detail/my-ext/${EDGE_ID}`),
        { kind: "edge", id: EDGE_ID }
    );
});

test("parse: edge detail URL with id only", () => {
    assert.deepEqual(
        parseStoreInput(`https://microsoftedge.microsoft.com/addons/detail/${EDGE_ID}`),
        { kind: "edge", id: EDGE_ID }
    );
    assert.deepEqual(parseStoreInput(`microsoftedge.microsoft.com/addons/detail/${EDGE_ID}/`), {
        kind: "edge",
        id: EDGE_ID
    });
});

test("parse: AMO locale URLs", () => {
    assert.deepEqual(
        parseStoreInput("https://addons.mozilla.org/en-US/firefox/addon/ublock-origin/"),
        { kind: "firefox", id: "ublock-origin" }
    );
    assert.deepEqual(parseStoreInput("https://addons.mozilla.org/firefox/addon/my-addon"), {
        kind: "firefox",
        id: "my-addon"
    });
    assert.deepEqual(
        parseStoreInput("https://addons.mozilla.org/de/firefox/addon/my-addon/versions/?page=1"),
        { kind: "firefox", id: "my-addon" }
    );
    assert.deepEqual(parseStoreInput("addons.mozilla.org/en-US/firefox/addon/my-addon"), {
        kind: "firefox",
        id: "my-addon"
    });
});

test("parse: bare firefox slug, GUID, and email id", () => {
    assert.deepEqual(parseStoreInput("ublock-origin"), {
        kind: "firefox",
        id: "ublock-origin"
    });
    const guid = "{12345678-1234-1234-1234-123456789abc}";
    assert.deepEqual(parseStoreInput(guid), { kind: "firefox", id: guid });
    assert.deepEqual(parseStoreInput("addon@example.com"), {
        kind: "firefox",
        id: "addon@example.com"
    });
});

test("parse: near-id lowercase token is a firefox slug, not chrome", () => {
    // 31 chars: not a 32-char store id, but slug-shaped.
    assert.deepEqual(parseStoreInput(CHROME_ID.slice(0, 31)), {
        kind: "firefox",
        id: CHROME_ID.slice(0, 31)
    });
});

test("parse: garbage -> null (and never throws)", () => {
    for (const garbage of [
        "",
        "   ",
        null,
        undefined,
        42,
        {},
        [],
        "hello world",
        "not a url !!!",
        "foo/bar",
        `https://example.com/detail/foo/${CHROME_ID}`,
        // 31-char lowercase tokens are slug-shaped (firefox), not garbage;
        // an uppercase 32-char non-[a-p] token matches neither rule.
        "Z".repeat(32),
        "a".repeat(101),
        "https://addons.mozilla.org/en-US/firefox/addon/",
        "https://microsoftedge.microsoft.com/addons/detail/not-an-id"
    ]) {
        assert.equal(parseStoreInput(garbage), null, `expected null for ${String(garbage)}`);
    }
});

// --- URL builders ----------------------------------------------------------

test("buildCrxDownloadUrl / GOOGLE_CRX_DOWNLOAD_BASE", () => {
    assert.equal(GOOGLE_CRX_DOWNLOAD_BASE, "https://clients2.google.com/service/update2/crx");
    const url = buildCrxDownloadUrl(CHROME_ID);
    assert.ok(url.startsWith(`${GOOGLE_CRX_DOWNLOAD_BASE}?`));
    assert.match(url, /prodversion=131\.0\.6778\.86/);
    assert.ok(url.includes(`x=id%3D${CHROME_ID}%26installsource%3Dondemand%26uc`));
});

test("buildEdgeCrxDownloadUrl: edge endpoint, version, encoded x param", () => {
    const url = buildEdgeCrxDownloadUrl(EDGE_ID);
    assert.ok(
        url.startsWith("https://edge.microsoft.com/extensionwebstorebase/v1/crx?")
    );
    assert.match(url, /response=redirect/);
    assert.match(url, /prodversion=131\.0\.6778\.86/);
    assert.match(url, /acceptformat=crx3/);
    assert.ok(url.includes(`x=id%3D${EDGE_ID}%26installsource%3Dondemand%26uc`));

    const custom = buildEdgeCrxDownloadUrl(EDGE_ID, "140.0.0.0");
    assert.match(custom, /prodversion=140\.0\.0\.0/);
});

// --- resolveAmoDownloadUrl -------------------------------------------------

const AMO_FILE_URL = "https://addons.mozilla.org/firefox/downloads/file/123/my-addon-2.0.0.xpi";

function amoOkFetch(calls, jsonBody = null) {
    return async (url, init) => {
        calls.push({ url: String(url), init });
        return fakeResponse("", 200, jsonBody ?? {
            id: "my-addon",
            guid: "my-addon@example.com",
            current_version: { version: "2.0.0", file: { url: AMO_FILE_URL } }
        });
    };
}

test("resolveAmo: API ok uses file.url + addonId(slug/guid)/version", async () => {
    const calls = [];
    const result = await resolveAmoDownloadUrl("my-addon", amoOkFetch(calls));
    assert.equal(result.downloadUrl, AMO_FILE_URL);
    assert.equal(result.addonId, "my-addon@example.com");
    assert.equal(result.slug, "my-addon");
    assert.equal(result.version, "2.0.0");
    assert.equal(calls.length, 1);
    assert.equal(
        calls[0].url,
        "https://addons.mozilla.org/api/v5/addons/addon/my-addon/"
    );
    assert.equal(calls[0].init.headers.Accept, "application/json");
});

test("resolveAmo: trusted amazonaws file.url is accepted", async () => {
    const calls = [];
    const url = "https://abc123.s3.amazonaws.com/my-addon-1.0.xpi";
    const result = await resolveAmoDownloadUrl(
        "my-addon",
        amoOkFetch(calls, {
            id: "my-addon",
            current_version: { version: "1.0.0", file: { url } }
        })
    );
    assert.equal(result.downloadUrl, url);
    assert.equal(result.addonId, "my-addon");
});

test("resolveAmo: API 404 for a slug falls back to latest.xpi", async () => {
    const fetchImpl = async () => fakeResponse("not found", 404);
    const result = await resolveAmoDownloadUrl("my-addon", fetchImpl);
    assert.equal(
        result.downloadUrl,
        "https://addons.mozilla.org/firefox/downloads/latest/my-addon/latest.xpi"
    );
    assert.equal(result.slug, "my-addon");
    assert.equal(result.addonId, undefined);
});

test("resolveAmo: API network failure for a slug falls back to latest.xpi", async () => {
    const fetchImpl = async () => {
        throw new Error("offline");
    };
    const result = await resolveAmoDownloadUrl("my-addon", fetchImpl);
    assert.match(result.downloadUrl, /addons\.mozilla\.org\/firefox\/downloads\/latest\/my-addon\/latest\.xpi$/);
});

test("resolveAmo: GUID API failure throws", async () => {
    const guid = "{12345678-1234-1234-1234-123456789abc}";
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        return fakeResponse("not found", 404);
    };
    await assert.rejects(resolveAmoDownloadUrl(guid, fetchImpl), (error) => {
        assert.match(error.message, /Could not resolve that Firefox add-on on AMO/);
        return true;
    });
    // GUID is percent-encoded in the API path.
    assert.ok(calls[0].includes(encodeURIComponent(guid)));
});

test("resolveAmo: untrusted file.url host is rejected (no fallback)", async () => {
    const calls = [];
    const fetchImpl = amoOkFetch(calls, {
        id: "my-addon",
        current_version: {
            version: "9.9.9",
            file: { url: "https://evil.example.com/payload.xpi" }
        }
    });
    await assert.rejects(resolveAmoDownloadUrl("my-addon", fetchImpl), (error) => {
        assert.match(error.message, /Could not resolve that Firefox add-on on AMO/);
        assert.match(error.message, /untrusted/);
        return true;
    });
});

// --- fetchExtensionPackage -------------------------------------------------

test("fetchPackage edge: server source=edge ok", async () => {
    const serverBytes = stubCrxBytes("-from-edge-server");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        if (String(url).includes("/api/cws/crx?source=edge&")) return fakeResponse(serverBytes);
        throw new Error("unexpected fetch");
    };
    const result = await fetchExtensionPackage(
        { kind: "edge", id: EDGE_ID },
        { fetchImpl, serverBaseUrl: "https://server.test" }
    );
    assert.equal(result.kind, "edge");
    assert.equal(result.source, "server");
    assert.deepEqual(result.bytes, serverBytes);
    assert.deepEqual(calls, [`https://server.test/api/cws/crx?source=edge&id=${EDGE_ID}`]);
});

test("fetchPackage edge: server fail falls through to edge direct", async () => {
    const edgeBytes = stubCrxBytes("-from-edge-direct");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        const u = String(url);
        if (u.includes("/api/cws/crx")) throw new Error("server boom");
        if (u.includes("edge.microsoft.com/extensionwebstorebase")) return fakeResponse(edgeBytes);
        throw new Error("google must not be called");
    };
    const result = await fetchExtensionPackage(
        { kind: "edge", id: EDGE_ID },
        { fetchImpl, serverBaseUrl: "https://server.test" }
    );
    assert.equal(result.source, "direct");
    assert.deepEqual(result.bytes, edgeBytes);
    assert.ok(calls.some((u) => u.includes("edge.microsoft.com/extensionwebstorebase/v1/crx?")));
    assert.ok(!calls.some((u) => u.includes("clients2.google.com")));
});

test("fetchPackage edge: server + edge direct fail fall through to google direct", async () => {
    const googleBytes = stubCrxBytes("-from-google");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        const u = String(url);
        if (u.includes("/api/cws/crx")) throw new Error("server boom");
        if (u.includes("edge.microsoft.com")) return fakeResponse("nope", 503);
        if (u.includes("clients2.google.com")) return fakeResponse(googleBytes);
        throw new Error(`unexpected url ${u}`);
    };
    const result = await fetchExtensionPackage(
        { kind: "edge", id: EDGE_ID },
        { fetchImpl, serverBaseUrl: "https://server.test" }
    );
    assert.equal(result.source, "direct");
    assert.deepEqual(result.bytes, googleBytes);
    assert.ok(calls.some((u) => u.includes("clients2.google.com/service/update2/crx")));
});

test("fetchPackage edge: all sources fail -> summary contains all reasons, <=300 chars", async () => {
    const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes("/api/cws/crx")) throw new Error("server boom");
        if (u.includes("edge.microsoft.com")) throw new Error("edge boom");
        throw new Error("google boom");
    };
    await assert.rejects(
        fetchExtensionPackage(
            { kind: "edge", id: EDGE_ID },
            { fetchImpl, serverBaseUrl: "https://server.test" }
        ),
        (error) => {
            assert.match(error.message, /server boom/);
            assert.match(error.message, /edge boom/);
            assert.match(error.message, /google boom/);
            assert.ok(error.message.length <= 300);
            return true;
        }
    );
});

test("fetchPackage firefox: server xpi ok", async () => {
    const xpiBytes = stubZipBytes("-from-server");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        if (String(url).includes("/api/cws/xpi")) return fakeResponse(xpiBytes);
        throw new Error("direct must not be called");
    };
    const result = await fetchExtensionPackage(
        { kind: "firefox", id: "my-addon" },
        { fetchImpl, serverBaseUrl: "https://server.test" }
    );
    assert.equal(result.kind, "firefox");
    assert.equal(result.source, "server");
    assert.deepEqual(result.bytes, xpiBytes);
    assert.deepEqual(calls, ["https://server.test/api/cws/xpi?slug=my-addon"]);
});

test("fetchPackage firefox: AMO API resolve + download (direct)", async () => {
    const xpiBytes = stubZipBytes("-from-amo");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        const u = String(url);
        if (u.includes("/api/v5/addons/addon/")) {
            return fakeResponse("", 200, {
                id: "my-addon",
                guid: "my-addon@example.com",
                current_version: { version: "3.1.0", file: { url: AMO_FILE_URL } }
            });
        }
        if (u === AMO_FILE_URL) return fakeResponse(xpiBytes);
        throw new Error(`unexpected url ${u}`);
    };
    const result = await fetchExtensionPackage(
        { kind: "firefox", id: "my-addon" },
        { fetchImpl, serverBaseUrl: null }
    );
    assert.equal(result.source, "direct");
    assert.deepEqual(result.bytes, xpiBytes);
    assert.equal(result.addonId, "my-addon@example.com");
    assert.equal(result.version, "3.1.0");
});

test("fetchPackage firefox: PK magic enforced for direct download", async () => {
    const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes("/api/v5/addons/addon/")) {
            return fakeResponse("", 200, {
                id: "my-addon",
                current_version: { version: "1.0.0", file: { url: AMO_FILE_URL } }
            });
        }
        // Wrong magic: CRX bytes where a ZIP/XPI is required.
        return fakeResponse(stubCrxBytes("-not-a-zip"));
    };
    await assert.rejects(
        fetchExtensionPackage(
            { kind: "firefox", id: "my-addon" },
            { fetchImpl, serverBaseUrl: null }
        ),
        /bad magic/
    );
});

test("fetchPackage firefox: bad server magic falls through to direct", async () => {
    const xpiBytes = stubZipBytes("-direct-after-bad-server");
    const fetchImpl = async (url) => {
        const u = String(url);
        if (u.includes("/api/cws/xpi")) return fakeResponse(stubCrxBytes("-bad-server"));
        if (u.includes("/api/v5/addons/addon/")) {
            return fakeResponse("", 200, {
                id: "my-addon",
                current_version: { version: "1.0.0", file: { url: AMO_FILE_URL } }
            });
        }
        if (u === AMO_FILE_URL) return fakeResponse(xpiBytes);
        throw new Error(`unexpected url ${u}`);
    };
    const result = await fetchExtensionPackage(
        { kind: "firefox", id: "my-addon" },
        { fetchImpl, serverBaseUrl: "https://server.test" }
    );
    assert.equal(result.source, "direct");
    assert.deepEqual(result.bytes, xpiBytes);
});

// --- installExtensionFromStore ---------------------------------------------

function firefoxDirectFetch(xpiBytes, { amoJson = null, amoStatus = 200, calls = [] } = {}) {
    return async (url) => {
        calls.push(String(url));
        const u = String(url);
        if (u.includes("/api/cws/")) throw new Error("server must not be called");
        if (u.includes("/api/v5/addons/addon/")) {
            if (amoStatus !== 200) return fakeResponse("not found", amoStatus);
            return fakeResponse("", 200, amoJson ?? {
                id: "my-addon",
                guid: "{11111111-2222-3333-4444-555555555555}",
                current_version: { version: "1.0.0", file: { url: AMO_FILE_URL } }
            });
        }
        if (u === AMO_FILE_URL) return fakeResponse(xpiBytes);
        if (u.includes("/firefox/downloads/latest/")) return fakeResponse(xpiBytes);
        throw new Error(`unexpected url ${u}`);
    };
}

test("install firefox: MV3-with-scripts XPI normalizes to MV2 under gecko id", async () => {
    const manifest = {
        manifest_version: 3,
        name: "FF Ext",
        version: "1.0.0",
        browser_specific_settings: { gecko: { id: "ff-ext@example.com" } },
        background: { scripts: ["bg.js"] },
        permissions: ["storage"],
        host_permissions: ["https://example.com/*", "https://*.example.org/*"],
        content_scripts: [{ matches: ["https://example.com/*"], js: ["content.js"] }]
    };
    const xpi = buildStoredZip([
        { name: "manifest.json", data: JSON.stringify(manifest) },
        { name: "bg.js", data: 'console.log("bg");' },
        { name: "content.js", data: 'console.log("content");' }
    ]);
    const { store, state } = createFakeStore();
    const result = await installExtensionFromStore(
        "https://addons.mozilla.org/en-US/firefox/addon/ff-ext/",
        {
            fetchImpl: firefoxDirectFetch(xpi),
            serverBaseUrl: null,
            now: () => 1000,
            store
        }
    );

    assert.equal(result.kind, "firefox");
    // Gecko id from the manifest wins over the AMO-resolved guid/slug.
    assert.equal(result.id, "ff-ext@example.com");
    assert.equal(result.name, "FF Ext");
    assert.equal(result.version, "1.0.0");
    assert.equal(state.saved.id, "ff-ext@example.com");
    assert.deepEqual(state.enabledCalls, [["ff-ext@example.com", true]]);

    // Rewritten manifest.json in the stored files: MV2 + permissions union.
    const rewritten = JSON.parse(await state.savedFiles.get("manifest.json").text());
    assert.equal(rewritten.manifest_version, 2);
    assert.deepEqual(
        [...rewritten.permissions].sort(),
        ["https://*.example.org/*", "https://example.com/*", "storage"]
    );
    // Parsed record: MV2, host patterns split back to host_permissions.
    assert.equal(state.saved.manifestVersion, 2);
    assert.equal(state.saved.manifest.manifest_version, 2);
    assert.deepEqual(state.saved.manifest.permissions, ["storage"]);
    assert.deepEqual(
        [...state.saved.manifest.host_permissions].sort(),
        ["https://*.example.org/*", "https://example.com/*"]
    );
    assert.deepEqual(
        [...state.savedFiles.keys()].sort(),
        ["bg.js", "content.js", "manifest.json"]
    );
});

test("install firefox: plain MV2 XPI installs under gecko id", async () => {
    const manifest = {
        manifest_version: 2,
        name: "Plain FF",
        version: "0.5.0",
        browser_specific_settings: { gecko: { id: "plain@example.com" } },
        background: { scripts: ["bg.js"] },
        permissions: ["storage"]
    };
    const xpi = buildStoredZip([
        { name: "manifest.json", data: JSON.stringify(manifest) },
        { name: "bg.js", data: 'console.log("bg");' }
    ]);
    const { store, state } = createFakeStore();
    // AMO API 404 -> latest.xpi fallback supplies the package; identity
    // still comes from the manifest gecko id.
    const result = await installExtensionFromStore("plain-addon", {
        fetchImpl: firefoxDirectFetch(xpi, { amoStatus: 404 }),
        serverBaseUrl: null,
        now: () => 2000,
        store
    });

    assert.equal(result.kind, "firefox");
    assert.equal(result.id, "plain@example.com");
    assert.equal(result.name, "Plain FF");
    assert.equal(state.saved.id, "plain@example.com");
    assert.equal(state.saved.manifestVersion, 2);
    assert.equal(state.saved.createdAt, 2000);
    assert.deepEqual(state.enabledCalls, [["plain@example.com", true]]);
});

test("install firefox: applications.gecko.id identity when browser_specific_settings absent", async () => {
    const manifest = {
        manifest_version: 2,
        name: "Legacy FF",
        version: "1.0.0",
        applications: { gecko: { id: "legacy@example.com" } },
        background: { scripts: ["bg.js"] }
    };
    const xpi = buildStoredZip([
        { name: "manifest.json", data: JSON.stringify(manifest) },
        { name: "bg.js", data: 'console.log("bg");' }
    ]);
    const { store, state } = createFakeStore();
    const result = await installExtensionFromStore("legacy-addon", {
        fetchImpl: firefoxDirectFetch(xpi),
        serverBaseUrl: null,
        store
    });
    assert.equal(result.id, "legacy@example.com");
    assert.equal(state.saved.id, "legacy@example.com");
});

test("install firefox: gecko id with ':' is sanitized away, AMO addonId wins", async () => {
    const manifest = {
        manifest_version: 2,
        name: "Bad Id FF",
        version: "1.0.0",
        browser_specific_settings: { gecko: { id: "bad:id@example.com" } },
        background: { scripts: ["bg.js"] }
    };
    const xpi = buildStoredZip([
        { name: "manifest.json", data: JSON.stringify(manifest) },
        { name: "bg.js", data: 'console.log("bg");' }
    ]);
    const { store, state } = createFakeStore();
    const result = await installExtensionFromStore("bad-id-addon", {
        fetchImpl: firefoxDirectFetch(xpi),
        serverBaseUrl: null,
        store
    });
    // AMO fixture guid (colon in the manifest gecko id rejects it as a
    // store key, since file keys are `${id}:${path}`).
    assert.equal(result.id, "{11111111-2222-3333-4444-555555555555}");
    assert.equal(state.saved.id, result.id);
});

test("install edge: CRX installs under the edge id (manifest key ignored)", async () => {
    const manifest = {
        manifest_version: 3,
        name: "Edge Ext",
        version: "4.2.0",
        key: "Zm9vYmFy",
        background: { service_worker: "sw.js" }
    };
    const crx = buildCrx3([
        { name: "manifest.json", data: JSON.stringify(manifest) },
        { name: "sw.js", data: 'console.log("sw");' }
    ]);
    const { store, state } = createFakeStore();
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        if (String(url).includes("/api/cws/crx?source=edge&")) return fakeResponse(crx);
        throw new Error("unexpected fetch");
    };
    const result = await installExtensionFromStore(
        `https://microsoftedge.microsoft.com/addons/detail/edge-ext/${EDGE_ID}`,
        {
            fetchImpl,
            serverBaseUrl: "https://server.test",
            now: () => 3000,
            store
        }
    );

    assert.equal(result.kind, "edge");
    assert.equal(result.id, EDGE_ID);
    assert.equal(result.name, "Edge Ext");
    assert.equal(result.version, "4.2.0");
    assert.equal(state.saved.id, EDGE_ID);
    assert.equal(state.saved.createdAt, 3000);
    assert.deepEqual(state.enabledCalls, [[EDGE_ID, true]]);
    assert.deepEqual(calls, [`https://server.test/api/cws/crx?source=edge&id=${EDGE_ID}`]);
});

test("install: unknown input rejects with invalid-manifest and does not fetch", async () => {
    let called = false;
    const { store } = createFakeStore();
    await assert.rejects(
        installExtensionFromStore("https://example.com/some/page", {
            fetchImpl: async () => {
                called = true;
                return fakeResponse(stubCrxBytes());
            },
            serverBaseUrl: null,
            store
        }),
        (error) => {
            assert.ok(error instanceof ExtensionError, `expected ExtensionError, got ${error}`);
            assert.equal(error.code, "invalid-manifest");
            assert.match(
                error.message,
                /Paste a Chrome Web Store or Edge Add-ons link, a Firefox Add-ons link, or an extension ID\./
            );
            return true;
        }
    );
    assert.equal(called, false);
});
