import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
    elementPathSegment, filterNetworkEntries, flattenDomTree, formatConsoleArgs,
    formatDevDuration, parseConsoleEntries, parseNetworkEntries, parseStyleText,
    sanitizeDevText, searchElementSnapshots, serializeConsoleValue, summarizeNetwork,
} from "./devtools.ts";

test("serializeConsoleValue renders primitives like the console", () => {
    assert.equal(serializeConsoleValue("hi"), '"hi"');
    assert.equal(serializeConsoleValue(42), "42");
    assert.equal(serializeConsoleValue(null), "null");
    assert.equal(serializeConsoleValue(undefined), "undefined");
    assert.equal(serializeConsoleValue(true), "true");
    assert.equal(serializeConsoleValue(10n), "10n");
    assert.equal(serializeConsoleValue(Symbol("x")), "Symbol(x)");
    assert.equal(serializeConsoleValue(() => {}), "[Function anonymous]");
    assert.match(serializeConsoleValue(new Date("2026-01-01T00:00:00Z")), /^Date\(2026-01-01T00:00:00\.000Z\)$/);
    assert.equal(serializeConsoleValue(/ab+c/gi), "/ab+c/gi");
});

test("serializeConsoleValue handles errors, circular refs, depth and item caps", () => {
    const err = new Error("boom");
    assert.match(serializeConsoleValue(err), /^Error: boom/);
    const cyclic = { a: 1 };
    cyclic.self = cyclic;
    assert.match(serializeConsoleValue(cyclic), /\[Circular\]/);
    assert.equal(serializeConsoleValue({ a: { b: { c: { d: 1 } } } }, { maxDepth: 2 }), '{"a": {"b": {…}}}');
    const many = Array.from({ length: 30 }, (_, i) => i);
    const text = serializeConsoleValue(many, { maxItems: 5 });
    assert.ok(text.includes("…(25 more)"), text);
    const long = serializeConsoleValue("x".repeat(5000), { maxLength: 100 });
    assert.ok(long.length <= 101 && long.endsWith("…"), long.slice(-10));
    assert.equal(serializeConsoleValue(new Uint8Array([1, 2, 300 % 256]), { maxItems: 2 }), "Uint8Array[1, 2, …]");
});

test("formatConsoleArgs joins strings raw and values serialized", () => {
    assert.equal(formatConsoleArgs(["count:", 3, { ok: true }]), 'count: 3 {"ok": true}');
    assert.equal(formatConsoleArgs([]), "");
});

test("sanitizeDevText strips controls and caps", () => {
    assert.equal(sanitizeDevText("a\u0000b\tc\nd"), "ab\tc\nd");
    assert.ok(sanitizeDevText("x".repeat(100), 10).length === 11);
    assert.equal(sanitizeDevText(42), "");
});

test("parseConsoleEntries sanitizes levels, times and caps", () => {
    const entries = parseConsoleEntries([
        { level: "warn", text: "careful", time: 12.9 },
        { level: "nope", message: { x: 1 }, time: -5 },
        { text: "" },
        "junk",
        { level: "error", text: "bad", time: "now" },
    ]);
    assert.deepEqual(entries, [
        { level: "warn", text: "careful", time: 12 },
        { level: "log", text: '{"x": 1}', time: 0 },
        { level: "error", text: "bad", time: 0 },
    ]);
    assert.equal(parseConsoleEntries(null).length, 0);
    assert.equal(parseConsoleEntries([{ text: "a" }, { text: "b" }], 1).length, 1);
});

test("network entries sanitize, summarize and filter", () => {
    const entries = parseNetworkEntries([
        { url: "https://api.example.com/users", method: "post", status: 201, type: "Fetch", durationMs: 42.5, sizeBytes: 100, time: 1000 },
        { url: "/study/science/abc123?q=1", status: 404, type: "fetch", durationMs: 9, time: 1001 },
        { url: "javascript:alert(1)", status: 200 },
        { url: "https://user:pass@example.com/", status: 200 },
        { url: "data:text/plain,hi" },
        { url: "https://cdn.example.com/app.js", type: "script", time: 1002 },
        "junk",
    ]);
    assert.equal(entries.length, 3);
    assert.deepEqual(entries[0], {
        url: "https://api.example.com/users", method: "POST", status: 201, type: "fetch",
        durationMs: 42.5, sizeBytes: 100, time: 1000,
    });
    assert.equal(entries[1].url, "/study/science/abc123?q=1");
    assert.equal(entries[2].status, null);
    assert.equal(entries[2].method, "GET");
    const summary = summarizeNetwork(entries);
    assert.equal(summary.total, 3);
    assert.equal(summary.errors, 1);
    assert.equal(summary.pending, 1);
    assert.equal(summary.byType.fetch, 2);
    assert.equal(filterNetworkEntries(entries, "USERS").length, 1);
    assert.equal(filterNetworkEntries(entries, "", "script").length, 1);
    assert.equal(filterNetworkEntries(entries, "404").length, 1);
});

