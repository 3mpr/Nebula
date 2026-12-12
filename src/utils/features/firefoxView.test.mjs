import assert from "node:assert/strict";
import { test } from "node:test";
import {
    MAX_VIEW_ENTRIES,
    groupViewEntries,
    mergeViewEntries,
    parseViewEntries,
    relativeDayLabel,
    searchViewEntries,
} from "./firefoxView.ts";

// All timestamps are built from local Date components and `now` is midday,
// so calendar-day expectations hold in any timezone.
const NOW = new Date(2026, 5, 15, 12, 0, 0, 0).getTime(); // 15 Jun 2026, noon local
const at = (month, day, hour = 12, minute = 0, second = 0) =>
    new Date(2026, month, day, hour, minute, second, 0).getTime();
const entry = (overrides = {}) => ({
    url: "https://example.com/page",
    title: "Example page",
    visitedAt: NOW,
    kind: "history",
    ...overrides,
});
const labels = (groups) => groups.map((group) => group.label);

test("parseViewEntries keeps only credential-free http/https URLs, canonicalized", () => {
    const parsed = parseViewEntries([
        entry({ url: "https://example.com/a" }),
        entry({ url: "http://example.com/b" }),
        entry({ url: "HTTPS://EXAMPLE.COM/Cased" }),
        entry({ url: "  https://example.com/trimmed  " }),
        entry({ url: "javascript:alert(1)" }),
        entry({ url: "data:text/html,hello" }),
        entry({ url: "file:///etc/hosts" }),
        entry({ url: "ftp://example.com/file" }),
        entry({ url: "sf://history" }),
        entry({ url: "//example.com/no-scheme" }),
        entry({ url: "/relative/path" }),
        entry({ url: "example.com/no-scheme" }),
        entry({ url: "https://user:secret@example.com/creds" }),
        entry({ url: "https://user@example.com/user-only" }),
        entry({ url: "" }),
        entry({ url: "   " }),
        entry({ url: 42 }),
        entry({ url: null }),
        entry({ url: `https://example.com/${"x".repeat(4096)}` }),
        null,
        undefined,
        "https://example.com/string-entry",
        [entry()],
        {},
    ]);
    assert.deepEqual(parsed.map((item) => item.url), [
        "https://example.com/a",
        "http://example.com/b",
        "https://example.com/Cased",
        "https://example.com/trimmed",
    ]);
    assert.ok(!JSON.stringify(parsed).includes("secret"), "credentials never survive into output");
});

test("parseViewEntries rejects non-array input", () => {
    for (const raw of [null, undefined, {}, "https://example.com/", 42, true]) {
        assert.deepEqual(parseViewEntries(raw), []);
    }
});

test("parseViewEntries falls back to hostname and truncates titles at 200 chars", () => {
    const parsed = parseViewEntries([
        entry({ url: "https://sub.example.org/a", title: "  Padded title  ", visitedAt: 400 }),
        entry({ url: "https://example.org/b", title: "", visitedAt: 300 }),
        entry({ url: "https://example.net/c", title: "   ", visitedAt: 200 }),
        entry({ url: "https://example.com/d", title: 42, visitedAt: 100 }),
        entry({ url: "https://example.io/e", title: undefined, visitedAt: 50 }),
        entry({ url: "https://example.dev/f", title: "a".repeat(250), visitedAt: 10 }),
    ]);
    const byUrl = new Map(parsed.map((item) => [item.url, item]));
    assert.equal(byUrl.get("https://sub.example.org/a").title, "Padded title");
    assert.equal(byUrl.get("https://example.org/b").title, "example.org");
    assert.equal(byUrl.get("https://example.net/c").title, "example.net");
    assert.equal(byUrl.get("https://example.com/d").title, "example.com");
    assert.equal(byUrl.get("https://example.io/e").title, "example.io");
    assert.equal(byUrl.get("https://example.dev/f").title, "a".repeat(200));
});

