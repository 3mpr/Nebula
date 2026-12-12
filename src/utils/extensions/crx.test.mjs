import assert from "node:assert/strict";
import test from "node:test";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const {
    CrxError,
    defaultInflate,
    detectExtensionPackageKind,
    parseCrxHeader,
    unzipCrx,
    unzipExtensionPackage,
    unzipZipArchive
} = await import("./crx.ts");

const encoder = new TextEncoder();

function textBytes(value) {
    return Uint8Array.from(encoder.encode(value));
}

function concatBytes(parts) {
    let total = 0;
    for (const part of parts) total += part.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
}

/**
 * Builds a minimal ZIP archive (local headers + central directory + EOCD)
 * by hand. Entries: { name, data (string | Uint8Array), method?, flags? }.
 * Method 8 data is deflated with zlib; any other method stores raw bytes
 * (which is enough for the unsupported-method case, rejected pre-inflate).
 */
function makeZip(entries, opts = {}) {
    const localParts = [];
    const centralParts = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBytes = textBytes(entry.name);
        const raw =
            typeof entry.data === "string" ? textBytes(entry.data) : Uint8Array.from(entry.data);
        const method = entry.method ?? 0;
        const flags = entry.flags ?? 0;
        const compressed = method === 8 ? Uint8Array.from(deflateRawSync(raw)) : raw;

        const local = new Uint8Array(30);
        const lv = new DataView(local.buffer);
        lv.setUint32(0, 0x04034b50, true);
        lv.setUint16(4, 20, true);
        lv.setUint16(6, flags, true);
        lv.setUint16(8, method, true);
        lv.setUint32(14, 0, true);
        lv.setUint32(18, compressed.length, true);
        lv.setUint32(22, raw.length, true);
        lv.setUint16(26, nameBytes.length, true);
        lv.setUint16(28, 0, true);
        localParts.push(local, nameBytes, compressed);

        const central = new Uint8Array(46);
        const cv = new DataView(central.buffer);
        cv.setUint32(0, 0x02014b50, true);
        cv.setUint16(4, 20, true);
        cv.setUint16(6, 20, true);
        cv.setUint16(8, flags, true);
        cv.setUint16(10, method, true);
        cv.setUint32(16, 0, true);
        cv.setUint32(20, compressed.length, true);
        cv.setUint32(24, raw.length, true);
        cv.setUint16(28, nameBytes.length, true);
        cv.setUint16(30, 0, true);
        cv.setUint16(32, 0, true);
        cv.setUint32(42, offset, true);
        centralParts.push(central, nameBytes);

        offset += 30 + nameBytes.length + compressed.length;
    }

    const centralDirOffset = offset;
    let centralDirSize = 0;
    for (const part of centralParts) centralDirSize += part.length;

    const comment =
        opts.comment === undefined
            ? new Uint8Array(0)
            : typeof opts.comment === "string"
              ? textBytes(opts.comment)
              : Uint8Array.from(opts.comment);

    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(4, 0, true);
    ev.setUint16(6, 0, true);
    ev.setUint16(8, entries.length, true);
    ev.setUint16(10, entries.length, true);
    ev.setUint32(12, centralDirSize, true);
    ev.setUint32(16, centralDirOffset, true);
    ev.setUint16(20, comment.length, true);

    return concatBytes([...localParts, ...centralParts, eocd, comment]);
}

/** version 3: 4 dummy header bytes. version 2: 5-byte key + 7-byte signature. */
function wrapCrx(zip, version = 3) {
    if (version === 3) {
        const header = new Uint8Array(16);
        header.set(textBytes("Cr24"), 0);
        const view = new DataView(header.buffer);
        view.setUint32(4, 3, true);
        view.setUint32(8, 4, true);
        header.set([0xde, 0xad, 0xbe, 0xef], 12);
        return concatBytes([header, zip]);
    }
    const header = new Uint8Array(28);
    header.set(textBytes("Cr24"), 0);
    const view = new DataView(header.buffer);
    view.setUint32(4, 2, true);
    view.setUint32(8, 5, true);
    view.setUint32(12, 7, true);
    for (let i = 16; i < header.length; i += 1) header[i] = i;
    return concatBytes([header, zip]);
}

