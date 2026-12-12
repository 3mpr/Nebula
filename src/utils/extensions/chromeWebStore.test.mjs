import assert from "node:assert/strict";
import { test } from "node:test";
import {
    buildCrxDownloadUrl,
    extractChromeExtensionId,
    fetchCrxFromChromeWebStore,
    installExtensionFromChromeWebStore
} from "./chromeWebStore.ts";
import { ExtensionError } from "./errors.ts";

const ID = "abcdefghijklmnopabcdefghijklmnop"; // 32 chars, all a-p
const encoder = new TextEncoder();

assert.equal(ID.length, 32);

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

// --- Minimal stored-method ZIP + CRX3 fixture builder -------------------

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
        cv.setUint32(38, 0, true);
        cv.setUint32(42, offset, true);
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

// --- Fake fetch / store helpers ------------------------------------------

function fakeResponse(body, status = 200) {
    const bytes = typeof body === "string" ? encode(body) : body;
    return {
        ok: status >= 200 && status < 300,
        status,
        arrayBuffer: async () =>
            bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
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

function directOnlyFetch(crxBytes, calls) {
    return async (url) => {
        calls.push(String(url));
        if (String(url).includes("/api/cws/crx")) {
            throw new Error("server endpoint must not be called");
        }
        return fakeResponse(crxBytes);
    };
}

function happyManifest(overrides = {}) {
    return JSON.stringify({
        manifest_version: 3,
        name: "Test Ext",
        version: "1.2.3",
        description: "A test extension",
        background: { service_worker: "sw.js" },
        content_scripts: [{ matches: ["https://example.com/*"], js: ["content.js"] }],
        ...overrides
    });
}

function happyCrx() {
    return buildCrx3([
        { name: "manifest.json", data: happyManifest() },
        { name: "sw.js", data: 'console.log("sw");' },
        { name: "content.js", data: 'console.log("content");' }
    ]);
}

// --- extractChromeExtensionId --------------------------------------------

test("extract: new-store URL with slug + id", () => {
    assert.equal(
        extractChromeExtensionId(`https://chromewebstore.google.com/detail/my-extension/${ID}`),
        ID
    );
});

test("extract: new-store URL with only id segment", () => {
    assert.equal(extractChromeExtensionId(`https://chromewebstore.google.com/detail/${ID}`), ID);
});

test("extract: legacy chrome.google.com URL with slug + id", () => {
    assert.equal(
        extractChromeExtensionId(`https://chrome.google.com/webstore/detail/my-extension/${ID}`),
        ID
    );
    assert.equal(extractChromeExtensionId(`https://chrome.google.com/webstore/detail/${ID}`), ID);
});

test("extract: bare uppercase id is lowercased", () => {
    assert.equal(extractChromeExtensionId(ID.toUpperCase()), ID);
});

test("extract: ?id= query param on store hosts", () => {
    assert.equal(
        extractChromeExtensionId(`https://chromewebstore.google.com/detail/my-extension?id=${ID}`),
        ID
    );
    assert.equal(
        extractChromeExtensionId(
            `https://chrome.google.com/webstore/detail/foo?hl=en&id=${ID.toUpperCase()}`
        ),
        ID
    );
});

test("extract: schemeless store URL is accepted", () => {
    assert.equal(extractChromeExtensionId(`chromewebstore.google.com/detail/foo/${ID}`), ID);
});

test("extract: invalid host -> null", () => {
    assert.equal(extractChromeExtensionId(`https://example.com/detail/foo/${ID}`), null);
    assert.equal(
        extractChromeExtensionId(`https://chromewebstore.google.com.evil.com/detail/foo/${ID}`),
        null
    );
});

test("extract: short / invalid id -> null", () => {
    assert.equal(extractChromeExtensionId("abc123"), null);
    assert.equal(
        extractChromeExtensionId(`https://chromewebstore.google.com/detail/foo/abc`),
        null
    );
    assert.equal(
        extractChromeExtensionId(`https://chromewebstore.google.com/detail/foo/${"z".repeat(32)}`),
        null
    );
});

test("extract: non-string input -> null", () => {
    assert.equal(extractChromeExtensionId(null), null);
    assert.equal(extractChromeExtensionId(undefined), null);
    assert.equal(extractChromeExtensionId(42), null);
    assert.equal(extractChromeExtensionId({}), null);
    assert.equal(extractChromeExtensionId([ID]), null);
});

test("extract: trims surrounding whitespace", () => {
    assert.equal(extractChromeExtensionId(`  ${ID}  `), ID);
    assert.equal(
        extractChromeExtensionId(`\n https://chromewebstore.google.com/detail/foo/${ID} \t`),
        ID
    );
});

// --- buildCrxDownloadUrl ---------------------------------------------------

test("buildCrxDownloadUrl: contains redirect, version, crx3 and encoded x param", () => {
    const url = buildCrxDownloadUrl(ID);
    assert.ok(url.startsWith("https://clients2.google.com/service/update2/crx?"));
    assert.match(url, /response=redirect/);
    assert.match(url, /prodversion=131\.0\.6778\.86/);
    assert.match(url, /acceptformat=crx3/);
    assert.ok(url.includes(`x=id%3D${ID}%26installsource%3Dondemand%26uc`));

    const custom = buildCrxDownloadUrl(ID, "140.0.0.0");
    assert.match(custom, /prodversion=140\.0\.0\.0/);
});

// --- fetchCrxFromChromeWebStore --------------------------------------------

test("fetch: server ok wins and direct is not called", async () => {
    const serverBytes = stubCrxBytes("-from-server");
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(String(url));
        if (String(url).includes("/api/cws/crx")) return fakeResponse(serverBytes);
        throw new Error("direct must not be called");
    };
    const result = await fetchCrxFromChromeWebStore(ID, {
        fetchImpl,
        serverBaseUrl: "https://server.test"
    });
    assert.equal(result.source, "server");
    assert.deepEqual(result.bytes, serverBytes);
    assert.deepEqual(calls, [`https://server.test/api/cws/crx?id=${ID}`]);
});

test("fetch: server 404 falls through to direct", async () => {
    const directBytes = stubCrxBytes("-from-direct");
    const fetchImpl = async (url) => {
        if (String(url).includes("/api/cws/crx")) return fakeResponse("nope", 404);
        if (String(url).includes("clients2.google.com")) return fakeResponse(directBytes);
        throw new Error(`unexpected url ${url}`);
    };
    const result = await fetchCrxFromChromeWebStore(ID, {
        fetchImpl,
        serverBaseUrl: "https://server.test"
    });
    assert.equal(result.source, "direct");
    assert.deepEqual(result.bytes, directBytes);
});

test("fetch: both server and direct fail -> error mentions both reasons", async () => {
    const fetchImpl = async (url) => {
        if (String(url).includes("/api/cws/crx")) throw new Error("server boom");
        throw new Error("direct boom");
    };
    await assert.rejects(
        fetchCrxFromChromeWebStore(ID, { fetchImpl, serverBaseUrl: "https://server.test" }),
        (error) => {
            assert.match(error.message, /server boom/);
            assert.match(error.message, /direct boom/);
            assert.ok(error.message.length <= 300);
            return true;
        }
    );
});

test("fetch: bad magic from server falls through to direct", async () => {
    const directBytes = stubCrxBytes("-good");
    const fetchImpl = async (url) => {
        if (String(url).includes("/api/cws/crx")) return fakeResponse("NOPE-not-a-crx");
        return fakeResponse(directBytes);
    };
    const result = await fetchCrxFromChromeWebStore(ID, {
        fetchImpl,
        serverBaseUrl: "https://server.test"
    });
    assert.equal(result.source, "direct");
    assert.deepEqual(result.bytes, directBytes);
});

test("fetch: oversize response exceeding maxBytes throws", async () => {
    const big = stubCrxBytes("-this-is-larger-than-the-limit");
    const fetchImpl = async () => fakeResponse(big);
    await assert.rejects(
        fetchCrxFromChromeWebStore(ID, { fetchImpl, serverBaseUrl: null, maxBytes: 8 }),
        /too large/
    );
});

test("fetch: invalid id throws ExtensionError and does not fetch", async () => {
    let called = false;
    const fetchImpl = async () => {
        called = true;
        return fakeResponse(stubCrxBytes());
    };
    await assert.rejects(fetchCrxFromChromeWebStore("too-short", { fetchImpl }), (error) => {
        assert.ok(error instanceof ExtensionError, `expected ExtensionError, got ${error}`);
        assert.equal(error.code, "invalid-manifest");
        assert.match(error.message, /Invalid Chrome Web Store extension ID\./);
        return true;
    });
    assert.equal(called, false);
});

// --- installExtensionFromChromeWebStore ------------------------------------

test("install: CRX3 via direct fetch installs under the CWS id", async () => {
    const { store, state } = createFakeStore();
    const calls = [];
    const result = await installExtensionFromChromeWebStore(
        `https://chromewebstore.google.com/detail/test-ext/${ID}`,
        {
            fetchImpl: directOnlyFetch(happyCrx(), calls),
            serverBaseUrl: null,
            now: () => 1000,
            store
        }
    );
    assert.equal(result.id, ID);
    assert.equal(result.name, "Test Ext");
    assert.equal(result.version, "1.2.3");
    assert.equal(result.updated, false);
    assert.equal(result.fileCount, 3);
    assert.deepEqual(result.warnings, []);
    // Stored under the CWS id (not a manifest-key-derived id).
    assert.equal(state.saved.id, ID);
    assert.equal(state.saved.enabled, true);
    assert.equal(state.saved.createdAt, 1000);
    assert.equal(state.saved.updatedAt, 1000);
    assert.equal(state.saved.manifestVersion, 3);
    assert.deepEqual([...state.savedFiles.keys()].sort(), ["content.js", "manifest.json", "sw.js"]);
    assert.deepEqual(state.enabledCalls, [[ID, true]]);
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes("clients2.google.com"));
});

