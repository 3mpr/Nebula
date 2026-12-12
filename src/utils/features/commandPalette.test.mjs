import assert from "node:assert/strict";
import test from "node:test";
import {
    MAX_PALETTE_ITEMS,
    MAX_PALETTE_KEYWORDS,
    fuzzyScore,
    movePaletteSelection,
    rankPaletteItems,
    sanitizePaletteItems,
    scorePaletteItem,
} from "./commandPalette.ts";

test("fuzzy scoring rewards prefix, word-boundary, camelCase, and consecutive matches", () => {
    const prefix = fuzzyScore("set", "Settings");
    const boundary = fuzzyScore("set", "Open Settings");
    const interior = fuzzyScore("set", "xSettings");
    assert.ok(prefix !== null && boundary !== null && interior !== null);
    assert.ok(prefix > boundary, "prefix beats word-boundary");
    assert.ok(boundary > interior, "word-boundary beats interior");

    assert.ok(fuzzyScore("fb", "FooBar") > fuzzyScore("fb", "Foobar"), "camelCase boundary beats plain");
    assert.ok(fuzzyScore("ab", "ab") > fuzzyScore("ab", "axb"), "consecutive beats scattered");
    assert.ok(fuzzyScore("t", "New Tab") > fuzzyScore("t", "Winter"), "word-boundary char beats interior char");

    // Case-insensitive subsequence, including scattered acronym-style matches.
    assert.notEqual(fuzzyScore("SET", "settings"), null);
    assert.notEqual(fuzzyScore("settings", "SETTINGS"), null);
    assert.notEqual(fuzzyScore("nt", "New Tab"), null);
    assert.notEqual(fuzzyScore("nw", "New Window"), null);
});

test("fuzzy scoring returns null for non-matches and 0 for empty queries", () => {
    assert.equal(fuzzyScore("", "anything"), 0);
    assert.equal(fuzzyScore("", ""), 0);
    assert.equal(fuzzyScore("   ", "anything"), 0);
    assert.equal(fuzzyScore("ab", "ba"), null);
    assert.equal(fuzzyScore("abc", ""), null);
    assert.equal(fuzzyScore("abcd", "abc"), null);
    assert.equal(fuzzyScore("xyz", "abc"), null);
});

test("item scoring weights title above subtitle above keywords", () => {
    const byTitle = { id: "t", kind: "command", title: "Settings", subtitle: "Other" };
    const bySubtitle = { id: "s", kind: "command", title: "Other", subtitle: "Settings" };
    const byKeyword = { id: "k", kind: "command", title: "Other", keywords: ["settings"] };
    const titleScore = scorePaletteItem("set", byTitle);
    const subtitleScore = scorePaletteItem("set", bySubtitle);
    const keywordScore = scorePaletteItem("set", byKeyword);
    assert.ok(titleScore > subtitleScore, "title match outranks subtitle match");
    assert.ok(subtitleScore > keywordScore, "subtitle match outranks keyword match");
    assert.equal(scorePaletteItem("", byTitle), 0);
    assert.equal(scorePaletteItem("zzzz", byTitle), null);
    assert.equal(scorePaletteItem("set", { id: "x", kind: "tab", title: "Other", hint: "set" }), null, "hint is not scored");
});

test("ranking filters non-matches, sorts by score, respects limit, and keeps ties stable", () => {
    const items = [
        { id: "1", kind: "tab", title: "Other", subtitle: "Settings" },
        { id: "2", kind: "command", title: "Settings" },
        { id: "3", kind: "bookmark", title: "Unrelated" },
        { id: "4", kind: "command", title: "Settings again" },
    ];
    const ranked = rankPaletteItems("settings", items);
    assert.deepEqual(ranked.map((entry) => entry.item.id), ["2", "4", "1"]);
    assert.ok(ranked[0].score >= ranked[1].score && ranked[1].score >= ranked[2].score);
    assert.equal(ranked[0].item, items[1], "wrappers share the input item references");

    assert.deepEqual(rankPaletteItems("settings", items, 2).map((entry) => entry.item.id), ["2", "4"]);
    assert.deepEqual(rankPaletteItems("settings", items, 0), []);
    assert.deepEqual(rankPaletteItems("zzzz", items), []);

    // Equal scores preserve input order.
    const tied = [
        { id: "first", kind: "tab", title: "Alpha" },
        { id: "second", kind: "tab", title: "Alpha" },
        { id: "third", kind: "tab", title: "Alpha" },
    ];
    assert.deepEqual(rankPaletteItems("alpha", tied).map((entry) => entry.item.id), ["first", "second", "third"]);

    // Ranking never mutates the input items.
    assert.equal("score" in items[0], false);
});

test("ranking with an empty query returns input order, scored 0, up to the limit", () => {
    const items = [
        { id: "a", kind: "tab", title: "One" },
        { id: "b", kind: "tab", title: "Two" },
        { id: "c", kind: "tab", title: "Three" },
    ];
    const ranked = rankPaletteItems("", items, 2);
    assert.deepEqual(ranked.map((entry) => entry.item.id), ["a", "b"]);
    assert.deepEqual(ranked.map((entry) => entry.score), [0, 0]);
    assert.deepEqual(rankPaletteItems("   ", items).map((entry) => entry.item.id), ["a", "b", "c"]);
});

