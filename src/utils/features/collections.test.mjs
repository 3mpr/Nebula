import assert from "node:assert/strict";
import test from "node:test";
import {
    MAX_COLLECTIONS,
    MAX_ITEMS_PER_COLLECTION,
    addToCollection,
    clearCollection,
    createCollection,
    deleteCollection,
    moveItem,
    parseCollections,
    removeFromCollection,
    renameCollection,
    searchCollections,
    serializeCollections,
} from "./collections.ts";

const snapshot = (value) => JSON.stringify(value);

test("createCollection sanitizes names and is deterministic with now/id", () => {
    assert.deepEqual(createCollection("  Research\t2026 ", 100, "c1"), {
        id: "c1",
        name: "Research 2026",
        items: [],
        createdAt: 100,
        updatedAt: 100,
    });
    assert.equal(createCollection("   ", 100, "x"), null);
    assert.equal(createCollection("", 100, "x"), null);
    assert.equal(createCollection(42, 100, "x"), null);
    assert.equal(createCollection("x".repeat(100), 100, "c2").name.length, 64);
    const a = createCollection("A", 1000);
    const b = createCollection("B", 1000);
    assert.equal(typeof a.id, "string");
    assert.notEqual(a.id, b.id, "generated ids differ even at the same now");
    assert.notEqual(createCollection("A", 100, "bad id").id, "bad id", "invalid id falls back to generated");
    assert.equal(createCollection("A", -5, "c9").createdAt, 0, "invalid now resolves to 0");
});

test("addToCollection appends immutably, canonicalizes, bumps updatedAt", () => {
    const first = createCollection("Research", 100, "c1");
    const other = createCollection("Other", 100, "c2");
    const cols = [first, other];
    const before = snapshot(cols);
    const next = addToCollection(
        cols,
        "c1",
        { url: "https://Example.com/path", title: " Example ", note: "  keep  " },
        200
    );
    assert.notEqual(next, cols);
    assert.equal(snapshot(cols), before, "input deeply unchanged");
    assert.equal(cols[0], first);
    assert.equal(next[1], other, "untouched collection keeps identity");
    assert.notEqual(next[0], first);
    assert.equal(next[0].createdAt, 100);
    assert.equal(next[0].updatedAt, 200);
    assert.deepEqual(next[0].items, [
        { url: "https://example.com/path", title: "Example", note: "keep", addedAt: 200 },
    ]);
    const bare = addToCollection(next, "c1", { url: "https://two.example" }, 300);
    assert.deepEqual(bare[0].items[1], {
        url: "https://two.example/",
        title: "two.example",
        addedAt: 300,
    });
    assert.equal("note" in bare[0].items[1], false, "empty note omitted");
});

test("addToCollection dedupes first-wins and signals missing/invalid/full with null", () => {
    const cols = addToCollection(
        [createCollection("Research", 100, "c1")],
        "c1",
        { url: "https://example.com/path", title: "First", note: "one" },
        200
    );
    const dup = addToCollection(cols, "c1", { url: "https://EXAMPLE.com/path", title: "New", note: "two" }, 300);
    assert.equal(dup, cols, "duplicate add returns original array unchanged");
    assert.equal(cols[0].items[0].title, "First");
    assert.equal(cols[0].items[0].note, "one");
    assert.equal(cols[0].updatedAt, 200, "no updatedAt bump on dedupe");
    assert.equal(addToCollection(cols, "missing", { url: "https://a.example/", title: "A" }, 300), null);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", "ftp://a.example/", "https://u:p@a.example/", "/rel", 42]) {
        assert.equal(addToCollection(cols, "c1", { url: bad, title: "Bad" }, 300), null, `rejects ${String(bad)}`);
    }
    const fullItems = Array.from({ length: MAX_ITEMS_PER_COLLECTION }, (_, i) => ({
        url: `https://e${i}.example/`,
        title: `T${i}`,
        addedAt: 1,
    }));
    const full = [{ id: "c1", name: "Full", items: fullItems, createdAt: 1, updatedAt: 1 }];
    assert.equal(addToCollection(full, "c1", { url: "https://new.example/", title: "New" }, 9), null, "cap rejects");
});