const nodeInflate = async (data) => inflateRawSync(data);

async function assertCrxRejects(promise, code, messagePattern) {
    await assert.rejects(promise, (error) => {
        assert.ok(
            error instanceof CrxError,
            `expected CrxError, got ${error && error.constructor && error.constructor.name}: ${error && error.message}`
        );
        assert.equal(error.code, code);
        if (messagePattern) assert.match(error.message, messagePattern);
        return true;
    });
}

test("v3 stored round-trip including nested paths", async () => {
    const zip = makeZip([
        { name: "manifest.json", data: '{"name":"demo"}' },
        { name: "js/background.js", data: "console.log(1);" },
        { name: "icons/icon.png", data: new Uint8Array([0, 1, 2, 250, 255]) }
    ]);
    const crx = wrapCrx(zip, 3);

    assert.deepEqual(parseCrxHeader(crx), {
        version: 3,
        zipOffset: 16,
        headerLength: 16
    });

    const entries = await unzipCrx(crx);
    assert.deepEqual(
        entries.map((entry) => entry.name),
        ["manifest.json", "js/background.js", "icons/icon.png"]
    );
    assert.deepEqual(entries[0].data, textBytes('{"name":"demo"}'));
    assert.deepEqual(entries[1].data, textBytes("console.log(1);"));
    assert.deepEqual(entries[2].data, new Uint8Array([0, 1, 2, 250, 255]));
});

test("v2 header offset points past key and signature", async () => {
    const zip = makeZip([{ name: "hello.txt", data: "hello crx2" }]);
    const crx = wrapCrx(zip, 2);

    assert.deepEqual(parseCrxHeader(crx), {
        version: 2,
        zipOffset: 28,
        headerLength: 28
    });

    const entries = await unzipCrx(crx);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, "hello.txt");
    assert.deepEqual(entries[0].data, textBytes("hello crx2"));
});

test("deflate (method 8) entry inflates via injected inflate", async () => {
    const body = `deflate me: ${"abc123 ".repeat(40)}`;
    const zip = makeZip([
        { name: "lib/big.txt", data: body, method: 8 },
        { name: "small.txt", data: "stored alongside" }
    ]);
    const entries = await unzipCrx(wrapCrx(zip, 3), { inflate: nodeInflate });

    assert.deepEqual(
        entries.map((entry) => entry.name),
        ["lib/big.txt", "small.txt"]
    );
    assert.deepEqual(entries[0].data, textBytes(body));
    assert.deepEqual(entries[1].data, textBytes("stored alongside"));
});

test('directory entries are skipped and "./" / empty / "." segments normalize', async () => {
    const zip = makeZip([
        { name: "js/", data: "" },
        { name: "./", data: "" },
        { name: "js/background.js", data: "bg" },
        { name: "./a/b.txt", data: "ab" },
        { name: "a//c.txt", data: "ac" },
        { name: "a/./d.txt", data: "ad" },
        { name: "win\\path\\file.txt", data: "win" },
        { name: "", data: "" },
        { name: ".", data: "" }
    ]);
    const entries = await unzipCrx(wrapCrx(zip, 3));

    assert.deepEqual(
        entries.map((entry) => entry.name),
        ["js/background.js", "a/b.txt", "a/c.txt", "a/d.txt", "win/path/file.txt"]
    );
    assert.deepEqual(
        entries.map((entry) => new TextDecoder().decode(entry.data)),
        ["bg", "ab", "ac", "ad", "win"]
    );
});

