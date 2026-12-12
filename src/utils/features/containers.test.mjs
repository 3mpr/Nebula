import assert from "node:assert/strict";
import test from "node:test";
import {
    DEFAULT_CONTAINER_ID,
    MAX_CONTAINER_RULES,
    MAX_CONTAINERS,
    assignContainerForUrl,
    containerForUrl,
    containerOfTabUrl,
    ensureDefaultContainer,
    parseContainerRules,
    parseContainerState,
    parseContainers,
    sanitizeHostSuffix,
    serializeContainerState,
    setTabContainer,
} from "./containers.ts";

const containers = parseContainers([
    { id: "default", name: "Default", color: "grey" },
    { id: "work", name: "Work", color: "blue", icon: "briefcase" },
    { id: "shopping", name: "Shopping", color: "orange" },
]);

// Shorter suffix deliberately first: longest-suffix must win over order.
const rules = parseContainerRules([
    { hostSuffix: "example.com", containerId: "work", createdAt: 1 },
    { hostSuffix: "sub.example.com", containerId: "shopping", createdAt: 2 },
], containers);

test("longest matching suffix wins, exact and subdomain hosts match", () => {
    assert.equal(containerForUrl("https://a.sub.example.com/path?q=1", containers, rules)?.id, "shopping");
    assert.equal(containerForUrl("https://sub.example.com/", containers, rules)?.id, "shopping");
    assert.equal(containerForUrl("https://example.com/", containers, rules)?.id, "work");
    assert.equal(containerForUrl("http://other.example.com:8080/x", containers, rules)?.id, "work");
    assert.equal(containerForUrl("HTTPS://WWW.EXAMPLE.COM./", containers, rules)?.id, "work");
    assert.equal(containerForUrl("https://unrelated.test/", containers, rules), null);
});

test("lookalike domains do not match a suffix rule", () => {
    for (const url of [
        "https://notexample.com/",
        "https://fake-example.com/",
        "https://example.com.evil.com/",
        "https://sub.example.com.evil.com/",
        "https://examplexcom/",
    ]) {
        assert.equal(containerForUrl(url, containers, rules), null, url);
    }
});

test("credentialed and non-http URLs never resolve", () => {
    for (const url of [
        "https://user:pass@sub.example.com/",
        "https://user@example.com/",
        "ftp://example.com/",
        "file:///etc/passwd",
        "data:text/html,hello",
        "javascript:alert(1)",
        "//example.com/path",
        "not a url",
        "",
        42,
        null,
        undefined,
    ]) {
        assert.equal(containerForUrl(url, containers, rules), null, String(url));
    }
});

test("rules pointing at unknown containers are dropped", () => {
    const parsed = parseContainerRules([
        { hostSuffix: "ghost.example", containerId: "ghost", createdAt: 5 },
        { hostSuffix: "real.example", containerId: "work", createdAt: 6 },
        { hostSuffix: "bad host.example", containerId: "work", createdAt: 7 },
        { hostSuffix: "missing.example", createdAt: 8 },
        "nonsense",
        null,
    ], containers);
    assert.deepEqual(parsed, [{ hostSuffix: "real.example", containerId: "work", createdAt: 6 }]);
    assert.equal(containerForUrl("https://ghost.example/", containers, parsed), null);
    assert.deepEqual(parseContainerRules("nope", containers), []);
    assert.deepEqual(parseContainerRules([], []), []);
});

test("host suffixes are sanitized and labels validated", () => {
    assert.equal(sanitizeHostSuffix("*.Example.COM."), "example.com");
    assert.equal(sanitizeHostSuffix(".example.com"), "example.com");
    assert.equal(sanitizeHostSuffix("localhost"), "localhost");
    assert.equal(sanitizeHostSuffix("-bad.example.com"), undefined);
    assert.equal(sanitizeHostSuffix("bad-.example.com"), undefined);
    assert.equal(sanitizeHostSuffix("bad_host.example"), undefined);
    assert.equal(sanitizeHostSuffix("exa mple.com"), undefined);
    assert.equal(sanitizeHostSuffix("example..com"), undefined);
    assert.equal(sanitizeHostSuffix("https://example.com/path"), undefined);
    assert.equal(sanitizeHostSuffix(`${"a".repeat(64)}.com`), undefined);
    assert.equal(sanitizeHostSuffix(42), undefined);
});