test("formatDevDuration", () => {
    assert.equal(formatDevDuration(null), "—");
    assert.equal(formatDevDuration(-1), "—");
    assert.equal(formatDevDuration(12.4), "12 ms");
    assert.equal(formatDevDuration(1500), "1.5 s");
});

test("elementPathSegment", () => {
    assert.equal(elementPathSegment("DIV", "app", ["card", "big"]), "div#app.card.big");
    assert.equal(elementPathSegment("span", "", []), "span");
    assert.equal(elementPathSegment("div", "has space", ["ok"]), "div.ok", "whitespace id dropped");
    assert.equal(elementPathSegment("!!!", null, []), "element");
});

test("flattenDomTree walks a real jsdom tree in document order", () => {
    const dom = new JSDOM(`<!doctype html><body><div id="app" class="card big" data-x="1">Hello <span class="k">World</span><p>Para</p></div></body>`);
    const snapshots = flattenDomTree(dom.window.document.documentElement);
    const tags = snapshots.map((node) => node.tag);
    assert.deepEqual(tags.slice(0, 4), ["html", "head", "body", "div"]);
    const div = snapshots.find((node) => node.tag === "div");
    assert.equal(div.id, "app");
    assert.deepEqual(div.classes, ["card", "big"]);
    assert.ok(div.path.startsWith("html > body > div#app.card.big"), div.path);
    assert.equal(div.text, "Hello");
    assert.equal(div.childCount, 2);
    assert.ok(div.attributes.some((attr) => attr.name === "data-x" && attr.value === "1"));
    const span = snapshots.find((node) => node.tag === "span");
    assert.equal(span.depth, div.depth + 1);
    assert.equal(span.text, "World");
    // Caps.
    assert.equal(flattenDomTree(dom.window.document.documentElement, { maxNodes: 2 }).length, 2);
    assert.ok(flattenDomTree(dom.window.document.documentElement, { maxDepth: 1 }).every((node) => node.depth <= 1));
    assert.deepEqual(flattenDomTree(null), []);
    assert.deepEqual(flattenDomTree("nope"), []);
});

test("flattenDomTree folds text nodes and skips non-elements", () => {
    const snapshots = flattenDomTree({
        tagName: "DIV",
        nodeType: 1,
        childNodes: {
            length: 2,
            0: { nodeType: 3, textContent: "loose text" },
            1: { tagName: "B", nodeType: 1, textContent: "bold", childNodes: { length: 0 } },
        },
    });
    assert.equal(snapshots.length, 2);
    assert.equal(snapshots[0].text, "loose text");
    assert.equal(snapshots[1].path, "div > b");
});

test("searchElementSnapshots matches tag, id, class, text and attributes", () => {
    const dom = new JSDOM(`<!doctype html><body><div id="app" class="card">Hello</div><span data-role="chip">World</span></body>`);
    const snapshots = flattenDomTree(dom.window.document.documentElement);
    assert.equal(searchElementSnapshots(snapshots, "").length, snapshots.length);
    assert.equal(searchElementSnapshots(snapshots, "#app").length, 1, "#app matches via the snapshot path substring");
    assert.equal(searchElementSnapshots(snapshots, "app")[0].tag, "div");
    assert.ok(searchElementSnapshots(snapshots, "card").some((node) => node.tag === "div"));
    assert.ok(searchElementSnapshots(snapshots, "world").some((node) => node.tag === "span"));
    assert.ok(searchElementSnapshots(snapshots, "data-role=chip").some((node) => node.tag === "span"));
});

test("parseStyleText", () => {
    assert.deepEqual(parseStyleText("color: red; margin-top: 4px; broken; : nope; BAD!!: x"), [
        { name: "color", value: "red" },
        { name: "margin-top", value: "4px" },
    ]);
    assert.deepEqual(parseStyleText("--accent: #fff"), [{ name: "--accent", value: "#fff" }]);
    assert.deepEqual(parseStyleText(null), []);
    assert.deepEqual(parseStyleText(""), []);
});