test("install: reinstall preserves enabled=false, createdAt and grants; updated=true", async () => {
    const existing = {
        id: ID,
        name: "Old Name",
        version: "0.9.0",
        description: "old",
        manifest: { manifest_version: 3, name: "Old Name", version: "0.9.0" },
        manifestVersion: 3,
        enabled: false,
        createdAt: 111,
        updatedAt: 111,
        grantedPermissions: ["storage"],
        grantedHostPatterns: ["https://example.com/*"]
    };
    const { store, state } = createFakeStore(existing);
    const calls = [];
    const result = await installExtensionFromChromeWebStore(ID, {
        fetchImpl: directOnlyFetch(happyCrx(), calls),
        serverBaseUrl: null,
        now: () => 222,
        store
    });
    assert.equal(result.updated, true);
    assert.equal(result.id, ID);
    assert.equal(state.saved.enabled, false);
    assert.equal(state.saved.createdAt, 111);
    assert.equal(state.saved.updatedAt, 222);
    assert.deepEqual(state.saved.grantedPermissions, ["storage"]);
    assert.deepEqual(state.saved.grantedHostPatterns, ["https://example.com/*"]);
    assert.deepEqual(state.enabledCalls, [[ID, false]]);
});

test("install: traversal entry in CRX rejects", async () => {
    const crx = buildCrx3([
        { name: "manifest.json", data: happyManifest() },
        { name: "sw.js", data: "x" },
        { name: "content.js", data: "x" },
        { name: "../evil.js", data: "evil" }
    ]);
    const { store } = createFakeStore();
    await assert.rejects(
        installExtensionFromChromeWebStore(ID, {
            fetchImpl: directOnlyFetch(crx, []),
            serverBaseUrl: null,
            store
        })
    );
});

