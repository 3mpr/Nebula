import assert from "node:assert/strict";
import test from "node:test";
import {
    MAX_NOTES,
    createNote,
    notesForUrl,
    parseNotes,
    sanitizeTags,
    searchNotes,
    serializeNotes,
    sortNotes,
    togglePinned,
    updateNote,
} from "./notes.ts";

const ids = (notes) => notes.map((note) => note.id);

test("createNote derives the title from the first body line and stamps now/id", () => {
    assert.deepEqual(createNote({ body: "  First line here\nsecond line", tags: ["Work"] }, 1000, "n1"), {
        id: "n1",
        title: "First line here",
        body: "First line here\nsecond line",
        tags: ["work"],
        pinned: false,
        url: null,
        createdAt: 1000,
        updatedAt: 1000,
    });
    assert.equal(createNote({ title: "  My   \t Title ", body: "x" }, 1000, "n2").title, "My Title");
    assert.deepEqual(createNote({ body: " \n " }, 1000, "n3"), {
        id: "n3",
        title: "Untitled",
        body: "",
        tags: [],
        pinned: false,
        url: null,
        createdAt: 1000,
        updatedAt: 1000,
    });
    assert.equal(createNote({ body: "\n\n  Hello world  \nrest" }, 1, "n4").title, "Hello world");
    // Unusable explicit ids fall back to a generated one.
    const generated = createNote({ body: "x" }, 1000, "has space");
    assert.equal(typeof generated.id, "string");
    assert.ok(generated.id.length > 0);
    assert.notEqual(generated.id, "has space");
});

test("createNote caps title at 120 and body at 10000, and normalizes body text", () => {
    assert.equal(createNote({ title: "x".repeat(200), body: "b" }, 1, "t1").title.length, 120);
    assert.equal(createNote({ body: `${"y".repeat(200)}\nrest` }, 1, "t2").title, "y".repeat(120));
    assert.equal(createNote({ body: "z".repeat(10005) }, 1, "t3").body.length, 10000);
    const messy = createNote({ body: "a\r\nb\u0007c\rd" }, 1, "t4");
    assert.equal(messy.body, "a\nb c\nd");
    assert.equal(messy.title, "a");
});

test("createNote canonicalizes http(s) urls and drops everything else to null", () => {
    assert.equal(
        createNote({ body: "b", url: "https://EXAMPLE.com/Path" }, 1, "u1").url,
        "https://example.com/Path"
    );
    for (const bad of ["https://user:pass@example.com/", "javascript:alert(1)", "ftp://example.com", "not a url", null, 42]) {
        assert.equal(createNote({ body: "b", url: bad }, 1, "u2").url, null, String(bad));
    }
});

test("tags are lowercased, slugified, #-stripped, deduped, and capped", () => {
    assert.deepEqual(
        sanitizeTags(["#Work", "work", "WORK", " #Personal  Stuff ", "todo!!", "hello_world", "C++", "", "   ", "#", "###", 42, null]),
        ["work", "personal-stuff", "todo", "hello-world", "c"]
    );
    assert.deepEqual(sanitizeTags(["a".repeat(30)]), ["a".repeat(24)], "per-tag length cap");
    assert.deepEqual(
        sanitizeTags([`${"b".repeat(23)}-xyz`]),
        ["b".repeat(23)],
        "a hyphen cut at the length cap is trimmed"
    );
    const many = sanitizeTags(Array.from({ length: 12 }, (_, i) => `tag${i}`));
    assert.equal(many.length, 10, "tag count cap");
    assert.equal(many[9], "tag9", "first tags win at the cap");
    assert.deepEqual(sanitizeTags("work"), []);
    assert.deepEqual(sanitizeTags(undefined), []);
    // Same rules apply through createNote.
    assert.deepEqual(createNote({ body: "b", tags: ["#Work", "WORK", "Todo!!"] }, 1, "tg").tags, ["work", "todo"]);
});