test("parseViewEntries sanitizes kind, visitedAt, and id", () => {
    const parsed = parseViewEntries([
        entry({ url: "https://a.example/1", kind: "closed-tab", visitedAt: 500, id: " tab-1 " }),
        entry({ url: "https://a.example/2", kind: "snapshot", visitedAt: 400, id: 42 }),
        entry({ url: "https://a.example/3", kind: "bogus", visitedAt: 300 }),
        entry({ url: "https://a.example/4", visitedAt: -5 }),
        entry({ url: "https://a.example/5", visitedAt: Number.NaN }),
        entry({ url: "https://a.example/6", visitedAt: "123", id: { nested: true } }),
        entry({ url: "https://a.example/7", visitedAt: Infinity, id: "   " }),
    ]);
    assert.deepEqual(parsed.map((item) => item.kind), [
        "closed-tab", "snapshot", "history", "history", "history", "history", "history",
    ]);
    assert.equal(parsed[0].id, "tab-1");
    assert.equal(parsed[1].id, "42");
    assert.equal(parsed[0].visitedAt, 500);
    // Negative, non-numeric, and infinite visitedAt all clamp to 0; order of
    // the 0 group stays in first-seen order (stable sort).
    assert.deepEqual(parsed.slice(2).map((item) => item.visitedAt), [300, 0, 0, 0, 0]);
    for (const item of parsed.slice(2)) assert.ok(!("id" in item), "bogus ids are omitted, not undefined");
});

test("parseViewEntries dedupes by url+kind keeping the newest visitedAt", () => {
    const parsed = parseViewEntries([
        entry({ url: "https://example.com/dup", title: "Old", visitedAt: 100, kind: "history" }),
        entry({ url: "HTTPS://EXAMPLE.COM/dup", title: "New", visitedAt: 200, kind: "history" }),
        entry({ url: "https://example.com/dup", title: "Closed copy", visitedAt: 50, kind: "closed-tab" }),
        entry({ url: "https://example.com/tie", title: "First", visitedAt: 150, kind: "history" }),
        entry({ url: "https://example.com/tie", title: "Second", visitedAt: 150, kind: "history" }),
    ]);
    assert.equal(parsed.length, 3);
    const historyDup = parsed.find((item) => item.url === "https://example.com/dup" && item.kind === "history");
    assert.equal(historyDup.title, "New");
    assert.equal(historyDup.visitedAt, 200);
    assert.ok(parsed.some((item) => item.kind === "closed-tab" && item.title === "Closed copy"),
        "same url under a different kind is a distinct entry");
    assert.equal(parsed.find((item) => item.url.endsWith("/tie")).title, "First",
        "equal visitedAt keeps the first occurrence");
});

test("parseViewEntries sorts newest first and caps at 500 newest entries", () => {
    const raw = Array.from({ length: 600 }, (_, index) => entry({
        url: `https://example.com/p${index}`,
        title: `Page ${index}`,
        visitedAt: index,
    }));
    const parsed = parseViewEntries(raw);
    assert.equal(parsed.length, MAX_VIEW_ENTRIES);
    assert.equal(parsed[0].visitedAt, 599);
    assert.equal(parsed.at(-1).visitedAt, 100);
    assert.ok(parsed.every((item, index) => index === 0 || parsed[index - 1].visitedAt >= item.visitedAt));
});

test("parseViewEntries does not mutate its input", () => {
    const raw = [entry({ url: "HTTPS://EXAMPLE.COM/Mixed", title: "  spaced  " })];
    const snapshot = JSON.stringify(raw);
    const parsed = parseViewEntries(raw);
    assert.equal(JSON.stringify(raw), snapshot);
    assert.notEqual(parsed[0], raw[0]);
});