test("removeFromCollection removes by canonical url immutably and bumps", () => {
    let cols = [createCollection("C", 100, "c1"), createCollection("D", 100, "c2")];
    cols = addToCollection(cols, "c1", { url: "https://a.example/", title: "A" }, 200);
    cols = addToCollection(cols, "c1", { url: "https://b.example/", title: "B" }, 200);
    const before = snapshot(cols);
    const next = removeFromCollection(cols, "c1", "https://A.example", 500);
    assert.equal(snapshot(cols), before, "input unchanged");
    assert.equal(next[1], cols[1]);
    assert.deepEqual(next[0].items.map((item) => item.title), ["B"]);
    assert.equal(next[0].updatedAt, 500);
    assert.equal(removeFromCollection(cols, "missing", "https://a.example/", 1), null);
    assert.equal(removeFromCollection(cols, "c1", "https://nope.example/", 1), null);
});

test("moveItem transfers preserving item data, dedupes dest, bumps both", () => {
    let cols = [createCollection("Src", 100, "s"), createCollection("Dst", 100, "d")];
    cols = addToCollection(cols, "s", { url: "https://a.example/", title: "A", note: "n" }, 200);
    cols = addToCollection(cols, "s", { url: "https://b.example/", title: "B" }, 200);
    cols = addToCollection(cols, "d", { url: "https://cd.example/", title: "CD" }, 210);
    const before = snapshot(cols);
    const moved = moveItem(cols, "s", "d", "https://A.example", 900);
    assert.equal(snapshot(cols), before, "input unchanged");
    assert.equal(moved[0].items.length, 1);
    assert.equal(moved[0].updatedAt, 900);
    assert.equal(moved[1].items.length, 2);
    assert.deepEqual(moved[1].items[1], { url: "https://a.example/", title: "A", note: "n", addedAt: 200 });
    assert.equal(moved[1].updatedAt, 900);
    assert.equal(moveItem(cols, "s", "s", "https://a.example/", 1), null, "same collection");
    assert.equal(moveItem(cols, "s", "missing", "https://a.example/", 1), null);
    assert.equal(moveItem(cols, "missing", "d", "https://a.example/", 1), null);
    assert.equal(moveItem(cols, "s", "d", "https://nope.example/", 1), null);

    let dupCols = [createCollection("Src", 100, "s"), createCollection("Dst", 100, "d")];
    dupCols = addToCollection(dupCols, "s", { url: "https://a.example/", title: "FromSrc" }, 200);
    dupCols = addToCollection(dupCols, "d", { url: "https://a.example/", title: "FromDst" }, 300);
    const merged = moveItem(dupCols, "s", "d", "https://a.example/", 900);
    assert.equal(merged[0].items.length, 0, "source item removed even when dest dedupes");
    assert.equal(merged[0].updatedAt, 900);
    assert.equal(merged[1], dupCols[1], "dest untouched on dedupe merge");
    assert.equal(merged[1].items[0].title, "FromDst");

    const fullDest = Array.from({ length: MAX_ITEMS_PER_COLLECTION }, (_, i) => ({
        url: `https://e${i}.example/`,
        title: `T${i}`,
        addedAt: 1,
    }));
    const capped = [
        { id: "s", name: "S", items: [{ url: "https://a.example/", title: "A", addedAt: 1 }], createdAt: 1, updatedAt: 1 },
        { id: "d", name: "D", items: fullDest, createdAt: 1, updatedAt: 1 },
    ];
    assert.equal(moveItem(capped, "s", "d", "https://a.example/", 9), null, "full dest rejects atomically");
});

