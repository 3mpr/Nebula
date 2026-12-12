import assert from "node:assert/strict";
import test from "node:test";
import {
    createSnapshot,
    deleteSnapshot,
    diffSnapshot,
    duplicateSnapshot,
    MAX_PAGES_PER_SNAPSHOT,
    MAX_SNAPSHOTS,
    parseSessionSnapshots,
    renameSnapshot,
    restorePlan,
    serializeSessionSnapshots,
} from "./sessionSnapshots.ts";

const page = (host, extra = {}) => ({
    url: `https://${host}/`,
    title: host,
    visitedAt: 1,
    ...extra,
});

const rawSnapshot = (id, pages, extra = {}) => ({
    id,
    name: `${id} name`,
    createdAt: 10,
    pages,
    activeIndex: 0,
    ...extra,
});

test("createSnapshot deduplicates by URL, clamps activeIndex, and drops page active flags", () => {
    const snapshot = createSnapshot(
        "  Morning\t Pages ",
        [
            page("a.example", { title: "First", active: true, pinned: true, zoom: 999 }),
            page("b.example", { title: "B" }),
            { url: "https://a.example", title: "Duplicate", visitedAt: 2 },
            { url: "https://user:pass@c.example/", title: "Creds", visitedAt: 3 },
            { url: "javascript:alert(1)", title: "XSS", visitedAt: 4 },
            page("c.example", { title: "C", groupColor: "plaid" }),
        ],
        { now: 1000, id: "snap-1", activeIndex: 99 },
    );
    assert.equal(snapshot.id, "snap-1");
    assert.equal(snapshot.name, "Morning Pages");
    assert.equal(snapshot.createdAt, 1000);
    assert.equal(snapshot.activeIndex, 2, "out-of-range activeIndex clamps to the last page");
    assert.deepEqual(
        snapshot.pages.map((entry) => entry.url),
        ["https://a.example/", "https://b.example/", "https://c.example/"],
    );
    assert.equal(snapshot.pages[0].title, "First", "first page per URL wins");
    assert.equal(snapshot.pages[0].zoom, 200);
    assert.equal("active" in snapshot.pages[0], false, "per-page active flags are not supported");
    assert.equal("groupColor" in snapshot.pages[2], false, "non-whitelisted groupColor is dropped");

    assert.equal(
        createSnapshot("x", [page("a.example")], { now: 1, id: "i", activeIndex: Number.NaN }).activeIndex,
        0,
        "NaN activeIndex repairs to 0",
    );
    assert.equal(
        createSnapshot("x", [page("a.example"), page("b.example")], { activeIndex: 1.9 }).activeIndex,
        1,
        "fractional activeIndex truncates",
    );
    assert.equal(createSnapshot("x", [page("a.example")], { activeIndex: -3 }).activeIndex, 0);
});

test("createSnapshot returns null for empty/invalid pages and caps pages, name, and defaults", () => {
    assert.equal(createSnapshot("x", [], { now: 1, id: "i" }), null);
    assert.equal(createSnapshot("x", [{ url: "data:text/html,hi" }], { now: 1, id: "i" }), null);
    assert.equal(createSnapshot("x", null, { now: 1, id: "i" }), null);

    const many = Array.from({ length: 30 }, (_, index) => page(`p${index}.example`));
    const capped = createSnapshot("x".repeat(60), many, { now: 5, id: "cap" });
    assert.equal(MAX_PAGES_PER_SNAPSHOT, 24);
    assert.equal(capped.pages.length, 24, "pages capped above browserData MAX_TABS at 24");
    assert.equal(capped.name.length, 48, "snapshot names cap at 48 chars");

    const untitled = createSnapshot("   ", [page("a.example")], { now: 5, id: "u" });
    assert.equal(untitled.name, "Untitled snapshot");

    const generated = createSnapshot("auto", [page("a.example")]);
    assert.ok(typeof generated.id === "string" && generated.id.length > 0);
    assert.ok(Number.isFinite(generated.createdAt) && generated.createdAt >= 0);
});