test("groupViewEntries buckets by local calendar day with future clamped to Today", () => {
    const groups = groupViewEntries([
        entry({ url: "https://x.example/old", visitedAt: at(5, 7, 23, 59) }), // 8 days ago
        entry({ url: "https://x.example/seven-start", visitedAt: at(5, 8, 0, 0) }), // exactly 7 calendar days ago
        entry({ url: "https://x.example/today-early", visitedAt: at(5, 15, 0, 0) }),
        entry({ url: "https://x.example/yesterday-late", visitedAt: at(5, 14, 23, 59, 59) }),
        entry({ url: "https://x.example/future-tomorrow", visitedAt: at(5, 16, 9) }),
        entry({ url: "https://x.example/last7-mid", visitedAt: at(5, 12, 18) }), // 3 days ago
        entry({ url: "https://x.example/yesterday-start", visitedAt: at(5, 14, 0, 0) }),
        entry({ url: "https://x.example/today-late", visitedAt: at(5, 15, 18) }),
        entry({ url: "https://x.example/future-far", visitedAt: new Date(2027, 0, 1, 12).getTime() }),
        entry({ url: "https://x.example/ancient", visitedAt: at(0, 12) }),
        entry({ url: "https://x.example/seven-late", visitedAt: at(5, 8, 23, 59) }),
    ], NOW);
    assert.deepEqual(labels(groups), ["Today", "Yesterday", "Last 7 days", "Older"]);
    const urls = (label) => groups.find((group) => group.label === label).entries.map((item) => item.url);
    assert.deepEqual(urls("Today"), [
        "https://x.example/future-far",
        "https://x.example/future-tomorrow",
        "https://x.example/today-late",
        "https://x.example/today-early",
    ]);
    assert.deepEqual(urls("Yesterday"), [
        "https://x.example/yesterday-late",
        "https://x.example/yesterday-start",
    ]);
    assert.deepEqual(urls("Last 7 days"), [
        "https://x.example/last7-mid",
        "https://x.example/seven-late",
        "https://x.example/seven-start",
    ]);
    assert.deepEqual(urls("Older"), [
        "https://x.example/old",
        "https://x.example/ancient",
    ]);
});

test("groupViewEntries omits empty buckets and handles empty/invalid input", () => {
    assert.deepEqual(groupViewEntries([], NOW), []);
    assert.deepEqual(labels(groupViewEntries([entry({ visitedAt: NOW })], NOW)), ["Today"]);
    const oldOnly = groupViewEntries([
        entry({ url: "https://x.example/ancient", visitedAt: at(0, 12) }),
    ], NOW);
    assert.deepEqual(labels(oldOnly), ["Older"]);
    // Invalid injected now: everything is Older, still newest-first.
    const invalidNow = groupViewEntries([
        entry({ url: "https://x.example/a", visitedAt: 100 }),
        entry({ url: "https://x.example/b", visitedAt: 200 }),
    ], Number.NaN);
    assert.deepEqual(labels(invalidNow), ["Older"]);
    assert.deepEqual(invalidNow[0].entries.map((item) => item.visitedAt), [200, 100]);
});

test("groupViewEntries accepts a Date now, sanitizes raw entries, and does not mutate input order", () => {
    const raw = [
        entry({ url: "https://x.example/old", visitedAt: at(5, 1) }),
        entry({ url: "javascript:alert(1)", visitedAt: NOW }),
        entry({ url: "https://x.example/new", visitedAt: NOW }),
        entry({ url: "https://x.example/new", visitedAt: NOW - 1000, title: "Stale duplicate" }),
    ];
    const before = raw.map((item) => item.url);
    const groups = groupViewEntries(raw, new Date(NOW));
    assert.deepEqual(labels(groups), ["Today", "Older"]);
    assert.equal(groups[0].entries.length, 1, "bogus URLs dropped and duplicates collapsed");
    assert.deepEqual(raw.map((item) => item.url), before, "input array order untouched");
});

test("searchViewEntries matches title, url, and host case-insensitively", () => {
    const entries = parseViewEntries([
        entry({ url: "https://sub.example.org/article", title: "Quarterly Report", visitedAt: 300 }),
        entry({ url: "https://other.net/path", title: "Cooking recipes", visitedAt: 200 }),
        entry({ url: "https://third.io/", title: "Unrelated", visitedAt: 100 }),
    ]);
    const urls = (query) => searchViewEntries(entries, query).map((item) => item.url);
    assert.deepEqual(urls("quarterly"), ["https://sub.example.org/article"]);
    assert.deepEqual(urls("RECIPES"), ["https://other.net/path"]);
    assert.deepEqual(urls("other.net"), ["https://other.net/path"]);
    assert.deepEqual(urls("sub.example.org"), ["https://sub.example.org/article"]);
    assert.deepEqual(urls("/path"), ["https://other.net/path"]);
    assert.deepEqual(urls("missing"), []);
    // "example" hits only the first entry, via its url/host.
    assert.deepEqual(urls("example"), ["https://sub.example.org/article"]);
});