test("rename/delete/clear follow the same null + unchanged contract", () => {
    let cols = [createCollection("Old", 100, "c1")];
    cols = addToCollection(cols, "c1", { url: "https://a.example/", title: "A" }, 200);
    const renamed = renameCollection(cols, "c1", "  New\tName ", 700);
    assert.equal(renamed[0].name, "New Name");
    assert.equal(renamed[0].updatedAt, 700);
    assert.equal(cols[0].name, "Old", "input unchanged");
    assert.equal(renameCollection(cols, "c1", "Old", 700), cols, "same name is unchanged no-op");
    assert.equal(renameCollection(cols, "c1", "   ", 700), null);
    assert.equal(renameCollection(cols, "missing", "X", 700), null);

    const cleared = clearCollection(cols, "c1", 800);
    assert.deepEqual(cleared[0].items, []);
    assert.equal(cleared[0].updatedAt, 800);
    assert.equal(clearCollection(cleared, "c1", 900), cleared, "clearing empty is unchanged no-op");
    assert.equal(clearCollection(cols, "missing", 1), null);

    const deleted = deleteCollection(cols, "c1");
    assert.deepEqual(deleted, []);
    assert.equal(deleteCollection(cols, "missing"), null);
    assert.equal(cols.length, 1, "input unchanged");
});

test("searchCollections hits name, title, url, and note case-insensitively", () => {
    let cols = [createCollection("Research Plan", 100, "c1"), createCollection("Cooking", 100, "c2")];
    cols = addToCollection(cols, "c1", { url: "https://docs.example/guide", title: "Guide", note: "Budget numbers" }, 200);
    cols = addToCollection(cols, "c2", { url: "https://food.example/", title: "Pasta", note: "weeknight" }, 200);
    cols = addToCollection(cols, "c2", { url: "https://other.example/", title: "research methods" }, 200);

    const byName = searchCollections(cols, "RESEARCH");
    assert.equal(byName.length, 2, "name hit on c1 and title hit on c2");
    assert.equal(byName[0].collection.id, "c1");
    assert.equal(byName[0].nameMatched, true);
    assert.deepEqual(byName[0].matchedItems, []);
    assert.equal(byName[1].collection.id, "c2");
    assert.equal(byName[1].nameMatched, false);
    assert.deepEqual(byName[1].matchedItems.map((item) => item.title), ["research methods"]);

    const byNote = searchCollections(cols, "budget");
    assert.equal(byNote.length, 1);
    assert.equal(byNote[0].collection.id, "c1");
    assert.equal(byNote[0].nameMatched, false);
    assert.equal(byNote[0].matchedItems[0].note, "Budget numbers");

    const byUrl = searchCollections(cols, "food.example");
    assert.equal(byUrl.length, 1);
    assert.equal(byUrl[0].matchedItems[0].title, "Pasta");

    assert.deepEqual(searchCollections(cols, "  "), []);
    assert.deepEqual(searchCollections(cols, "zzz-no-hit"), []);
    assert.deepEqual(searchCollections(null, "x"), []);
});

