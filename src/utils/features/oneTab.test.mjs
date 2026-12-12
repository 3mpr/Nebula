import assert from "node:assert/strict";
import test from "node:test";
import {
    MAX_LISTS,
    MAX_PAGES_PER_LIST,
    collapseTabsToList,
    exportListAsText,
    importListFromText,
    mergeOneTabLists,
    parseOneTabLists,
    restorePages,
    searchOneTabLists,
    serializeOneTabLists,
} from "./oneTab.ts";

const NOW = Date.UTC(2026, 0, 15, 12, 30, 0); // 2026-01-15

function page(url, title, visitedAt = NOW) {
    return { url, title, visitedAt };
}

function list(id, title, pages, createdAt = NOW) {
    return { id, title, createdAt, pages };
}

test("collapse dedupes by canonical URL, keeps first/order, skips invalid, defaults title/visitedAt", () => {
    const collapsed = collapseTabsToList([
        { url: "https://example.com", title: "Example", visitedAt: 10 },
        { url: "https://example.com/", title: "Duplicate", visitedAt: 20 },
        { url: "javascript:alert(1)", title: "Bad" },
        { url: "https://u:p@creds.example/", title: "Creds" },
        { url: "ftp://files.example/", title: "FTP" },
        { url: "", title: "Empty" },
        null,
        42,
        { title: "No URL" },
        { url: "https://two.example/path", visitedAt: Infinity },
        { url: "http://three.example", title: "x".repeat(300), visitedAt: -5 },
        { url: "https://four.example", title: "   ", visitedAt: 40 },
    ], { now: NOW, id: "list-1" });
    assert.deepEqual(collapsed, {
        id: "list-1",
        title: "Tabs 2026-01-15",
        createdAt: NOW,
        pages: [
            page("https://example.com/", "Example", 10),
            page("https://two.example/path", "two.example", NOW),
            page("http://three.example/", "x".repeat(200), 0),
            page("https://four.example/", "four.example", 40),
        ],
    });
    assert.equal(
        collapseTabsToList([{ url: "https://a.example/", title: " A " }], { title: "  My tabs  ", now: NOW, id: " i " }).title,
        "My tabs",
    );
    assert.equal(
        collapseTabsToList([{ url: "https://a.example/" }], { title: "   ", now: NOW, id: "i2" }).title,
        "Tabs 2026-01-15",
    );
    const generated = collapseTabsToList([{ url: "https://a.example/" }], { now: NOW });
    assert.equal(generated.id, `onetab-${NOW}`);
});

test("collapse returns null when no valid pages and caps at MAX_PAGES_PER_LIST", () => {
    assert.equal(collapseTabsToList([], { now: NOW, id: "x" }), null);
    assert.equal(collapseTabsToList([{ url: "javascript:alert(1)" }, { url: "" }], { now: NOW }), null);
    assert.equal(collapseTabsToList(null, { now: NOW }), null);
    const many = Array.from({ length: MAX_PAGES_PER_LIST + 25 }, (_, i) => ({
        url: `https://h${i}.example/`,
        title: `T${i}`,
        visitedAt: i,
    }));
    const collapsed = collapseTabsToList(many, { now: NOW, id: "big" });
    assert.equal(collapsed.pages.length, MAX_PAGES_PER_LIST);
    assert.equal(collapsed.pages[MAX_PAGES_PER_LIST - 1].url, `https://h${MAX_PAGES_PER_LIST - 1}.example/`);
});

