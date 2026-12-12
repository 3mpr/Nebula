import assert from "node:assert/strict";
import test from "node:test";
import {
    correctedContentType,
    correctedContentTypeForUrl,
    desiredContentTypeForPathname,
    isGenericContentType,
    pathnameExtension,
    targetPathnameFromUrl
} from "./webgl.ts";

test("wasm served as a generic type is corrected to application/wasm", () => {
    assert.equal(
        correctedContentType("/app/module.wasm", "application/octet-stream"),
        "application/wasm"
    );
    assert.equal(
        correctedContentType("/app/module.wasm", "text/plain; charset=utf-8"),
        "application/wasm"
    );
    assert.equal(
        correctedContentType("/app/MODULE.WASM", "Application/Octet-Stream"),
        "application/wasm"
    );
    assert.equal(correctedContentType("/app/module.wasm?v=2", ""), "application/wasm");
    assert.equal(correctedContentType("/app/module.wasm", null), "application/wasm");
    assert.equal(correctedContentType("/app/module.wasm", undefined), "application/wasm");
});

test("wasm already carrying application/wasm is left untouched", () => {
    assert.equal(correctedContentType("/app/module.wasm", "application/wasm"), null);
    assert.equal(correctedContentType("/app/module.wasm", "application/wasm; charset=utf-8"), null);
});

test("specific non-generic types are never overridden", () => {
    // A real (even wrong) specific type passes through, mirroring sw.js:
    // only missing/generic types are rescued.
    assert.equal(correctedContentType("/app/module.wasm", "application/json"), null);
    assert.equal(correctedContentType("/app/module.wasm", "text/html; charset=utf-8"), null);
    assert.equal(correctedContentType("/app/style.css", "text/html"), null);
});

test("js/css corrections mirror the existing SW withCorrectedMime behavior", () => {
    assert.equal(correctedContentType("/a/b.js", "text/plain"), "text/javascript; charset=utf-8");
    assert.equal(
        correctedContentType("/a/b.mjs", "application/octet-stream"),
        "text/javascript; charset=utf-8"
    );
    assert.equal(correctedContentType("/a/b.js", "application/javascript"), null);
    assert.equal(correctedContentType("/a/b.js", "text/javascript; charset=utf-8"), null);
    assert.equal(correctedContentType("/a/b.css", ""), "text/css; charset=utf-8");
    assert.equal(correctedContentType("/a/b.css", "text/css"), null);
});

test("unlisted extensions are never corrected", () => {
    assert.equal(correctedContentType("/img/tile.png", "application/octet-stream"), null);
    assert.equal(correctedContentType("/data/tiles.pbf", "application/octet-stream"), null);
    assert.equal(correctedContentType("/no-extension", "text/plain"), null);
    assert.equal(desiredContentTypeForPathname("/x/y.txt"), null);
    assert.equal(desiredContentTypeForPathname("/x/y.WASM"), "application/wasm");
});

test("isGenericContentType matches the SW generic-type set", () => {
    assert.equal(isGenericContentType(null), true);
    assert.equal(isGenericContentType(undefined), true);
    assert.equal(isGenericContentType(""), true);
    assert.equal(isGenericContentType("text/plain"), true);
    assert.equal(isGenericContentType("application/octet-stream"), true);
    assert.equal(isGenericContentType("application/wasm"), false);
    assert.equal(isGenericContentType("text/html"), false);
});

test("pathnameExtension strips query/fragment and lowercases", () => {
    assert.equal(pathnameExtension("/a/b.WASM?v=1#frag"), ".wasm");
    assert.equal(pathnameExtension("/a/b"), "");
    assert.equal(pathnameExtension(""), "");
    assert.equal(pathnameExtension(null), "");
});

test("targetPathnameFromUrl unwraps Scramjet-encoded proxy segments", () => {
    const target = "https://cdn.example.com/wasm/module.wasm?v=2";
    const proxied = `https://proxy.example/study/science/abc/def/${encodeURIComponent(target)}`;
    assert.equal(targetPathnameFromUrl(proxied), "/wasm/module.wasm");
    assert.equal(targetPathnameFromUrl(target), "/wasm/module.wasm");
    assert.equal(targetPathnameFromUrl("https://cdn.example.com/a/b.js?x=1"), "/a/b.js");
    assert.equal(targetPathnameFromUrl(""), "");
    assert.equal(targetPathnameFromUrl("not a url at all?x=1"), "not a url at all");
});

test("correctedContentTypeForUrl works on proxied wasm URLs carrying a query", () => {
    const target = "https://cdn.example.com/wasm/module.wasm?v=2";
    const proxied = `https://proxy.example/study/science/abc/def/${encodeURIComponent(target)}`;
    assert.equal(
        correctedContentTypeForUrl(proxied, "application/octet-stream"),
        "application/wasm"
    );
    assert.equal(correctedContentTypeForUrl(proxied, "application/wasm"), null);
    assert.equal(
        correctedContentTypeForUrl("https://unpkg.com/three/build/three.module.js", "text/plain"),
        "text/javascript; charset=utf-8"
    );
});

test("helpers never throw on malformed input", () => {
    assert.equal(correctedContentType("", "text/plain"), null);
    assert.equal(correctedContentTypeForUrl("%zz%zz", "text/plain"), null);
    assert.equal(correctedContentTypeForUrl(null, null), null);
});
