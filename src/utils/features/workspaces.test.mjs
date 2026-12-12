import assert from "node:assert/strict";
import test from "node:test";
import {
    MAX_ASSIGNMENTS,
    MAX_PINNED_HOSTS_PER_WORKSPACE,
    MAX_WORKSPACES,
    assignTab,
    createWorkspace,
    emptyWorkspaceState,
    parseWorkspaceState,
    parseWorkspaces,
    resolveWorkspaceForUrl,
    sanitizePinnedHost,
    serializeWorkspaces,
    tabsForWorkspace,
    workspaceOfTab,
} from "./workspaces.ts";

const ws = (id, name, extra = {}) => ({ id, name, color: "blue", pinnedHosts: [], createdAt: 1000, ...extra });

test("createWorkspace is deterministic, repairs color, and starts with no pinned hosts", () => {
    assert.deepEqual(createWorkspace("  Work   Desk ", "purple", [], 1700, "ws-work"), {
        id: "ws-work",
        name: "Work Desk",
        color: "purple",
        pinnedHosts: [],
        createdAt: 1700,
    });
    assert.equal(createWorkspace("Second", undefined, [], 1700).id, "ws-1700");
    assert.equal(createWorkspace("Third", "plaid", [ws("ws-1700", "First")], 1700).id, "ws-1700-2");
    assert.equal(createWorkspace("Fourth", "RED", [], 1700, "ws-4").color, "red", "known colors match case-insensitively");
    assert.equal(createWorkspace("Fifth", "plaid", [], 1700, "ws-5").color, "blue", "unknown colors repair to blue");
    assert.equal(createWorkspace("x".repeat(50), "grey", [], 1700.9, " ws-6 ").name.length, 32);
    assert.equal(createWorkspace("x".repeat(50), "grey", [], 1700.9, " ws-6 ").createdAt, 1700);
    assert.equal(createWorkspace("x".repeat(50), "grey", [], 1700.9, " ws-6 ").id, "ws-6", "explicit ids are trimmed");
});

test("createWorkspace returns null (does not throw) on invalid input, duplicate ids, and over-max", () => {
    assert.equal(createWorkspace("   "), null);
    assert.equal(createWorkspace(""), null);
    assert.equal(createWorkspace(42), null);
    assert.equal(createWorkspace(null), null);
    assert.equal(createWorkspace("Ok", "blue", [], 1000, ""), null, "empty explicit id is invalid");
    assert.equal(createWorkspace("Ok", "blue", [], 1000, "bad id!"), null, "spaced/punctuated ids are invalid");
    assert.equal(createWorkspace("Ok", "blue", [], 1000, "x".repeat(65)), null, "over-long ids are invalid");
    assert.equal(createWorkspace("Ok", "blue", [ws("ws-1", "One")], 1000, "ws-1"), null, "duplicate explicit id");
    const full = Array.from({ length: MAX_WORKSPACES }, (_, i) => ws(`ws-${i + 1}`, `W${i + 1}`));
    assert.equal(full.length, 12);
    assert.equal(createWorkspace("Overflow", "blue", full, 1000, "ws-13"), null, "over MAX_WORKSPACES");
    assert.equal(createWorkspace("Overflow", "blue", full, 1000), null, "generated ids do not bypass the cap");
});

test("parseWorkspaces sanitizes entries, dedupes ids (first wins), and caps at MAX_WORKSPACES", () => {
    assert.deepEqual(parseWorkspaces("nope"), []);
    assert.deepEqual(parseWorkspaces(null), []);
    assert.deepEqual(parseWorkspaces({}), []);
    const parsed = parseWorkspaces([
        { id: " ws-a ", name: "  Alpha\tDesk ", color: "RED", pinnedHosts: [".Example.COM", "example.com"], createdAt: 42.9, evil: "<x>" },
        { id: "ws-a", name: "Duplicate Id", color: "cyan", pinnedHosts: [], createdAt: 2 },
        { id: "ws-b", name: "   ", color: "cyan", pinnedHosts: [], createdAt: 3 },
        { id: "bad id!", name: "Bad Id", color: "cyan", pinnedHosts: [], createdAt: 4 },
        { id: "ws-c", name: "Gamma", color: "plaid", pinnedHosts: "example.com", createdAt: "when?" },
        "junk",
        null,
        42,
        [{ id: "ws-d", name: "Array Entry" }],
    ]);
    assert.deepEqual(parsed, [
        { id: "ws-a", name: "Alpha Desk", color: "red", pinnedHosts: ["example.com"], createdAt: 42 },
        { id: "ws-c", name: "Gamma", color: "blue", pinnedHosts: [], createdAt: 0 },
    ]);
    const many = parseWorkspaces(Array.from({ length: MAX_WORKSPACES + 3 }, (_, i) => ws(`ws-${i + 1}`, `W${i + 1}`)));
    assert.equal(many.length, MAX_WORKSPACES);
    assert.equal(many.at(-1).id, "ws-12", "first 12 entries win");
    assert.equal(parseWorkspaces([ws("ws-long", "x".repeat(50))])[0].name.length, 32);
});