test("parseNotes rejects bogus input and accepts JSON strings and wrapped lists", () => {
    for (const raw of [null, undefined, 42, "not json", {}, { notes: "nope" }]) {
        assert.deepEqual(parseNotes(raw), [], String(raw));
    }
    assert.deepEqual(parseNotes('[{"id":"s1","body":"hi","createdAt":5,"updatedAt":6}]'), [
        { id: "s1", title: "hi", body: "hi", tags: [], pinned: false, url: null, createdAt: 5, updatedAt: 6 },
    ]);
    const wrapped = parseNotes({ notes: [{ id: "w", body: "wrapped" }] });
    assert.equal(wrapped.length, 1);
    assert.equal(wrapped[0].id, "w");
});

test("parseNotes sanitizes entries, repairs timestamps, and dedupes ids first-wins", () => {
    const notes = parseNotes([
        null,
        42,
        "str",
        ["array"],
        { title: "no id", body: "x" },
        { id: "   ", body: "x" },
        {
            id: "a",
            title: "  Keep   Me ",
            body: " Body text ",
            tags: ["#Work", "work", "Todo!!"],
            pinned: true,
            url: "https://EXAMPLE.com/x",
            createdAt: 100,
            updatedAt: 50,
            evil: "<script>",
        },
        { id: "a", title: "Duplicate", body: "dup" },
        { id: "b", body: 42, pinned: 1, url: "https://user:pass@example.com/", createdAt: -5, updatedAt: "bad" },
        { id: "c", body: "only body", pinned: "yes", url: "javascript:alert(1)", createdAt: "bad", updatedAt: 200 },
    ]);
    assert.deepEqual(notes, [
        // updatedAt (50) repaired up to createdAt (100); unknown fields stripped.
        { id: "a", title: "Keep Me", body: "Body text", tags: ["work", "todo"], pinned: true, url: "https://example.com/x", createdAt: 100, updatedAt: 100 },
        // Non-string body -> "", title falls back to "Untitled"; only literal true pins.
        { id: "b", title: "Untitled", body: "", tags: [], pinned: false, url: null, createdAt: 0, updatedAt: 0 },
        // Invalid createdAt -> 0; valid later updatedAt kept.
        { id: "c", title: "only body", body: "only body", tags: [], pinned: false, url: null, createdAt: 0, updatedAt: 200 },
    ]);
});

test("parseNotes caps at MAX_NOTES in input order (no sorting)", () => {
    const notes = parseNotes(Array.from({ length: MAX_NOTES + 5 }, (_, i) => ({ id: `id${i}`, body: "x" })));
    assert.equal(notes.length, 500);
    assert.equal(notes[0].id, "id0");
    assert.equal(notes[499].id, "id499");
});

test("updateNote bumps updatedAt only on a real post-sanitization change", () => {
    const base = createNote(
        { title: "Greeting", body: "Hello\nworld", tags: ["work", "two"], url: "https://example.com/a" },
        1000,
        "n1"
    );

    const noop = updateNote(base, {}, 2000);
    assert.equal(noop.updatedAt, 1000);
    assert.deepEqual(noop, base);
    assert.notEqual(noop, base, "always returns a new note");
    assert.notEqual(noop.tags, base.tags);

    // Values that sanitize to the current ones are not a change.
    const sanitizedSame = updateNote(
        base,
        { title: " Greeting ", body: "Hello\nworld\n", tags: ["#WORK", "Two"], url: "https://EXAMPLE.com/a", pinned: false },
        2000
    );
    assert.equal(sanitizedSame.updatedAt, 1000);
    assert.deepEqual(sanitizedSame, base);

    const changed = updateNote(base, { body: "Hello\nthere" }, 2000);
    assert.equal(changed.updatedAt, 2000);
    assert.equal(changed.title, "Greeting", "a body-only patch keeps the title");
    assert.equal(base.body, "Hello\nworld", "input is not mutated");

    // Blank patched title re-derives from the resulting body.
    assert.equal(updateNote(base, { title: "", body: "New first\nrest" }, 3000).title, "New first");
    const rederived = updateNote(base, { title: "   " }, 3000);
    assert.equal(rederived.title, "Hello");
    assert.equal(rederived.updatedAt, 3000);

    // Tag order is a change.
    const ordered = createNote({ body: "b", tags: ["a", "b"] }, 1000, "o1");
    assert.equal(updateNote(ordered, { tags: ["b", "a"] }, 2000).updatedAt, 2000);
    assert.equal(updateNote(ordered, { tags: ["a", "b"] }, 2000).updatedAt, 1000);
});