test("parseCollections sanitizes bogus urls, credentials, oversized fields, dupes", () => {
    const parsed = parseCollections([
        {
            id: "c1",
            name: "  Work\t Stuff ",
            createdAt: 10,
            updatedAt: 20,
            evil: "strip me",
            items: [
                { url: "https://example.com", title: "First", note: "n".repeat(600), addedAt: 5 },
                { url: "https://EXAMPLE.com/", title: "Dup canonical" },
                { url: "javascript:alert(1)", title: "Bad" },
                { url: "data:text/html,hi", title: "Bad" },
                { url: "ftp://a.example/", title: "Bad" },
                { url: "https://user:pass@a.example/", title: "Bad creds" },
                { url: "/relative", title: "Bad" },
                { url: `https://long.example/${"x".repeat(5000)}`, title: "Oversized" },
                { url: "https://b.example/", title: "t".repeat(300), addedAt: -1 },
                { url: "https://c.example/", addedAt: Infinity },
                "not-an-object",
                null,
            ],
        },
        { id: "c1", name: "Duplicate id loses", items: [], createdAt: 1, updatedAt: 1 },
        { id: "bad id", name: "Bad id skipped", items: [] },
        { id: "c2", name: "   ", items: [{ url: "https://a.example/", title: "A" }] },
        { id: "c3", name: "n".repeat(100), items: "nope", createdAt: "when", updatedAt: -3 },
        "junk",
        null,
        42,
    ]);
    assert.equal(parsed.length, 2);
    assert.deepEqual(parsed[0], {
        id: "c1",
        name: "Work Stuff",
        createdAt: 10,
        updatedAt: 20,
        items: [
            { url: "https://example.com/", title: "First", note: "n".repeat(500), addedAt: 5 },
            { url: "https://b.example/", title: "t".repeat(200), addedAt: 0 },
            { url: "https://c.example/", title: "c.example", addedAt: 0 },
        ],
    });
    assert.equal("evil" in parsed[0], false);
    assert.deepEqual(parsed[1], {
        id: "c3",
        name: "n".repeat(64),
        items: [],
        createdAt: 0,
        updatedAt: 0,
    });
});

test("parseCollections accepts JSON strings and rejects non-collections", () => {
    assert.deepEqual(parseCollections("not json"), []);
    assert.deepEqual(parseCollections(null), []);
    assert.deepEqual(parseCollections(42), []);
    assert.deepEqual(parseCollections({ id: "c1" }), []);
    assert.deepEqual(parseCollections("[]"), []);
    const fromString = parseCollections(JSON.stringify([
        { id: "c1", name: "Via string", items: [{ url: "https://a.example", title: "A" }], createdAt: 1, updatedAt: 2 },
    ]));
    assert.equal(fromString[0].items[0].url, "https://a.example/");
});

test("parseCollections enforces collection and item caps", () => {
    const many = Array.from({ length: MAX_COLLECTIONS + 10 }, (_, i) => ({
        id: `c${i}`,
        name: `N${i}`,
        items: [],
        createdAt: i,
        updatedAt: i,
    }));
    assert.equal(parseCollections(many).length, MAX_COLLECTIONS);

    const bigItems = Array.from({ length: MAX_ITEMS_PER_COLLECTION + 5 }, (_, i) => ({
        url: `https://e${i}.example/`,
        title: `T${i}`,
        addedAt: i,
    }));
    const parsed = parseCollections([{ id: "c1", name: "Big", items: bigItems, createdAt: 0, updatedAt: 0 }]);
    assert.equal(parsed[0].items.length, MAX_ITEMS_PER_COLLECTION);
});

test("serialize/parse roundtrip preserves sanitized collections", () => {
    let cols = [createCollection("Roundtrip", 100, "c1")];
    cols = addToCollection(cols, "c1", { url: "https://a.example/path", title: "A", note: "hello" }, 200);
    cols = addToCollection(cols, "c1", { url: "https://b.example/", title: "B" }, 300);
    const serialized = serializeCollections(cols);
    assert.equal(typeof serialized, "string");
    assert.deepEqual(parseCollections(serialized), cols, "string roundtrip");
    assert.deepEqual(parseCollections(JSON.parse(serialized)), cols, "parsed-value roundtrip");
    assert.deepEqual(parseCollections(serializeCollections(cols)), parseCollections(cols));
    const dirty = [{ id: "c9", name: " Dirty ", items: [{ url: "javascript:alert(1)", title: "X" }], createdAt: 1, updatedAt: 1 }];
    assert.deepEqual(parseCollections(serializeCollections(dirty)), [
        { id: "c9", name: "Dirty", items: [], createdAt: 1, updatedAt: 1 },
    ]);
});