test("pinned hosts are lowercased, dot-stripped, deduped, capped, and bogus hosts rejected", () => {
    assert.equal(sanitizePinnedHost(".Docs.Example.COM"), "docs.example.com");
    assert.equal(sanitizePinnedHost("example.com."), "example.com");
    assert.equal(sanitizePinnedHost("localhost"), "localhost");
    for (const bogus of [
        "", "   ", ".", "..", "https://example.com", "example.com/path", "user@example.com",
        "user:pass@example.com", "example.com:8080", "example.com?x=1", "example.com#frag",
        "*.example.com", "exam ple.com", "exam_ple.com", "-example.com", "example-.com",
        "example..com", ".example..com", "exam%ple.com", "exa[mple.com", "example.com\\path",
        "a".repeat(64) + ".com", 42, null, undefined, {}, ["example.com"],
    ]) {
        assert.equal(sanitizePinnedHost(bogus), null, `bogus host rejected: ${String(bogus)}`);
    }
    const hosts = [
        "HTTPS://evil.example", "example.com/path", ".Example.COM", "example.com",
        "EXAMPLE.com.", "docs.example.com", ...Array.from({ length: 30 }, (_, i) => `h${i}.example.org`),
    ];
    const [workspace] = parseWorkspaces([ws("ws-a", "A", { pinnedHosts: hosts })]);
    assert.equal(workspace.pinnedHosts.length, MAX_PINNED_HOSTS_PER_WORKSPACE);
    assert.deepEqual(workspace.pinnedHosts.slice(0, 2), ["example.com", "docs.example.com"]);
    assert.equal(workspace.pinnedHosts.includes("https://evil.example"), false);
});

test("resolveWorkspaceForUrl matches exact hosts and subdomains, never lookalikes", () => {
    const workspaces = parseWorkspaces([
        ws("ws-main", "Main", { pinnedHosts: ["example.com"] }),
        ws("ws-docs", "Docs", { pinnedHosts: ["docs.example.com"] }),
    ]);
    assert.equal(resolveWorkspaceForUrl("https://example.com/page", workspaces).id, "ws-main");
    assert.equal(resolveWorkspaceForUrl("http://Example.COM", workspaces).id, "ws-main", "host case is irrelevant");
    assert.equal(resolveWorkspaceForUrl("https://sub.example.com/", workspaces).id, "ws-main");
    assert.equal(resolveWorkspaceForUrl("https://deep.sub.example.com/", workspaces).id, "ws-main");
    assert.equal(resolveWorkspaceForUrl("https://evil-example.com/", workspaces), null, "lookalike must not match");
    assert.equal(resolveWorkspaceForUrl("https://sub.evil-example.com/", workspaces), null);
    assert.equal(resolveWorkspaceForUrl("https://example.com.evil.com/", workspaces), null, "suffix-in-middle must not match");
    assert.equal(resolveWorkspaceForUrl("https://notexample.com/", workspaces), null);
    assert.equal(resolveWorkspaceForUrl("https://unrelated.org/", workspaces), null);
});

test("resolveWorkspaceForUrl prefers the longest suffix, breaks ties by order, and rejects non-web URLs", () => {
    const workspaces = parseWorkspaces([
        ws("ws-broad", "Broad", { pinnedHosts: ["example.com"] }),
        ws("ws-narrow", "Narrow", { pinnedHosts: ["docs.example.com"] }),
        ws("ws-tie", "Tie", { pinnedHosts: ["docs.example.com"] }),
    ]);
    assert.equal(resolveWorkspaceForUrl("https://docs.example.com/a", workspaces).id, "ws-narrow", "longest match wins over broad");
    assert.equal(resolveWorkspaceForUrl("https://other.example.com/a", workspaces).id, "ws-broad");
    const tieFirst = parseWorkspaces([
        ws("ws-first", "First", { pinnedHosts: ["example.com"] }),
        ws("ws-second", "Second", { pinnedHosts: ["example.com"] }),
    ]);
    assert.equal(resolveWorkspaceForUrl("https://example.com/", tieFirst).id, "ws-first", "earliest wins ties");
    for (const bad of ["ftp://example.com/", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "https://u:p@example.com/", "not a url", "", 42, null, undefined]) {
        assert.equal(resolveWorkspaceForUrl(bad, workspaces), null, `rejected: ${String(bad)}`);
    }
    assert.equal(resolveWorkspaceForUrl("https://example.com/", "nope"), null);
    assert.equal(resolveWorkspaceForUrl("https://example.com/", []), null);
    const raw = [{ id: "ws-raw", name: "Raw", color: "blue", pinnedHosts: [".EXAMPLE.com"], createdAt: 0 }];
    assert.equal(resolveWorkspaceForUrl("https://www.example.com/", raw).id, "ws-raw", "unparsed hosts are re-sanitized");
});