test("updateNote: url/pinned changes bump, forged id/timestamps and stale clocks do not break invariants", () => {
    const base = createNote(
        { title: "Greeting", body: "Hello\nworld", tags: ["work"], url: "https://example.com/a" },
        1000,
        "n1"
    );

    const cleared = updateNote(base, { url: "javascript:alert(1)" }, 4000);
    assert.equal(cleared.url, null, "a bogus patched url drops to null");
    assert.equal(cleared.updatedAt, 4000);

    const noUrl = createNote({ body: "b" }, 1000, "nu");
    assert.equal(updateNote(noUrl, { url: "ftp://x.example" }, 4000).updatedAt, 1000, "null -> null is no change");

    const pinned = updateNote(base, { pinned: true }, 2000);
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.updatedAt, 2000);

    const forged = updateNote(base, { id: "evil", createdAt: 9999, updatedAt: 9999, body: "changed" }, 2000);
    assert.equal(forged.id, "n1");
    assert.equal(forged.createdAt, 1000);
    assert.equal(forged.updatedAt, 2000);
    assert.equal(forged.body, "changed");

    // A stale/backwards clock still strictly bumps past the previous updatedAt.
    assert.equal(updateNote(base, { body: "x" }, 500).updatedAt, 1001);
});

test("togglePinned flips only the flag, copies tags, and leaves timestamps alone", () => {
    const base = createNote({ body: "hi", tags: ["work"] }, 1000, "p1");
    const pinned = togglePinned(base);
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.createdAt, 1000);
    assert.equal(pinned.updatedAt, 1000);
    assert.equal(base.pinned, false, "input is not mutated");
    assert.notEqual(pinned, base);
    assert.notEqual(pinned.tags, base.tags);
    pinned.tags.push("zzz");
    assert.deepEqual(base.tags, ["work"]);
    assert.equal(togglePinned(togglePinned(base)).pinned, false);
});

function searchFixture() {
    return [
        createNote(
            { title: "Work Plans", body: "Quarterly roadmap and budgets", tags: ["work", "planning"], url: "https://example.com/work" },
            1000,
            "plan"
        ),
        createNote({ title: "Grocery list", body: "Milk and eggs", tags: ["home"], url: "https://shop.example/list" }, 1000, "food"),
        createNote({ title: "workout routine", body: "#workout Wednesday session", tags: ["fitness"], url: "https://gym.example/fit" }, 1000, "gym"),
        createNote({ title: "work notes", body: "plain text", tags: [] }, 1000, "plain"),
    ];
}

test("searchNotes: case-insensitive AND over title/body/tags/url, input order kept", () => {
    const notes = searchFixture();
    assert.deepEqual(ids(searchNotes(notes, "")), ["plan", "food", "gym", "plain"]);
    assert.deepEqual(ids(searchNotes(notes, "   ")), ["plan", "food", "gym", "plain"]);
    assert.deepEqual(ids(searchNotes(notes, "WORK")), ["plan", "gym", "plain"]);
    assert.deepEqual(ids(searchNotes(notes, "work planning")), ["plan"], "every token must match");
    assert.deepEqual(ids(searchNotes(notes, "roadmap example.com")), ["plan"], "tokens may match different fields");
    assert.deepEqual(ids(searchNotes(notes, "MILK")), ["food"]);
    assert.deepEqual(ids(searchNotes(notes, "zzz")), []);
    // Search never re-sorts: reversed input stays reversed.
    assert.deepEqual(ids(searchNotes([...notes].reverse(), "work")), ["plain", "gym", "plan"]);
});