test("parseSessionSnapshots sanitizes session metadata like browserData and drops bogus entries", () => {
    const parsed = parseSessionSnapshots([
        {
            id: "snap-1",
            name: "  Work\t Session  ",
            createdAt: 123,
            activeIndex: 0,
            pages: [
                {
                    url: "https://a.example/",
                    title: "A",
                    visitedAt: 1,
                    pinned: true,
                    groupColor: "cyan",
                    groupName: "  My\t\"Work\"  Group\\1  ",
                    zoom: 999,
                    discarded: true,
                    collapsed: true,
                    active: true,
                    folder: "Work",
                    evil: "<x>",
                },
                {
                    url: "https://b.example/",
                    visitedAt: -5,
                    pinned: 1,
                    groupColor: "plaid",
                    groupName: "   ",
                    zoom: "loud",
                    discarded: 1,
                    collapsed: "yes",
                },
                { url: "https://a.example", title: "Duplicate", visitedAt: 9 },
                { url: "https://u:p@c.example/", title: "Creds", visitedAt: 1 },
                { url: "javascript:alert(1)", title: "XSS", visitedAt: 1 },
                {
                    url: "https://d.example/",
                    title: "x".repeat(300),
                    visitedAt: 7,
                    groupName: "g".repeat(40),
                    zoom: 10,
                },
            ],
        },
        rawSnapshot("snap-1", [page("dup.example")]),
        { name: "no id", pages: [page("noid.example")] },
        rawSnapshot("empty", [{ url: "ftp://x.example/", title: "FTP", visitedAt: 1 }]),
        null,
        "bogus",
    ]);
    assert.equal(parsed.length, 1, "duplicate ids, id-less, page-less, and non-object entries drop");
    assert.equal(parsed[0].name, "Work Session");
    assert.equal(parsed[0].pages.length, 3);
    assert.deepEqual(parsed[0].pages[0], {
        url: "https://a.example/",
        title: "A",
        visitedAt: 1,
        pinned: true,
        groupColor: "cyan",
        groupName: "My Work Group 1",
        zoom: 200,
        discarded: true,
        collapsed: true,
    });
    assert.deepEqual(parsed[0].pages[1], {
        url: "https://b.example/",
        title: "b.example",
        visitedAt: 0,
    });
    assert.equal(parsed[0].pages[2].title.length, 200, "titles cap at 200 chars");
    assert.equal(parsed[0].pages[2].groupName.length, 32, "group names cap at 32 chars");
    assert.equal(parsed[0].pages[2].zoom, 50, "zoom clamps at 50");
});

test("parseSessionSnapshots repairs activeIndex, dedupes ids first-wins, keeps order, and caps", () => {
    const threePages = [page("a.example"), page("b.example"), page("c.example")];
    const parsed = parseSessionSnapshots([
        rawSnapshot("high", threePages, { createdAt: 30, activeIndex: 999 }),
        rawSnapshot("low", threePages, { createdAt: 20, activeIndex: -4 }),
        rawSnapshot("nan", threePages, { createdAt: 10, activeIndex: Number.NaN }),
        rawSnapshot("frac", threePages, { activeIndex: 1.9 }),
        rawSnapshot("missing", threePages, { activeIndex: undefined }),
        rawSnapshot("infinite", threePages, { activeIndex: Infinity }),
    ]);
    assert.deepEqual(
        parsed.map((snapshot) => snapshot.id),
        ["high", "low", "nan", "frac", "missing", "infinite"],
        "input order is preserved (no sorting by createdAt)",
    );
    assert.deepEqual(
        parsed.map((snapshot) => snapshot.activeIndex),
        [2, 0, 0, 1, 0, 0],
        "out-of-range clamps exactly; NaN/missing/Infinity repair to 0",
    );

    const many = Array.from({ length: 25 }, (_, index) =>
        rawSnapshot(`snap-${index}`, [page(`p${index}.example`)]),
    );
    const capped = parseSessionSnapshots(many);
    assert.equal(MAX_SNAPSHOTS, 20);
    assert.equal(capped.length, 20);
    assert.equal(capped[0].id, "snap-0");
    assert.equal(capped.at(-1).id, "snap-19");
});

test("renameSnapshot and deleteSnapshot are pure and handle not-found ids", () => {
    const first = createSnapshot("One", [page("a.example")], { now: 1, id: "snap-1" });
    const second = createSnapshot("Two", [page("b.example")], { now: 2, id: "snap-2" });
    const list = [first, second];

    const renamed = renameSnapshot(list, "snap-1", "  Renamed\t Session  ");
    assert.equal(renamed.length, 2);
    assert.equal(renamed[0].name, "Renamed Session");
    assert.equal(renamed[1].name, "Two");
    assert.equal(list[0].name, "One", "input list is not mutated");

    assert.equal(renameSnapshot(list, "snap-1", "y".repeat(60))[0].name.length, 48);
    assert.deepEqual(renameSnapshot(list, "snap-1", "   "), list, "blank names do not rename");
    assert.deepEqual(renameSnapshot(list, "missing", "Nope"), list, "unknown id leaves list unchanged");

    const remaining = deleteSnapshot(list, "snap-2");
    assert.deepEqual(
        remaining.map((snapshot) => snapshot.id),
        ["snap-1"],
    );
    assert.equal(list.length, 2, "input list is not mutated");
    assert.deepEqual(deleteSnapshot(list, "missing"), list, "unknown id leaves list unchanged");
});