test("install: missing background service worker rejects with missing-file", async () => {
    const crx = buildCrx3([
        {
            name: "manifest.json",
            data: happyManifest({ background: { service_worker: "missing-sw.js" } })
        },
        { name: "content.js", data: "x" }
    ]);
    const { store } = createFakeStore();
    await assert.rejects(
        installExtensionFromChromeWebStore(ID, {
            fetchImpl: directOnlyFetch(crx, []),
            serverBaseUrl: null,
            store
        }),
        (error) => {
            assert.ok(error instanceof ExtensionError, `expected ExtensionError, got ${error}`);
            assert.equal(error.code, "missing-file");
            assert.equal(error.field, "background.service_worker");
            assert.match(error.message, /missing-sw\.js/);
            return true;
        }
    );
});

test("install: invalid input (no id) rejects and does not fetch", async () => {
    const calls = [];
    const { store } = createFakeStore();
    await assert.rejects(
        installExtensionFromChromeWebStore("https://example.com/some/page", {
            fetchImpl: directOnlyFetch(happyCrx(), calls),
            serverBaseUrl: null,
            store
        }),
        (error) => {
            assert.ok(error instanceof ExtensionError, `expected ExtensionError, got ${error}`);
            assert.equal(error.code, "invalid-manifest");
            assert.match(
                error.message,
                /Paste a Chrome Web Store link or a 32-character extension ID\./
            );
            return true;
        }
    );
    assert.equal(calls.length, 0);
});