test("selection movement wraps around and handles no-selection and empty lists", () => {
    assert.equal(movePaletteSelection(0, -1, 5), 4);
    assert.equal(movePaletteSelection(4, 1, 5), 0);
    assert.equal(movePaletteSelection(2, 1, 5), 3);
    assert.equal(movePaletteSelection(2, -1, 5), 1);
    assert.equal(movePaletteSelection(2, 7, 5), 4);
    assert.equal(movePaletteSelection(2, -7, 5), 0);
    assert.equal(movePaletteSelection(3, 0, 5), 3);

    assert.equal(movePaletteSelection(-1, 1, 5), 0);
    assert.equal(movePaletteSelection(-1, -1, 5), 4);
    assert.equal(movePaletteSelection(-1, 0, 5), -1);
    assert.equal(movePaletteSelection(-1, 2, 5), 1);
    assert.equal(movePaletteSelection(-1, -2, 5), 3);

    assert.equal(movePaletteSelection(0, 1, 0), -1);
    assert.equal(movePaletteSelection(-1, 1, 0), -1);
    assert.equal(movePaletteSelection(2, -1, 0), -1);
    assert.equal(movePaletteSelection(0, 1, 1), 0);
});

test("sanitize skips bogus rows and non-array input", () => {
    assert.deepEqual(sanitizePaletteItems(null), []);
    assert.deepEqual(sanitizePaletteItems("nope"), []);
    assert.deepEqual(sanitizePaletteItems(42), []);
    assert.deepEqual(sanitizePaletteItems({}), []);
    const items = sanitizePaletteItems([
        null,
        42,
        "string",
        ["command"],
        {},
        { id: "", kind: "command", title: "X" },
        { id: "x", kind: "command", title: "   " },
        { id: "x", kind: "evil", title: "X" },
        { id: "x", title: "X" },
        { id: 7, kind: "command", title: "X" },
        { id: "x", kind: "command", title: 7 },
        { id: "ok", kind: "tab", title: "Good" },
    ]);
    assert.deepEqual(items, [{ id: "ok", kind: "tab", title: "Good" }]);
});

test("sanitize trims, caps, strips unknown fields, and omits empty optionals", () => {
    const [item] = sanitizePaletteItems([{
        id: "  cmd-1 ",
        kind: "command",
        title: "  Open\t Settings\n Page ",
        subtitle: "  Prefs  ",
        hint: " cmd+s ",
        keywords: ["prefs"],
        evil: "<x>",
    }]);
    assert.deepEqual(item, {
        id: "cmd-1",
        kind: "command",
        title: "Open Settings Page",
        subtitle: "Prefs",
        hint: "cmd+s",
        keywords: ["prefs"],
    });

    const [capped] = sanitizePaletteItems([{
        id: "i".repeat(300),
        kind: "page",
        title: "t".repeat(300),
        subtitle: "s".repeat(300),
        hint: "h".repeat(300),
        keywords: ["k".repeat(100)],
    }]);
    assert.equal(capped.id.length, 200);
    assert.equal(capped.title.length, 200);
    assert.equal(capped.subtitle.length, 200);
    assert.equal(capped.hint.length, 200);
    assert.equal(capped.keywords[0].length, 64);

    const [sparse] = sanitizePaletteItems([{
        id: "x", kind: "tab", title: "Tab", subtitle: "   ", hint: 42, keywords: "  ",
    }]);
    assert.deepEqual(sparse, { id: "x", kind: "tab", title: "Tab" });
    assert.equal("subtitle" in sparse, false);
    assert.equal("hint" in sparse, false);
    assert.equal("keywords" in sparse, false);
});

test("sanitize normalizes keywords from arrays and strings, deduped case-insensitively", () => {
    const [fromArray] = sanitizePaletteItems([{
        id: "a", kind: "bookmark", title: "A",
        keywords: [42, null, "", " One ", "one", "Two", "two "],
    }]);
    assert.deepEqual(fromArray.keywords, ["One", "Two"]);

    const [fromString] = sanitizePaletteItems([{
        id: "b", kind: "bookmark", title: "B",
        keywords: "alpha Beta, alpha; GAMMA",
    }]);
    assert.deepEqual(fromString.keywords, ["alpha", "Beta", "GAMMA"]);

    const many = Array.from({ length: 30 }, (_, i) => `k${i}`);
    const [capped] = sanitizePaletteItems([{ id: "c", kind: "bookmark", title: "C", keywords: many }]);
    assert.equal(capped.keywords.length, MAX_PALETTE_KEYWORDS);
    assert.equal(capped.keywords[0], "k0");
});

test("sanitize dedupes by kind + id (first wins) and respects limits", () => {
    const items = sanitizePaletteItems([
        { id: "same", kind: "tab", title: "First" },
        { id: "same", kind: "tab", title: "Duplicate" },
        { id: "same", kind: "bookmark", title: "Different kind" },
        { id: "other", kind: "history", title: "Other" },
    ]);
    assert.deepEqual(items.map((item) => item.title), ["First", "Different kind", "Other"]);

    const rows = Array.from({ length: 10 }, (_, i) => ({ id: `id-${i}`, kind: "page", title: `P${i}` }));
    assert.equal(sanitizePaletteItems(rows, 2).length, 2);
    assert.deepEqual(sanitizePaletteItems(rows, 0), []);
    assert.equal(sanitizePaletteItems(rows).length, 10);

    const huge = Array.from({ length: MAX_PALETTE_ITEMS + 100 }, (_, i) => ({
        id: `id-${i}`, kind: "page", title: `P${i}`,
    }));
    assert.equal(sanitizePaletteItems(huge).length, MAX_PALETTE_ITEMS);
});
