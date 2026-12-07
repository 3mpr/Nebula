import assert from "node:assert/strict";
import test from "node:test";
import { readBrowserData, resolveAddress, savedPages, webUrl } from "./browserData.ts";

test("addresses default to HTTPS and searches are encoded", () => {
    const template = "https://duckduckgo.com/?q=%s";
    assert.equal(resolveAddress(" example.com/path ", template), "https://example.com/path");
    assert.equal(resolveAddress("localhost:8080", template), "https://localhost:8080/");
    assert.equal(resolveAddress("http://example.com", template), "http://example.com/");
    assert.equal(resolveAddress("cats & dogs", template), "https://duckduckgo.com/?q=cats%20%26%20dogs");
    assert.equal(resolveAddress("site:example.com", template), "https://duckduckgo.com/?q=site%3Aexample.com");
    for (const value of ["", "javascript:alert(1)", "data:text/html,hello", "file:///etc/passwd", "ftp://example.com", "https://u:p@example.com"]) {
        assert.throws(() => resolveAddress(value, template));
    }
});

test("saved pages are bounded, deduplicated, and cannot contain executable URLs", () => {
    assert.equal(webUrl("javascript:alert(1)"), null);
    assert.deepEqual(savedPages([
        { url: "https://example.com", title: "Example", visitedAt: 1 },
        { url: "https://example.com/", title: "Duplicate" },
        { url: "data:text/html,test" },
        { url: "https://two.example", title: "x".repeat(300), visitedAt: Infinity },
        { url: "https://three.example" },
    ], 2), [
        { url: "https://example.com/", title: "Example", visitedAt: 1 },
        { url: "https://two.example/", title: "x".repeat(200), visitedAt: 0 },
    ]);
});

test("visit persistence is opt-in and malformed/unknown formats are ignored", () => {
    for (const raw of ["bad JSON", "null", '{"version":2}']) {
        assert.deepEqual(readBrowserData(raw), { version: 1, saveVisits: false, bookmarks: [], history: [], session: [] });
    }
    const page = { url: "https://example.com/", title: "Example", visitedAt: 1 };
    const raw = { version: 1, bookmarks: [page], history: [page], session: [page] };
    assert.deepEqual(readBrowserData(JSON.stringify(raw)).history, []);
    assert.deepEqual(readBrowserData(JSON.stringify(raw)).session, []);
    assert.deepEqual(readBrowserData(JSON.stringify(raw)).bookmarks, [page]);
    assert.deepEqual(readBrowserData(JSON.stringify({ ...raw, saveVisits: true })).session, [page]);
});