test("parse sanitizes bogus data, dedupes lists/pages, drops empty lists, caps lists/pages", () => {
    assert.deepEqual(parseOneTabLists(null), []);
    assert.deepEqual(parseOneTabLists(42), []);
    assert.deepEqual(parseOneTabLists({}), []);
    assert.deepEqual(parseOneTabLists("not json"), []);
    assert.deepEqual(parseOneTabLists(""), []);
    const created = Date.UTC(2025, 5, 2);
    const parsed = parseOneTabLists([
        { id: " a ", title: "  First  list ", createdAt: created, pages: [
            { url: "https://example.com", title: "Example", visitedAt: 3 },
            { url: "https://example.com/", title: "Dup", visitedAt: 4 },
            { url: "data:text/html,x", title: "Bad" },
            { url: "https://two.example/", title: "y".repeat(250), visitedAt: Infinity },
        ] },
        { id: "a", title: "Duplicate id", createdAt: created, pages: [{ url: "https://other.example/", title: "Other", visitedAt: 1 }] },
        { id: "empty", title: "Empty", createdAt: created, pages: [{ url: "javascript:x", title: "Bad" }] },
        { id: "empty", title: "Recovered", createdAt: created, pages: [{ url: "https://recovered.example/", title: "R", visitedAt: 9 }] },
        "junk",
        null,
        { title: "No id", pages: [{ url: "https://noid.example/", title: "N", visitedAt: 1 }] },
        { id: "b", createdAt: "soon", pages: [{ url: "https://b.example/", visitedAt: 2 }] },
        { id: "c", createdAt: created, pages: [{ url: "https://c.example/", title: "C", visitedAt: 1 }] },
    ]);
    assert.deepEqual(parsed, [
        list("a", "First list", [
            page("https://example.com/", "Example", 3),
            page("https://two.example/", "y".repeat(200), 0),
        ], created),
        list("empty", "Recovered", [page("https://recovered.example/", "R", 9)], created),
        list("b", "Untitled tabs", [page("https://b.example/", "b.example", 2)], 0),
        list("c", `Tabs ${new Date(created).toISOString().slice(0, 10)}`, [page("https://c.example/", "C", 1)], created),
    ]);
    const manyLists = Array.from({ length: MAX_LISTS + 5 }, (_, i) => ({
        id: `l${i}`, title: `L${i}`, createdAt: 1,
        pages: [{ url: `https://h${i}.example/`, title: "T", visitedAt: 1 }],
    }));
    assert.equal(parseOneTabLists(manyLists).length, MAX_LISTS);
    const manyPages = [{
        id: "big", title: "Big", createdAt: 1,
        pages: Array.from({ length: MAX_PAGES_PER_LIST + 5 }, (_, i) => ({ url: `https://h${i}.example/`, title: "T", visitedAt: 1 })),
    }];
    assert.equal(parseOneTabLists(manyPages)[0].pages.length, MAX_PAGES_PER_LIST);
});

test("serialize/parse roundtrips and serialize sanitizes to [] for bogus input", () => {
    const lists = [
        list("a", "Alpha", [page("https://example.com/", "Example", 7)], 123),
        list("b", "Beta", [page("https://b.example/", "B", 8)], 456),
    ];
    const serialized = serializeOneTabLists(lists);
    assert.equal(typeof serialized, "string");
    assert.deepEqual(parseOneTabLists(serialized), parseOneTabLists(lists));
    assert.deepEqual(parseOneTabLists(serialized), lists);
    assert.equal(serializeOneTabLists(null), "[]");
    assert.equal(serializeOneTabLists([{ id: "x", pages: [] }]), "[]");
});

test("restorePages returns an isolated sanitized copy", () => {
    const source = list("a", "Alpha", [
        page("https://example.com/", "Example", 1),
        page("https://example.com/", "Dup", 2),
        page("https://b.example/", "B", 3),
    ]);
    const restored = restorePages(source);
    assert.deepEqual(restored, [page("https://example.com/", "Example", 1), page("https://b.example/", "B", 3)]);
    restored[0].title = "Mutated";
    restored[0].url = "https://evil.example/";
    restored.push(page("https://extra.example/", "Extra", 9));
    assert.deepEqual(source.pages[0], page("https://example.com/", "Example", 1));
    assert.equal(source.pages.length, 3);
    assert.deepEqual(restorePages(null), []);
    assert.deepEqual(restorePages({}), []);
    assert.deepEqual(restorePages({ pages: "nope" }), []);
});

test("search matches list title (all pages), page title and URL case-insensitively; blank query returns all", () => {
    const lists = [
        list("research", "Research", [
            page("https://example.com/cats", "Cats", 1),
            page("https://dogs.example/", "Dogs", 2),
        ]),
        list("misc", "Misc", [
            page("https://birds.example/", "Birds", 3),
        ]),
    ];
    const byListTitle = searchOneTabLists(lists, "RESEARCH");
    assert.equal(byListTitle.length, 1);
    assert.deepEqual(byListTitle[0].list, lists[0]);
    assert.deepEqual(byListTitle[0].matches, lists[0].pages);
    const byPageTitle = searchOneTabLists(lists, "cats");
    assert.equal(byPageTitle.length, 1);
    assert.deepEqual(byPageTitle[0].list, lists[0]);
    assert.deepEqual(byPageTitle[0].matches, [lists[0].pages[0]]);
    const byUrl = searchOneTabLists(lists, "BIRDS.EXAMPLE");
    assert.deepEqual(byUrl[0].matches, [lists[1].pages[0]]);
    assert.deepEqual(searchOneTabLists(lists, "zebra"), []);
    const all = searchOneTabLists(lists, "   ");
    assert.equal(all.length, 2);
    assert.deepEqual(all[0].matches, lists[0].pages);
    assert.deepEqual(all[1].matches, lists[1].pages);
    all[0].matches[0].title = "Mutated";
    all[0].list.pages[0].title = "Mutated";
    assert.equal(lists[0].pages[0].title, "Cats");
});

