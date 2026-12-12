import assert from "node:assert/strict";
import { test } from "node:test";
import {
    canEndTask,
    estimateMemoryMb,
    filterTaskRows,
    formatMemoryMb,
    sanitizeTaskRows,
    sortTaskRows,
    summarizeTasks,
} from "./taskManager.ts";

const row = (overrides = {}) => ({
    id: "row-1",
    kind: "tab",
    title: "Example tab",
    cpuPercent: 0,
    memoryMb: 90,
    audible: false,
    pinned: false,
    discarded: false,
    loading: false,
    ...overrides,
});

test("estimateMemoryMb orders discarded < normal < audible+loading", () => {
    const discarded = estimateMemoryMb({ kind: "tab", discarded: true });
    const normal = estimateMemoryMb({ kind: "tab" });
    const audibleLoading = estimateMemoryMb({ kind: "tab", audible: true, loading: true });
    assert.equal(discarded, 4);
    assert.equal(normal, 90);
    assert.equal(audibleLoading, 165);
    assert.ok(discarded < normal && normal < audibleLoading);
    // Audible/loading/pinned bonuses do not resurrect a discarded tab.
    assert.equal(
        estimateMemoryMb({ kind: "tab", discarded: true, audible: true, loading: true, pinned: true }),
        4,
    );
    assert.equal(estimateMemoryMb({ kind: "tab", audible: true }), 135);
    assert.equal(estimateMemoryMb({ kind: "tab", loading: true }), 120);
});

test("estimateMemoryMb uses kind bases and a small pinned retention overhead", () => {
    assert.equal(estimateMemoryMb({ kind: "extension" }), 35);
    assert.equal(estimateMemoryMb({ kind: "workspace" }), 60);
    assert.equal(estimateMemoryMb({ kind: "tab", pinned: true }), 98);
    assert.equal(estimateMemoryMb({ kind: "extension", discarded: true }), 2);
    assert.equal(estimateMemoryMb({ kind: "workspace", discarded: true }), 3);
    // Unknown kinds fall back to the tab base rather than throwing.
    assert.equal(estimateMemoryMb({ kind: "process" }), 90);
    assert.equal(estimateMemoryMb({}), 90);
});

test("estimateMemoryMb prefers a provided memory value, clamped to 1..4096", () => {
    assert.equal(estimateMemoryMb({ kind: "tab", memoryMb: 5000 }), 4096);
    assert.equal(estimateMemoryMb({ kind: "tab", memoryMb: 0 }), 1);
    assert.equal(estimateMemoryMb({ kind: "tab", memoryMb: -25 }), 1);
    assert.equal(estimateMemoryMb({ kind: "tab", memoryMb: 850 }), 850);
    assert.equal(estimateMemoryMb({ kind: "tab", memoryMb: 850.6 }), 851);
    // Provided values win even over the discarded residue rule.
    assert.equal(estimateMemoryMb({ kind: "tab", discarded: true, memoryMb: 900 }), 900);
    // Non-finite / non-number values are ignored and fall back to the heuristic.
    assert.equal(estimateMemoryMb({ kind: "tab", memoryMb: Number.NaN }), 90);
    assert.equal(estimateMemoryMb({ kind: "tab", memoryMb: Number.POSITIVE_INFINITY }), 90);
    assert.equal(estimateMemoryMb({ kind: "tab", memoryMb: "850" }), 90);
});

test("sanitizeTaskRows resolves defaults and fallbacks", () => {
    const rows = sanitizeTaskRows([
        null,
        "not-a-row",
        { id: "a", kind: "extension", title: "  Ext  ", host: "ext.example", memoryMb: 5000, cpuPercent: -3 },
        { kind: "mystery", title: "   ", host: "example.com", cpuPercent: Number.NaN, audible: 1 },
        { id: 42, title: 123, host: 456, lastActiveAt: -10 },
        { id: "d", kind: "tab", title: "Discarded", discarded: true },
    ]);
    assert.equal(rows.length, 4);
    assert.deepEqual(rows[0], {
        id: "a",
        kind: "extension",
        title: "Ext",
        host: "ext.example",
        cpuPercent: 0,
        memoryMb: 4096,
        audible: false,
        pinned: false,
        discarded: false,
        loading: false,
    });
    // Unknown kind defaults to tab; blank title falls back to host; cpu NaN -> 0.
    assert.equal(rows[1].id, "task-4");
    assert.equal(rows[1].kind, "tab");
    assert.equal(rows[1].title, "example.com");
    assert.equal(rows[1].cpuPercent, 0);
    assert.equal(rows[1].audible, false);
    assert.equal(rows[1].memoryMb, 90);
    // Non-string title/host fall back to "Untitled" and host is omitted entirely.
    assert.equal(rows[2].id, "42");
    assert.equal(rows[2].title, "Untitled");
    assert.equal("host" in rows[2], false);
    assert.equal(rows[2].lastActiveAt, 0);
    // Discarded rows resolve to the small residue estimate.
    assert.equal(rows[3].discarded, true);
    assert.equal(rows[3].memoryMb, 4);
});