test("traversal, absolute, drive-letter and NUL paths are rejected", async () => {
    const badNames = [
        "../evil.txt",
        "a/../../evil.txt",
        "a/b/../c.txt",
        "/etc/passwd",
        "\\evil.txt",
        "C:/evil.txt",
        "C:\\evil.txt",
        `a${String.fromCharCode(0)}b.txt`
    ];
    for (const name of badNames) {
        const crx = wrapCrx(makeZip([{ name, data: "x" }]), 3);
        await assertCrxRejects(unzipCrx(crx), "invalid-crx", /unsafe entry path/);
    }
});

test("duplicate normalized names throw duplicate-entry", async () => {
    const crx = wrapCrx(
        makeZip([
            { name: "a/b.txt", data: "one" },
            { name: "./a/b.txt", data: "two" }
        ]),
        3
    );
    await assertCrxRejects(unzipCrx(crx), "duplicate-entry", /duplicate entry: a\/b\.txt/);
});

test("bad magic and unsupported version throw invalid-crx", async () => {
    const bad = concatBytes([textBytes("NOPE"), new Uint8Array(32)]);
    assert.throws(
        () => parseCrxHeader(bad),
        (error) => error instanceof CrxError && error.code === "invalid-crx"
    );
    await assertCrxRejects(unzipCrx(bad), "invalid-crx", /magic/);

    const v9 = new Uint8Array(16);
    v9.set(textBytes("Cr24"), 0);
    new DataView(v9.buffer).setUint32(4, 9, true);
    assert.throws(
        () => parseCrxHeader(v9),
        (error) => error instanceof CrxError && error.code === "invalid-crx"
    );

    // Magic + version only: truncated CRX3 header.
    const truncatedHeader = concatBytes([textBytes("Cr24"), new Uint8Array(4)]);
    new DataView(truncatedHeader.buffer).setUint32(4, 3, true);
    assert.throws(
        () => parseCrxHeader(truncatedHeader),
        (error) => error instanceof CrxError && error.code === "invalid-crx"
    );
});

test("truncated zip throws CrxError, never a RangeError", async () => {
    const crx = wrapCrx(
        makeZip([
            { name: "a.txt", data: "aaaaaaaaaaaaaaaaaaaa" },
            { name: "b.txt", data: "bbbbbbbbbbbbbbbbbbbb" }
        ]),
        3
    );
    const truncated = [
        crx.slice(0, crx.length - 10),
        crx.slice(0, 20),
        crx.slice(0, crx.length - 22)
    ];
    for (const bytes of truncated) {
        await assert.rejects(unzipCrx(bytes), (error) => {
            assert.ok(error instanceof CrxError, `expected CrxError, got ${error}`);
            assert.ok(!(error instanceof RangeError));
            assert.equal(error.code, "invalid-crx");
            return true;
        });
    }
});

test("unsupported compression method throws unsupported-zip", async () => {
    const crx = wrapCrx(makeZip([{ name: "a.txt", data: "raw bytes", method: 99 }]), 3);
    await assertCrxRejects(
        unzipCrx(crx, { inflate: nodeInflate }),
        "unsupported-zip",
        /compression method 99/
    );
});

test("caps: entry-too-large, cumulative too-large, too-many-entries", async () => {
    const single = wrapCrx(makeZip([{ name: "ten.txt", data: "0123456789" }]), 3);
    await assertCrxRejects(unzipCrx(single, { maxEntryBytes: 4 }), "entry-too-large", /ten\.txt/);

    const pair = wrapCrx(
        makeZip([
            { name: "one.txt", data: "123456" },
            { name: "two.txt", data: "123456" }
        ]),
        3
    );
    await assertCrxRejects(unzipCrx(pair, { maxTotalBytes: 10 }), "entry-too-large");
    await assertCrxRejects(unzipCrx(pair, { maxEntries: 1 }), "too-many-entries");
});