test("merge follows ids order, dedupes first-wins, skips unknown/duplicate ids, null when empty", () => {
    const a = list("a", "Alpha", [
        page("https://shared.example/", "Shared from A", 1),
        page("https://a.example/", "A", 2),
    ]);
    const b = list("b", "Beta", [
        page("https://shared.example/", "Shared from B", 3),
        page("https://b.example/", "B", 4),
    ]);
    const merged = mergeOneTabLists([a, b], ["b", "missing", "a", "b"], { title: "Combined", now: NOW, id: "merged" });
    assert.deepEqual(merged, {
        id: "merged",
        title: "Combined",
        createdAt: NOW,
        pages: [
            page("https://shared.example/", "Shared from B", 3),
            page("https://b.example/", "B", 4),
            page("https://a.example/", "A", 2),
        ],
    });
    merged.pages[0].title = "Mutated";
    assert.equal(b.pages[0].title, "Shared from B");
    assert.equal(mergeOneTabLists([a, b], ["a"], undefined, NOW, "single").title, "Alpha");
    assert.equal(mergeOneTabLists([a, b], ["a", "b"], undefined, NOW, "multi").title, "Merged tabs 2026-01-15");
    assert.equal(mergeOneTabLists([a, b], ["a", "b"], "Positional", NOW, "pos").title, "Positional");
    assert.equal(mergeOneTabLists([a, b], []), null);
    assert.equal(mergeOneTabLists([a, b], ["nope"]), null);
    assert.equal(mergeOneTabLists([], ["a"]), null);
    const bigA = list("big-a", "Big A", Array.from({ length: 300 }, (_, i) => page(`https://a${i}.example/`, `A${i}`, i)));
    const bigB = list("big-b", "Big B", Array.from({ length: 300 }, (_, i) => page(`https://b${i}.example/`, `B${i}`, i)));
    assert.equal(mergeOneTabLists([bigA, bigB], ["big-a", "big-b"], { now: NOW, id: "big" }).pages.length, MAX_PAGES_PER_LIST);
});

test("export uses em-dash lines and import roundtrips titles/URLs/order", () => {
    const source = list("a", "Alpha", [
        page("https://example.com/", "Example", NOW),
        page("https://two.example/path?q=1", "Two - With Hyphen", NOW),
    ]);
    const text = exportListAsText(source);
    assert.equal(text, "Example \u2014 https://example.com/\nTwo - With Hyphen \u2014 https://two.example/path?q=1");
    const imported = importListFromText(text, { title: "Imported", now: NOW, id: "imported" });
    assert.deepEqual(imported, { id: "imported", title: "Imported", createdAt: NOW, pages: source.pages });
    assert.equal(exportListAsText(null), "");
    assert.equal(exportListAsText(list("x", "X", [])), "");
});

test("import parses hyphen and bare-URL lines, skips junk, dedupes, and returns null when nothing valid", () => {
    const imported = importListFromText([
        "Example - https://example.com",
        "https://bare.example/path",
        "just some junk words",
        "",
        "  ",
        "Bad - ftp://files.example/",
        "javascript:alert(1)",
        "Creds - https://u:p@creds.example/",
        "Not a url - not-a-url",
        "Example again - https://example.com/",
        "A - B - https://hyphen-title.example/",
        "https://crlf.example/",
    ].join("\r\n"), "Positional title", NOW, "imp");
    assert.deepEqual(imported, {
        id: "imp",
        title: "Positional title",
        createdAt: NOW,
        pages: [
            page("https://example.com/", "Example", NOW),
            page("https://bare.example/path", "bare.example", NOW),
            page("https://hyphen-title.example/", "A - B", NOW),
            page("https://crlf.example/", "crlf.example", NOW),
        ],
    });
    assert.equal(importListFromText(""), null);
    assert.equal(importListFromText("junk\nmore junk - nope\nftp://x.example/"), null);
    assert.equal(importListFromText(null), null);
    const defaulted = importListFromText("https://a.example/", { now: NOW, id: "d" });
    assert.equal(defaulted.title, "Tabs 2026-01-15");
    const many = Array.from({ length: MAX_PAGES_PER_LIST + 3 }, (_, i) => `https://h${i}.example/`).join("\n");
    assert.equal(importListFromText(many, { now: NOW, id: "many" }).pages.length, MAX_PAGES_PER_LIST);
});