test("sanitizeTaskRows truncates titles to 200 chars and caps at 100 rows", () => {
    const [long] = sanitizeTaskRows([{ id: "x", kind: "tab", title: "a".repeat(250) }]);
    assert.equal(long.title.length, 200);
    const many = sanitizeTaskRows(
        Array.from({ length: 105 }, (_, index) => ({ id: `t-${index}`, kind: "tab", title: `Tab ${index}` })),
    );
    assert.equal(many.length, 100);
    assert.equal(many[99].id, "t-99");
    assert.deepEqual(sanitizeTaskRows("nope"), []);
    assert.deepEqual(sanitizeTaskRows(null), []);
    assert.deepEqual(sanitizeTaskRows(undefined), []);
});

test("sanitizeTaskRows does not mutate its input", () => {
    const entry = Object.freeze({ id: "f", kind: "tab", title: "Frozen", cpuPercent: 5 });
    const [resolved] = sanitizeTaskRows([entry]);
    assert.equal(resolved.title, "Frozen");
    assert.equal(resolved.cpuPercent, 5);
    assert.equal("memoryMb" in entry, false);
});

test("sortTaskRows is stable in both directions and non-mutating", () => {
    const rows = [
        row({ id: "a", memoryMb: 100 }),
        row({ id: "b", memoryMb: 100 }),
        row({ id: "c", memoryMb: 100 }),
        row({ id: "big", memoryMb: 300 }),
        row({ id: "small", memoryMb: 10 }),
    ];
    const asc = sortTaskRows(rows, "memoryMb", "asc");
    assert.deepEqual(asc.map((entry) => entry.id), ["small", "a", "b", "c", "big"]);
    const desc = sortTaskRows(rows, "memoryMb", "desc");
    // Equal keys keep original relative order even when descending.
    assert.deepEqual(desc.map((entry) => entry.id), ["big", "a", "b", "c", "small"]);
    assert.deepEqual(rows.map((entry) => entry.id), ["a", "b", "c", "big", "small"]);
    assert.notEqual(asc, rows);
});

test("sortTaskRows supports cpuPercent, title, and lastActiveAt keys", () => {
    const rows = [
        row({ id: "beta-1", title: "Beta", cpuPercent: 5, lastActiveAt: 100 }),
        row({ id: "alpha", title: "alpha", cpuPercent: 50, lastActiveAt: 300 }),
        row({ id: "beta-2", title: "beta", cpuPercent: 5 }),
    ];
    assert.deepEqual(
        sortTaskRows(rows, "cpuPercent", "desc").map((entry) => entry.id),
        ["alpha", "beta-1", "beta-2"],
    );
    // Case-insensitive title sort; "Beta"/"beta" tie keeps input order.
    assert.deepEqual(
        sortTaskRows(rows, "title", "asc").map((entry) => entry.id),
        ["alpha", "beta-1", "beta-2"],
    );
    assert.deepEqual(
        sortTaskRows(rows, "title", "desc").map((entry) => entry.id),
        ["beta-1", "beta-2", "alpha"],
    );
    // Missing lastActiveAt counts as 0, so it sorts last descending.
    assert.deepEqual(
        sortTaskRows(rows, "lastActiveAt", "desc").map((entry) => entry.id),
        ["alpha", "beta-1", "beta-2"],
    );
    // Defaults: memoryMb descending, title ascending.
    assert.deepEqual(
        sortTaskRows(rows).map((entry) => entry.id),
        ["beta-1", "alpha", "beta-2"],
    );
    assert.deepEqual(
        sortTaskRows(rows, "title").map((entry) => entry.id),
        ["alpha", "beta-1", "beta-2"],
    );
    assert.deepEqual(sortTaskRows(null, "memoryMb", "asc"), []);
});

test("filterTaskRows matches title/host/kind case-insensitively", () => {
    const rows = [
        row({ id: "1", kind: "tab", title: "GitHub - Repo", host: "github.com" }),
        row({ id: "2", kind: "extension", title: "Ad Blocker", host: "extensions.example" }),
        row({ id: "3", kind: "workspace", title: "Research", host: "wiki.example" }),
    ];
    assert.deepEqual(filterTaskRows(rows, "git").map((entry) => entry.id), ["1"]);
    assert.deepEqual(filterTaskRows(rows, "EXAMPLE").map((entry) => entry.id), ["2", "3"]);
    assert.deepEqual(filterTaskRows(rows, " ext ").map((entry) => entry.id), ["2"]);
    assert.deepEqual(filterTaskRows(rows, "TAB").map((entry) => entry.id), ["1"]);
    assert.deepEqual(filterTaskRows(rows, "work").map((entry) => entry.id), ["3"]);
    assert.deepEqual(filterTaskRows(rows, "missing"), []);
    const all = filterTaskRows(rows, "  ");
    assert.deepEqual(all.map((entry) => entry.id), ["1", "2", "3"]);
    assert.notEqual(all, rows);
    assert.deepEqual(filterTaskRows(rows, null).map((entry) => entry.id), ["1", "2", "3"]);
    assert.deepEqual(filterTaskRows(null, "x"), []);
});