test("EOCD with a trailing comment still parses", async () => {
    const zip = makeZip([{ name: "a.txt", data: "with comment" }], {
        comment: "trailing zip comment here"
    });
    const entries = await unzipCrx(wrapCrx(zip, 3));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].name, "a.txt");
    assert.deepEqual(entries[0].data, textBytes("with comment"));
});

test("encrypted entries throw unsupported-zip", async () => {
    const crx = wrapCrx(makeZip([{ name: "secret.txt", data: "nope", flags: 0x0001 }]), 3);
    await assertCrxRejects(unzipCrx(crx), "unsupported-zip", /encrypted/);
});

test("inflate failures are wrapped; size mismatches are invalid-crx", async () => {
    const zip = makeZip([{ name: "a.txt", data: "hello hello hello", method: 8 }]);
    const crx = wrapCrx(zip, 3);

    await assertCrxRejects(
        unzipCrx(crx, {
            inflate: async () => {
                throw new Error("boom");
            }
        }),
        "unsupported-zip",
        /failed to inflate entry a\.txt: boom/
    );

    await assertCrxRejects(
        unzipCrx(crx, { inflate: async () => new Uint8Array(1) }),
        "invalid-crx",
        /size mismatch/
    );
});

test("empty zip returns no entries", async () => {
    assert.deepEqual(await unzipCrx(wrapCrx(makeZip([]), 3)), []);
});

test("defaultInflate uses DecompressionStream when available, else unsupported-zip", async () => {
    const original = globalThis.DecompressionStream;
    try {
        globalThis.DecompressionStream = undefined;
        await assertCrxRejects(
            defaultInflate(textBytes("x")),
            "unsupported-zip",
            /no inflate implementation available/
        );
    } finally {
        if (original === undefined) delete globalThis.DecompressionStream;
        else globalThis.DecompressionStream = original;
    }

    if (typeof globalThis.DecompressionStream === "function") {
        const compressed = Uint8Array.from(deflateRawSync(textBytes("streamed inflate body")));
        assert.deepEqual(await defaultInflate(compressed), textBytes("streamed inflate body"));
    }
});

test("plain zip stored+deflate round-trip via unzipZipArchive", async () => {
    const body = `plain deflate: ${"xyz789 ".repeat(40)}`;
    const zip = makeZip([
        { name: "manifest.json", data: '{"name":"plain"}' },
        { name: "lib/big.txt", data: body, method: 8 },
        { name: "icons/icon.png", data: new Uint8Array([0, 1, 2, 250, 255]) }
    ]);

    const entries = await unzipZipArchive(zip, { inflate: nodeInflate });
    assert.deepEqual(
        entries.map((entry) => entry.name),
        ["manifest.json", "lib/big.txt", "icons/icon.png"]
    );
    assert.deepEqual(entries[0].data, textBytes('{"name":"plain"}'));
    assert.deepEqual(entries[1].data, textBytes(body));
    assert.deepEqual(entries[2].data, new Uint8Array([0, 1, 2, 250, 255]));
});

test("plain zip stored+deflate round-trip via unzipExtensionPackage", async () => {
    const body = `dispatched deflate: ${"qwe456 ".repeat(30)}`;
    const zip = makeZip([
        { name: "hello.txt", data: "hello plain zip" },
        { name: "lib/big.txt", data: body, method: 8 }
    ]);

    const entries = await unzipExtensionPackage(zip, { inflate: nodeInflate });
    assert.deepEqual(
        entries.map((entry) => entry.name),
        ["hello.txt", "lib/big.txt"]
    );
    assert.deepEqual(entries[0].data, textBytes("hello plain zip"));
    assert.deepEqual(entries[1].data, textBytes(body));
});