test("manual tab assignment wins over site rules", () => {
    const tab = { id: "t1", url: "https://a.sub.example.com/", containerId: "work" };
    assert.equal(containerOfTabUrl(tab, containers, rules)?.id, "work");
    const assigned = assignContainerForUrl(tab, containers, rules);
    assert.equal(assigned.containerId, "work");
    assert.notEqual(assigned, tab, "assign returns a copy");
    assert.equal(tab.containerId, "work", "original tab is untouched");

    const manual = setTabContainer({ id: "t2", url: "https://www.example.com/" }, "shopping", containers);
    assert.equal(manual.containerId, "shopping");
    assert.equal(assignContainerForUrl(manual, containers, rules).containerId, "shopping");
    assert.equal(containerOfTabUrl("https://www.example.com/", containers, rules)?.id, "work");
});

test("tab resolution falls through dangling manual ids to rules, then default", () => {
    const dangling = { id: "t3", url: "https://www.example.com/", containerId: "ghost" };
    assert.equal(assignContainerForUrl(dangling, containers, rules).containerId, "work");

    const unmatched = { id: "t4", url: "https://elsewhere.test/" };
    assert.equal(assignContainerForUrl(unmatched, containers, rules).containerId, DEFAULT_CONTAINER_ID);
    assert.equal(containerOfTabUrl(unmatched, containers, rules)?.id, DEFAULT_CONTAINER_ID);
    // containerForUrl itself stays null without a rule, default or not.
    assert.equal(containerForUrl(unmatched.url, containers, rules), null);

    const noDefault = containers.filter((container) => container.id !== DEFAULT_CONTAINER_ID);
    const unresolved = assignContainerForUrl(unmatched, noDefault, rules);
    assert.equal("containerId" in unresolved, false);
    assert.equal(containerOfTabUrl(unmatched, noDefault, rules), null);
    // Non-web tabs without a manual container still land in the default.
    assert.equal(assignContainerForUrl({ id: "t5", url: "about:blank" }, containers, rules).containerId, DEFAULT_CONTAINER_ID);
});

test("setTabContainer copies, clears, and refuses unknown ids when containers are given", () => {
    const tab = { id: "t6", url: "https://example.com/", containerId: "work" };
    const cleared = setTabContainer(tab, null, containers);
    assert.equal("containerId" in cleared, false);
    assert.equal("containerId" in setTabContainer(tab, "  ", containers), false);
    assert.equal(tab.containerId, "work", "original tab is untouched");

    const refused = setTabContainer(tab, "ghost", containers);
    assert.equal(refused.containerId, "work", "unknown id with a container list is a no-op");
    assert.notEqual(refused, tab);

    assert.equal(setTabContainer(tab, "Shopping!").containerId, "shopping", "unchecked assignment is slugified");
    assert.equal(setTabContainer(tab, "shopping", containers).containerId, "shopping");
});

test("containers are sanitized, deduplicated by id (first wins), and capped", () => {
    const many = Array.from({ length: 20 }, (_, index) => ({
        id: `c${index}`,
        name: `Container ${index}`,
        color: "blue",
    }));
    const parsed = parseContainers([
        { id: "Work Zone", name: "  My\t Work  ", color: "BLUE", icon: "My Icon!" },
        { id: "work-zone", name: "Duplicate", color: "red" },
        { id: "plaid", name: "Plaid", color: "plaid", icon: "!!!" },
        { id: "x".repeat(50), name: "n".repeat(50), color: "pink" },
        { id: "", name: "No id", color: "blue" },
        { id: "noname", name: "   ", color: "blue" },
        { name: "Missing id", color: "blue" },
        "nonsense",
        null,
        ...many,
    ]);
    assert.equal(parsed.length, MAX_CONTAINERS);
    assert.deepEqual(parsed[0], { id: "work-zone", name: "My Work", color: "blue", icon: "my-icon" });
    assert.deepEqual(parsed[1], { id: "plaid", name: "Plaid", color: "grey" });
    assert.equal("icon" in parsed[1], false, "icons with no slug content are omitted");
    assert.equal(parsed[2].id, "x".repeat(32));
    assert.equal(parsed[2].name.length, 32);
    assert.deepEqual(parseContainers("nope"), []);
    assert.deepEqual(parseContainers(null), []);
});