test("searchViewEntries with a blank or non-string query returns a copy of all entries", () => {
    const entries = [entry({ url: "https://a.example/1" }), entry({ url: "https://a.example/2" })];
    for (const query of ["", "   ", null, undefined, 42]) {
        const result = searchViewEntries(entries, query);
        assert.deepEqual(result, entries);
        assert.notEqual(result, entries, "result is a copy, not the input array");
    }
    assert.deepEqual(entries.map((item) => item.url), ["https://a.example/1", "https://a.example/2"]);
});

test("relativeDayLabel covers Today, Yesterday, N days ago, and D MMM", () => {
    assert.equal(relativeDayLabel(at(5, 15, 0, 0), NOW), "Today");
    assert.equal(relativeDayLabel(NOW, NOW), "Today");
    assert.equal(relativeDayLabel(at(5, 15, 23, 59), NOW), "Today");
    assert.equal(relativeDayLabel(at(5, 16, 9), NOW), "Today", "future clamps to Today");
    assert.equal(relativeDayLabel(new Date(2027, 0, 1).getTime(), NOW), "Today", "far future clamps to Today");
    assert.equal(relativeDayLabel(at(5, 14, 0, 0), NOW), "Yesterday");
    assert.equal(relativeDayLabel(at(5, 14, 23, 59, 59), NOW), "Yesterday");
    assert.equal(relativeDayLabel(at(5, 13), NOW), "2 days ago");
    assert.equal(relativeDayLabel(at(5, 12), NOW), "3 days ago");
    assert.equal(relativeDayLabel(at(5, 8, 0, 0), NOW), "7 days ago");
    assert.equal(relativeDayLabel(at(5, 7), NOW), "7 Jun");
    assert.equal(relativeDayLabel(at(0, 12), NOW), "12 Jan");
    assert.equal(relativeDayLabel(at(11, 31), NOW), "Today", "future Dec 31 clamps to Today");
    assert.equal(relativeDayLabel(new Date(2025, 11, 31, 12).getTime(), NOW), "31 Dec");
});

test("relativeDayLabel accepts Date objects and handles invalid timestamps deterministically", () => {
    assert.equal(relativeDayLabel(new Date(2026, 5, 12, 8), new Date(NOW)), "3 days ago");
    assert.equal(relativeDayLabel(Number.NaN, NOW), "Older");
    assert.equal(relativeDayLabel(Infinity, NOW), "Older");
    assert.equal(relativeDayLabel(at(0, 12), Number.NaN), "12 Jan");
    assert.equal(relativeDayLabel(at(0, 12), new Date("bogus")), "12 Jan");
});

test("mergeViewEntries dedupes across both sides keeping the newest, and drops bogus entries", () => {
    const a = [
        entry({ url: "https://example.com/shared", title: "From A newer", visitedAt: 300, kind: "history" }),
        entry({ url: "https://example.com/only-a", title: "Only A", visitedAt: 100 }),
        entry({ url: "javascript:alert(1)", visitedAt: 999 }),
    ];
    const b = [
        entry({ url: "https://example.com/shared", title: "From B older", visitedAt: 100, kind: "history" }),
        entry({ url: "https://example.com/only-b", title: "Only B", visitedAt: 200 }),
        entry({ url: "https://example.com/shared", title: "Closed B", visitedAt: 50, kind: "closed-tab" }),
    ];
    const merged = mergeViewEntries(a, b);
    assert.deepEqual(merged.map((item) => [item.url, item.kind, item.title]), [
        ["https://example.com/shared", "history", "From A newer"],
        ["https://example.com/only-b", "history", "Only B"],
        ["https://example.com/only-a", "history", "Only A"],
        ["https://example.com/shared", "closed-tab", "Closed B"],
    ]);
    const newerB = mergeViewEntries(
        [entry({ url: "https://example.com/x", title: "A old", visitedAt: 10 })],
        [entry({ url: "https://example.com/x", title: "B new", visitedAt: 20 })],
    );
    assert.equal(newerB.length, 1);
    assert.equal(newerB[0].title, "B new");
    assert.deepEqual(mergeViewEntries(null, undefined), []);
    assert.deepEqual(mergeViewEntries("nope", b).map((item) => item.title), ["Only B", "From B older", "Closed B"]);
    assert.equal(a.length, 3, "merge does not mutate its inputs");
    assert.equal(b.length, 3);
});