test("detectExtensionPackageKind identifies crx, zip, empty zip, and garbage", () => {
    const zip = makeZip([{ name: "a.txt", data: "a" }]);
    const emptyZip = makeZip([]);

    assert.equal(detectExtensionPackageKind(zip), "zip");
    assert.equal(detectExtensionPackageKind(wrapCrx(zip, 3)), "crx");
    assert.equal(detectExtensionPackageKind(wrapCrx(zip, 2)), "crx");

    // Empty zip is EOCD only: PK\x05\x06 ...
    assert.deepEqual(Array.from(emptyZip.subarray(0, 4)), [0x50, 0x4b, 0x05, 0x06]);
    assert.equal(detectExtensionPackageKind(emptyZip), "zip");

    assert.equal(detectExtensionPackageKind(textBytes("NOPEnot a package at all")), null);
    assert.equal(detectExtensionPackageKind(new Uint8Array(0)), null);
    assert.equal(detectExtensionPackageKind(new Uint8Array([0x50, 0x4b])), null);
    assert.equal(detectExtensionPackageKind(new Uint8Array([0x50, 0x4b, 0x03])), null);
    assert.doesNotThrow(() => detectExtensionPackageKind(null));
    assert.equal(detectExtensionPackageKind(null), null);
    assert.equal(detectExtensionPackageKind(undefined), null);
});

test("empty zip (EOCD only) yields no entries via zip and dispatch paths", async () => {
    const emptyZip = makeZip([]);
    assert.deepEqual(Array.from(emptyZip.subarray(0, 4)), [0x50, 0x4b, 0x05, 0x06]);
    assert.deepEqual(await unzipZipArchive(emptyZip), []);
    assert.deepEqual(await unzipExtensionPackage(emptyZip), []);
});

test("traversal entry in plain zip is rejected", async () => {
    const zip = makeZip([{ name: "../evil.txt", data: "x" }]);
    await assertCrxRejects(unzipZipArchive(zip), "invalid-crx", /unsafe entry path/);
    await assertCrxRejects(unzipExtensionPackage(zip), "invalid-crx", /unsafe entry path/);

    const nested = makeZip([{ name: "a/../../evil.txt", data: "x" }]);
    await assertCrxRejects(unzipZipArchive(nested), "invalid-crx", /unsafe entry path/);
});

test("CRX-wrapped archives still work via unzipExtensionPackage", async () => {
    const body = `crx dispatch deflate: ${"crx123 ".repeat(30)}`;
    const zip = makeZip([
        { name: "manifest.json", data: '{"name":"demo"}' },
        { name: "lib/big.txt", data: body, method: 8 }
    ]);

    for (const version of [3, 2]) {
        const crx = wrapCrx(zip, version);
        assert.equal(detectExtensionPackageKind(crx), "crx");
        const entries = await unzipExtensionPackage(crx, { inflate: nodeInflate });
        assert.deepEqual(
            entries.map((entry) => entry.name),
            ["manifest.json", "lib/big.txt"]
        );
        assert.deepEqual(entries[0].data, textBytes('{"name":"demo"}'));
        assert.deepEqual(entries[1].data, textBytes(body));
    }
});

test("unzipExtensionPackage rejects unknown kinds with invalid-crx", async () => {
    await assertCrxRejects(
        unzipExtensionPackage(textBytes("garbage garbage garbage")),
        "invalid-crx"
    );
    await assertCrxRejects(unzipExtensionPackage(new Uint8Array(0)), "invalid-crx");
});

test("plain zip caps are enforced like CRX", async () => {
    const zip = makeZip([
        { name: "one.txt", data: "123456" },
        { name: "two.txt", data: "123456" }
    ]);
    await assertCrxRejects(unzipZipArchive(zip, { maxEntries: 1 }), "too-many-entries");
    await assertCrxRejects(unzipZipArchive(zip, { maxEntryBytes: 4 }), "entry-too-large");
    await assertCrxRejects(unzipZipArchive(zip, { maxTotalBytes: 10 }), "entry-too-large");
    await assertCrxRejects(
        unzipExtensionPackage(zip, { maxEntries: 1 }),
        "too-many-entries"
    );
});