test("summarizeTasks totals counts, memory, cpu, audible, and discarded", () => {
    const summary = summarizeTasks([
        row({ id: "t1", kind: "tab", memoryMb: 100, cpuPercent: 10.5, audible: true }),
        row({ id: "t2", kind: "tab", memoryMb: 4, cpuPercent: 0, discarded: true }),
        row({ id: "e1", kind: "extension", memoryMb: 50, cpuPercent: 2.25, audible: true }),
        row({ id: "w1", kind: "workspace", memoryMb: 60, cpuPercent: 0 }),
    ]);
    assert.deepEqual(summary, {
        count: 4,
        tabs: 2,
        extensions: 1,
        totalMemoryMb: 214,
        totalCpuPercent: 12.75,
        audibleCount: 2,
        discardedCount: 1,
    });
    assert.deepEqual(summarizeTasks([]), {
        count: 0,
        tabs: 0,
        extensions: 0,
        totalMemoryMb: 0,
        totalCpuPercent: 0,
        audibleCount: 0,
        discardedCount: 0,
    });
    assert.deepEqual(summarizeTasks(null), summarizeTasks([]));
});

test("summarizeTasks estimates memory when absent and clamps invalid values", () => {
    const summary = summarizeTasks([
        { id: "raw", kind: "tab", title: "Raw" },
        row({ id: "bad", memoryMb: -5, cpuPercent: -3 }),
    ]);
    assert.equal(summary.count, 2);
    assert.equal(summary.totalMemoryMb, 91);
    assert.equal(summary.totalCpuPercent, 0);
});

test("canEndTask allows normal tabs/extensions, including pinned and loading", () => {
    assert.deepEqual(canEndTask(row({ kind: "tab" })), { ok: true });
    assert.deepEqual(canEndTask(row({ kind: "tab", pinned: true })), { ok: true });
    assert.deepEqual(canEndTask(row({ kind: "tab", loading: true, audible: true })), { ok: true });
    assert.deepEqual(canEndTask(row({ kind: "extension" })), { ok: true });
});

test("canEndTask refuses discarded tasks, workspaces, and unknown tasks", () => {
    const discardedTab = canEndTask(row({ kind: "tab", discarded: true }));
    assert.equal(discardedTab.ok, false);
    assert.match(discardedTab.reason, /already unloaded/);
    assert.equal(canEndTask(row({ kind: "extension", discarded: true })).ok, false);
    const workspace = canEndTask(row({ kind: "workspace" }));
    assert.equal(workspace.ok, false);
    assert.match(workspace.reason, /cannot be ended directly/);
    assert.match(canEndTask(row({ kind: "workspace", discarded: true })).reason, /already unloaded/);
    assert.equal(canEndTask(null).ok, false);
    assert.match(canEndTask(undefined).reason, /not found/);
    assert.equal(canEndTask({ id: "x", kind: "process", title: "Mystery" }).ok, false);
});

test("formatMemoryMb formats MB below 1024 and GB from 1024 up", () => {
    assert.equal(formatMemoryMb(0), "0 MB");
    assert.equal(formatMemoryMb(1), "1 MB");
    assert.equal(formatMemoryMb(850), "850 MB");
    assert.equal(formatMemoryMb(850.4), "850 MB");
    assert.equal(formatMemoryMb(1023), "1023 MB");
    assert.equal(formatMemoryMb(1023.4), "1023 MB");
    assert.equal(formatMemoryMb(1023.6), "1.0 GB");
    assert.equal(formatMemoryMb(1024), "1.0 GB");
    assert.equal(formatMemoryMb(1228.8), "1.2 GB");
    assert.equal(formatMemoryMb(1536), "1.5 GB");
    assert.equal(formatMemoryMb(20480), "20.0 GB");
});

test("formatMemoryMb treats invalid input as 0 MB", () => {
    assert.equal(formatMemoryMb(-10), "0 MB");
    assert.equal(formatMemoryMb(Number.NaN), "0 MB");
    assert.equal(formatMemoryMb(Number.POSITIVE_INFINITY), "0 MB");
    assert.equal(formatMemoryMb("850"), "0 MB");
});