const baseState = () => {
    const workspaces = parseWorkspaces([
        ws("ws-default", "Default"),
        ws("ws-work", "Work", { color: "green" }),
        ws("ws-play", "Play", { color: "yellow" }),
    ]);
    return { workspaces, activeId: "ws-work", assignments: { "tab-work": "ws-work", "tab-play": "ws-play" } };
};

test("assignTab assigns and unassigns immutably; unknown workspaces and no-ops keep the same object", () => {
    const state = baseState();
    const snapshot = JSON.parse(JSON.stringify(state));

    const assigned = assignTab(state, "tab-new", "ws-play");
    assert.notEqual(assigned, state);
    assert.notEqual(assigned.assignments, state.assignments);
    assert.equal(assigned.workspaces, state.workspaces, "workspaces array is reused, not copied/mutated");
    assert.equal(assigned.assignments["tab-new"], "ws-play");
    assert.deepEqual(state, snapshot, "input state is untouched");

    const moved = assignTab(assigned, "tab-work", "ws-play");
    assert.equal(moved.assignments["tab-work"], "ws-play");
    assert.equal(assigned.assignments["tab-work"], "ws-work", "earlier state stays untouched");

    const unassigned = assignTab(state, "tab-work", null);
    assert.equal("tab-work" in unassigned.assignments, false, "null removes the assignment (back to default)");
    assert.deepEqual(unassigned.assignments, { "tab-play": "ws-play" });
    assert.deepEqual(state, snapshot);

    assert.equal(assignTab(state, "tab-x", "ws-missing"), state, "unknown workspace is ignored");
    assert.equal(assignTab(state, "tab-x", ""), state);
    assert.equal(assignTab(state, "tab-x", 42), state);
    assert.equal(assignTab(state, "tab-work", "ws-work"), state, "already assigned there");
    assert.equal(assignTab(state, "tab-unassigned", null), state, "unassigning an unassigned tab");
    assert.equal(assignTab(state, "", "ws-work"), state, "invalid tab id");
    assert.equal(assignTab(state, "   ", "ws-work"), state);
    assert.equal(assignTab(state, null, "ws-work"), state);
    assert.equal(assignTab(null, "tab-x", "ws-work"), null, "malformed state passes through");
});

test("tabsForWorkspace/workspaceOfTab use effective membership: explicit, else first/default", () => {
    const state = baseState();
    const tabs = [{ id: "tab-work" }, { id: "tab-play" }, { id: "tab-free" }, { id: "tab-stale" }]
        .map((tab) => ({ ...tab, extra: tab.id }));
    const stale = { ...state, assignments: { ...state.assignments, "tab-stale": "ws-gone" } };
    const ids = (list) => list.map((tab) => tab.id);

    assert.deepEqual(ids(tabsForWorkspace(tabs, state, "ws-work")), ["tab-work"]);
    assert.deepEqual(ids(tabsForWorkspace(tabs, state, "ws-play")), ["tab-play"]);
    assert.deepEqual(ids(tabsForWorkspace(tabs, state, "ws-default")), ["tab-free", "tab-stale"], "unassigned tabs belong only to the first/default workspace");
    assert.deepEqual(ids(tabsForWorkspace(tabs, stale, "ws-default")), ["tab-free", "tab-stale"], "stale assignments fall back to default");
    assert.deepEqual(ids(tabsForWorkspace([], state, "ws-work")), []);
    assert.equal(tabsForWorkspace(tabs, state, "ws-work")[0], tabs[0], "tab objects pass through by reference");

    assert.deepEqual(ids(tabsForWorkspace(tabs, state, null)), ["tab-work"], "null workspaceId means the active workspace");
    const defaultActive = { ...state, activeId: "ws-default" };
    assert.deepEqual(ids(tabsForWorkspace(tabs, defaultActive, null)), ["tab-free", "tab-stale"], "active default also collects unassigned tabs");
    const bogusActive = { ...state, activeId: "ws-gone" };
    assert.deepEqual(ids(tabsForWorkspace(tabs, bogusActive, null)), ["tab-free", "tab-stale"], "unknown active repairs to first workspace");

    assert.deepEqual(tabsForWorkspace(tabs, state, "ws-missing"), [], "unknown explicit workspace yields no tabs");
    assert.deepEqual(tabsForWorkspace(tabs, emptyWorkspaceState(), null), [], "no workspaces, no active workspace");
    assert.deepEqual(tabsForWorkspace(tabs, emptyWorkspaceState(), "ws-default"), []);

    assert.equal(workspaceOfTab(state, "tab-work").id, "ws-work");
    assert.equal(workspaceOfTab(state, "tab-free").id, "ws-default", "unassigned resolves to the default (first) workspace");
    assert.equal(workspaceOfTab(stale, "tab-stale").id, "ws-default");
    assert.equal(workspaceOfTab(state, "tab-work"), state.workspaces[1], "returns the caller's workspace object");
    assert.equal(workspaceOfTab(emptyWorkspaceState(), "tab-free"), null);
    assert.equal(workspaceOfTab(state, ""), null);
    assert.equal(workspaceOfTab(state, null), null);
    assert.equal(workspaceOfTab(null, "tab-free"), null);
});