test("duplicateSnapshot appends (copy), truncates long names, and copies pages", () => {
    const source = createSnapshot("Morning", [page("a.example"), page("b.example")], {
        now: 100,
        id: "snap-1",
        activeIndex: 1,
    });
    const copy = duplicateSnapshot(source, 200, "snap-2");
    assert.equal(copy.id, "snap-2");
    assert.equal(copy.name, "Morning (copy)");
    assert.equal(copy.createdAt, 200);
    assert.equal(copy.activeIndex, 1);
    assert.deepEqual(copy.pages, source.pages);
    assert.notEqual(copy.pages, source.pages);
    assert.notEqual(copy.pages[0], source.pages[0]);
    copy.pages[0].title = "Changed";
    assert.equal(source.pages[0].title, "a.example", "duplicate pages are deep-enough copies");

    assert.equal(duplicateSnapshot(copy, 300, "snap-3").name, "Morning (copy) (copy)");

    const longSource = createSnapshot("x".repeat(48), [page("a.example")], { now: 1, id: "long" });
    const longCopy = duplicateSnapshot(longSource, 2, "long-copy");
    assert.equal(longCopy.name.length, 48);
    assert.ok(longCopy.name.endsWith(" (copy)"));

    assert.equal(duplicateSnapshot(null, 1, "x"), null);
    assert.equal(duplicateSnapshot({ id: "x", name: "Empty", createdAt: 1, pages: [] }, 1, "y"), null);
});

test("diffSnapshot splits added/removed/kept by canonical URL", () => {
    const snapshot = createSnapshot(
        "Snap",
        [page("a.example"), page("b.example"), page("c.example")],
        { now: 1, id: "snap-1" },
    );
    const diff = diffSnapshot(snapshot, [
        { url: "https://b.example" },
        { url: "https://d.example/" },
        { url: "https://a.example" },
        { url: "https://b.example/" },
        { url: "javascript:alert(1)" },
    ]);
    assert.deepEqual(diff, {
        added: ["https://c.example/"],
        removed: ["https://d.example/"],
        kept: ["https://a.example/", "https://b.example/"],
    });

    assert.deepEqual(diffSnapshot(snapshot, []), {
        added: ["https://a.example/", "https://b.example/", "https://c.example/"],
        removed: [],
        kept: [],
    });
    assert.deepEqual(diffSnapshot(null, [{ url: "https://a.example" }]), {
        added: [],
        removed: ["https://a.example/"],
        kept: [],
    });
});

test("restorePlan returns ordered copies with a clamped activeIndex", () => {
    const snapshot = createSnapshot("Snap", [page("a.example"), page("b.example")], {
        now: 1,
        id: "snap-1",
        activeIndex: 1,
    });
    const plan = restorePlan(snapshot);
    assert.deepEqual(plan, { pages: snapshot.pages, activeIndex: 1 });
    assert.notEqual(plan.pages, snapshot.pages);
    plan.pages[0].title = "Changed";
    plan.pages.push(page("extra.example"));
    assert.equal(snapshot.pages[0].title, "a.example", "plan mutations do not leak into the snapshot");
    assert.equal(snapshot.pages.length, 2);

    assert.deepEqual(restorePlan({ id: "x", pages: [page("b.example")], activeIndex: 99 }), {
        pages: [{ url: "https://b.example/", title: "b.example", visitedAt: 1 }],
        activeIndex: 0,
    });
    assert.deepEqual(restorePlan(null), { pages: [], activeIndex: 0 });
});

test("serializeSessionSnapshots round-trips through parseSessionSnapshots", () => {
    const first = createSnapshot("One", [page("a.example", { pinned: true, zoom: 75 })], {
        now: 10,
        id: "snap-1",
    });
    const second = duplicateSnapshot(first, 20, "snap-2");
    const snapshots = [first, second];

    const serialized = serializeSessionSnapshots(snapshots);
    assert.equal(typeof serialized, "string");
    assert.ok(Array.isArray(JSON.parse(serialized)));
    assert.deepEqual(parseSessionSnapshots(serialized), snapshots);

    const bogusIncluded = serializeSessionSnapshots([first, { id: "", pages: [] }, null]);
    assert.deepEqual(parseSessionSnapshots(bogusIncluded), [first]);

    assert.deepEqual(parseSessionSnapshots("not json"), []);
    assert.deepEqual(parseSessionSnapshots(""), []);
    assert.deepEqual(parseSessionSnapshots(null), []);
    assert.deepEqual(parseSessionSnapshots(42), []);
    assert.deepEqual(
        parseSessionSnapshots({ snapshots: [rawSnapshot("env", [page("a.example")])] }).map(
            (snapshot) => snapshot.id,
        ),
        ["env"],
        "envelope objects with a snapshots array are accepted",
    );
});