test("parseContainers does not invent a default; ensureDefaultContainer does", () => {
    const workOnly = [{ id: "work", name: "Work", color: "blue" }];
    assert.deepEqual(parseContainers(workOnly).map((container) => container.id), ["work"]);

    const ensured = ensureDefaultContainer(workOnly);
    assert.equal(ensured[0].id, DEFAULT_CONTAINER_ID);
    assert.deepEqual(ensured[0], { id: "default", name: "Default", color: "grey" });
    assert.deepEqual(ensureDefaultContainer([]), [{ id: "default", name: "Default", color: "grey" }]);
    assert.deepEqual(ensureDefaultContainer("junk"), [{ id: "default", name: "Default", color: "grey" }]);

    const withDefault = ensureDefaultContainer(containers);
    assert.equal(withDefault.length, containers.length, "existing default is kept, none added");

    const sixteen = Array.from({ length: MAX_CONTAINERS }, (_, index) => ({
        id: `c${index}`,
        name: `C${index}`,
        color: "red",
    }));
    const capped = ensureDefaultContainer(sixteen);
    assert.equal(capped.length, MAX_CONTAINERS);
    assert.equal(capped[0].id, DEFAULT_CONTAINER_ID);
});

test("rules are deduplicated by host suffix (first wins) and capped", () => {
    const duplicates = parseContainerRules([
        { hostSuffix: "EXAMPLE.com", containerId: "work", createdAt: 1 },
        { hostSuffix: "*.example.com.", containerId: "shopping", createdAt: 2 },
    ], containers);
    assert.deepEqual(duplicates, [{ hostSuffix: "example.com", containerId: "work", createdAt: 1 }]);

    const many = Array.from({ length: 150 }, (_, index) => ({
        hostSuffix: `h${index}.example`,
        containerId: "work",
        createdAt: index,
    }));
    const capped = parseContainerRules(many, containers);
    assert.equal(capped.length, MAX_CONTAINER_RULES);
    assert.equal(capped[0].hostSuffix, "h0.example");
    assert.equal(capped[capped.length - 1].hostSuffix, `h${MAX_CONTAINER_RULES - 1}.example`);

    const normalized = parseContainerRules([
        { hostSuffix: "a.example", containerId: "WORK", createdAt: -5 },
        { hostSuffix: "b.example", containerId: "work", createdAt: "soon" },
    ], containers);
    assert.deepEqual(normalized, [
        { hostSuffix: "a.example", containerId: "work", createdAt: 0 },
        { hostSuffix: "b.example", containerId: "work", createdAt: 0 },
    ]);
});

test("serialize/parse roundtrip sanitizes and drops dangling rules", () => {
    const state = {
        containers: [
            { id: "WORK", name: "Work", color: "blue", icon: "Briefcase" },
            { id: "default", name: "Default", color: "grey" },
        ],
        rules: [
            { hostSuffix: "*.Example.COM.", containerId: "work", createdAt: 42 },
            { hostSuffix: "ghost.example", containerId: "ghost", createdAt: 43 },
        ],
    };
    const serialized = serializeContainerState(state);
    assert.equal(typeof serialized, "string");
    assert.deepEqual(parseContainerState(serialized), {
        containers: [
            { id: "work", name: "Work", color: "blue", icon: "briefcase" },
            { id: "default", name: "Default", color: "grey" },
        ],
        rules: [{ hostSuffix: "example.com", containerId: "work", createdAt: 42 }],
    });

    // Already-decoded objects and versionless payloads are accepted too.
    assert.deepEqual(parseContainerState(state).rules, [
        { hostSuffix: "example.com", containerId: "work", createdAt: 42 },
    ]);
    assert.deepEqual(parseContainerState(JSON.stringify({
        containers: state.containers,
        rules: state.rules,
    })).rules, parseContainerState(serialized).rules);

    for (const raw of ["bad JSON", "null", '{"version":2}', null, undefined, 42, []]) {
        assert.deepEqual(parseContainerState(raw), { containers: [], rules: [] }, String(raw));
    }
});