test("serializeWorkspaces/parseWorkspaceState roundtrip through JSON text and plain objects", () => {
    const state = baseState();
    const text = serializeWorkspaces(state);
    assert.equal(typeof text, "string");
    assert.deepEqual(JSON.parse(text), { version: 1, ...state });
    assert.deepEqual(parseWorkspaceState(text), state);
    assert.deepEqual(parseWorkspaceState(JSON.parse(text)), state, "parsed objects are accepted too");
    assert.deepEqual(parseWorkspaceState(JSON.stringify(text)), state, "double-encoded strings unwrap");
    assert.deepEqual(parseWorkspaceState(serializeWorkspaces(emptyWorkspaceState())), emptyWorkspaceState());

    const firstActive = { ...state, activeId: "ws-missing" };
    assert.equal(parseWorkspaceState(serializeWorkspaces(firstActive)).activeId, "ws-default", "serialize repairs active too");
    const staleAssignments = { ...state, assignments: { "tab-work": "ws-work", "tab-ghost": "ws-gone", "  ": "ws-work" } };
    assert.deepEqual(parseWorkspaceState(serializeWorkspaces(staleAssignments)).assignments, { "tab-work": "ws-work" });
});

test("parseWorkspaceState repairs the exactly-one-active invariant and rejects bogus payloads", () => {
    const workspaces = [ws("ws-a", "A"), ws("ws-b", "B")];
    assert.equal(parseWorkspaceState({ workspaces, activeId: "ws-b", assignments: {} }).activeId, "ws-b", "valid active is kept");
    assert.equal(parseWorkspaceState({ workspaces, activeId: "ws-missing", assignments: {} }).activeId, "ws-a", "unknown active falls back to first");
    assert.equal(parseWorkspaceState({ workspaces, activeId: null, assignments: {} }).activeId, "ws-a");
    assert.equal(parseWorkspaceState({ workspaces, assignments: {} }).activeId, "ws-a", "missing active falls back to first");
    assert.equal(parseWorkspaceState({ workspaces: [], activeId: "ws-a", assignments: {} }).activeId, null, "no workspaces, no active");
    assert.deepEqual(
        parseWorkspaceState({ workspaces, activeId: "ws-a", assignments: { t1: "ws-b", t2: "ws-gone", t3: 42, "": "ws-a" } }).assignments,
        { t1: "ws-b" },
        "assignments to unknown workspaces / non-strings are dropped",
    );
    assert.deepEqual(parseWorkspaceState({ workspaces, activeId: "ws-a", assignments: [1, 2] }).assignments, {});
    assert.deepEqual(parseWorkspaceState({ version: 2, workspaces, activeId: "ws-b", assignments: {} }), emptyWorkspaceState(), "unknown version rejected");
    assert.deepEqual(parseWorkspaceState({ version: "1", workspaces, activeId: "ws-b", assignments: {} }), emptyWorkspaceState());
    for (const raw of ["bad JSON", "", "null", "42", '"str"', null, undefined, 42, true, [], ["x"]]) {
        assert.deepEqual(parseWorkspaceState(raw), emptyWorkspaceState(), `bogus payload -> empty: ${String(raw)}`);
    }
    const capped = Object.fromEntries(Array.from({ length: MAX_ASSIGNMENTS + 5 }, (_, i) => [`tab-${i}`, "ws-a"]));
    const parsed = parseWorkspaceState({ workspaces, activeId: "ws-a", assignments: capped });
    assert.equal(Object.keys(parsed.assignments).length, MAX_ASSIGNMENTS, "assignments are capped");

    const state = baseState();
    const withOverflowTab = assignTab({ ...state, assignments: capped }, "tab-overflow", "ws-work");
    assert.equal(withOverflowTab.assignments["tab-overflow"], undefined, "assignTab respects the cap for new tabs");
    assert.equal(withOverflowTab.assignments["tab-0"], "ws-a", "existing assignments survive a capped no-op");
});