test("searchNotes: #-prefixed tokens match tags only", () => {
    const notes = searchFixture();
    // "gym" has #workout in its body and "plain" has work in its title; neither has the tag.
    assert.deepEqual(ids(searchNotes(notes, "#WORK")), ["plan"]);
    assert.deepEqual(ids(searchNotes(notes, "#wor")), ["plan"], "substring within a tag");
    assert.deepEqual(ids(searchNotes(notes, "#work planning")), ["plan"], "#tag AND plain token");
    assert.deepEqual(ids(searchNotes(notes, "#missing")), []);
    assert.deepEqual(ids(searchNotes(notes, "#")), ["plan", "food", "gym", "plain"], "bare # is ignored");
});

test("notesForUrl matches exact canonical urls only", () => {
    const notes = [
        createNote({ body: "a", url: "https://example.com/path" }, 1, "u1"),
        createNote({ body: "b", url: "http://example.com/path" }, 1, "u2"),
        createNote({ body: "c", url: "https://example.com/other" }, 1, "u3"),
        createNote({ body: "d" }, 1, "u4"),
        { ...createNote({ body: "e" }, 1, "u5"), url: "https://EXAMPLE.com/path" },
        { id: "u6", title: "Raw", body: "f", tags: [], pinned: false, url: "https://user:pass@example.com/path", createdAt: 1, updatedAt: 1 },
        createNote({ body: "g", url: "https://root.example" }, 1, "u7"),
    ];
    assert.deepEqual(ids(notesForUrl(notes, "https://EXAMPLE.com/path")), ["u1", "u5"], "both sides canonicalized");
    assert.deepEqual(ids(notesForUrl(notes, "https://root.example")), ["u7"], "implicit trailing slash canonicalizes");
    assert.deepEqual(ids(notesForUrl(notes, "http://example.com/path")), ["u2"]);
    assert.deepEqual(notesForUrl(notes, "https://example.com/path#frag"), [], "fragment differs");
    for (const bad of ["javascript:alert(1)", "https://user:pass@example.com/path", "", null]) {
        assert.deepEqual(notesForUrl(notes, bad), [], String(bad));
    }
});

test("sortNotes: pinned first, then updatedAt desc, stable on ties, input untouched", () => {
    const mk = (id, pinned, updatedAt) => ({ id, title: id, body: id, tags: [], pinned, url: null, createdAt: 0, updatedAt });
    const input = [
        mk("a", false, 300),
        mk("b", true, 100),
        mk("c", true, 200),
        mk("d", false, 300),
        mk("e", true, 200),
        mk("f", false, 300),
    ];
    const sorted = sortNotes(input);
    assert.deepEqual(ids(sorted), ["c", "e", "b", "a", "d", "f"]);
    assert.deepEqual(ids(input), ["a", "b", "c", "d", "e", "f"], "input order unchanged");
    assert.notEqual(sorted, input);
    assert.equal(sorted[0], input[2], "results reference the input notes");
    assert.deepEqual(sortNotes([]), []);
});

test("serializeNotes/parseNotes roundtrip is sanitized, order-preserving, and idempotent", () => {
    const notes = [
        togglePinned(
            createNote({ title: "Pinned note", body: "first\nsecond", tags: ["Work", "Todo"], url: "https://example.com/a?x=1" }, 1000, "r1")
        ),
        createNote({ body: "  Derived title here\nbody", tags: ["#Home"] }, 2000, "r2"),
        createNote({ body: "" }, 3000, "r3"),
    ];
    const text = serializeNotes(notes);
    assert.equal(typeof text, "string");
    assert.deepEqual(parseNotes(text), notes);
    assert.deepEqual(ids(parseNotes(text)), ["r1", "r2", "r3"], "serialization keeps input order, not sort order");
    assert.equal(serializeNotes(parseNotes(text)), text, "re-serializing a parsed roundtrip is stable");
    assert.equal(serializeNotes([]), "[]");

    // Serializing sanitizes first, so storage never holds unsanitized data.
    assert.deepEqual(
        parseNotes(
            serializeNotes([
                { id: "x", body: "hi", evil: 1, createdAt: 5, updatedAt: 5, tags: ["#Work"], url: "javascript:x", pinned: 1 },
            ])
        ),
        [{ id: "x", title: "hi", body: "hi", tags: ["work"], pinned: false, url: null, createdAt: 5, updatedAt: 5 }]
    );
});
