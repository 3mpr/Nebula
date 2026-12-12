import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const { CdpRouter, CdpError } = await import("./cdp.ts");

const HTML =
    "<!doctype html><html><head><title>Hi</title></head><body>" +
    '<div id="app" class="card" data-x="1">Hello <span>World</span></div>' +
    '<p id="para">Para</p></body></html>';

function makeAdapter() {
    // runScripts: 'outside-only' makes window.eval produce cross-realm values
    // (instanceof Error/Date fail), which the router must handle structurally.
    const dom = new JSDOM(HTML, { url: "https://example.com/page", runScripts: "outside-only" });
    const doc = dom.window.document;
    const ids = new Map();
    const reverse = new Map();
    let nextId = 1;
    const idFor = (node) => {
        if (!ids.has(node)) {
            const id = nextId;
            nextId += 1;
            ids.set(node, id);
            reverse.set(id, node);
        }
        return ids.get(node);
    };
    const state = {
        url: "https://example.com/page",
        navigations: [],
        reloads: 0,
        network: [],
        console: [],
        mainCalls: [],
        isolatedCalls: []
    };
    const adapter = {
        targetId: "sf-target-1",
        url: () => state.url,
        title: () => doc.title,
        evaluateMain: (expression) => {
            state.mainCalls.push(expression);
            return dom.window.eval(expression);
        },
        evaluateIsolated: async (expression) => {
            state.isolatedCalls.push(expression);
            if (expression.includes("throw-isolated")) throw new Error("boom-isolated");
            return dom.window.eval(expression);
        },
        documentRoot: () => doc.documentElement,
        nodeIdFor: (node) => idFor(node),
        nodeForId: (id) => reverse.get(id) ?? null,
        navigate: (url) => {
            state.navigations.push(url);
            state.url = url;
        },
        reload: () => {
            state.reloads += 1;
        },
        layoutMetrics: () => ({
            contentWidth: 1200,
            contentHeight: 3000,
            viewportWidth: 800,
            viewportHeight: 600
        }),
        networkEntries: () => [...state.network],
        consoleEntries: () => [...state.console]
    };
    return {
        adapter,
        state,
        dom,
        doc,
        div: doc.querySelector("#app"),
        span: doc.querySelector("span"),
        para: doc.querySelector("#para"),
        body: doc.body
    };
}

function setup(routerOpts) {
    const ctx = makeAdapter();
    const router = new CdpRouter(routerOpts);
    const { sessionId } = router.attach("ext-a", ctx.adapter);
    return { ...ctx, router, sessionId };
}

function isCdpError(code, message) {
    return (error) => {
        assert.ok(error instanceof CdpError, `expected CdpError, got ${error}`);
        assert.ok(error instanceof Error);
        assert.equal(error.code, code);
        if (message instanceof RegExp) assert.match(error.message, message);
        else if (message !== undefined) assert.equal(error.message, message);
        return true;
    };
}

test("CdpError carries code and is an Error", () => {
    const error = new CdpError(-32000, "nope");
    assert.ok(error instanceof Error);
    assert.equal(error.name, "CdpError");
    assert.equal(error.code, -32000);
    assert.equal(error.message, "nope");
});

test("attach/detach/hasSession/sessionCount and detachAllForExt", () => {
    const ctx = makeAdapter();
    const router = new CdpRouter();
    assert.equal(router.sessionCount(), 0);
    const first = router.attach("ext-a", ctx.adapter);
    const second = router.attach("ext-a", ctx.adapter);
    const other = router.attach("ext-b", ctx.adapter);
    assert.equal(typeof first.sessionId, "string");
    assert.notEqual(first.sessionId, second.sessionId);
    assert.equal(router.sessionCount(), 3);
    assert.ok(router.hasSession(first.sessionId));

    assert.equal(router.detach(first.sessionId), true);
    assert.equal(router.detach(first.sessionId), false);
    assert.equal(router.hasSession(first.sessionId), false);
    assert.equal(router.sessionCount(), 2);

    assert.equal(router.detachAllForExt("ext-a"), 1);
    assert.equal(router.hasSession(second.sessionId), false);
    assert.ok(router.hasSession(other.sessionId));
    assert.equal(router.detachAllForExt("ext-missing"), 0);
    assert.equal(router.sessionCount(), 1);
});

test("attach validates extId and adapter", () => {
    const ctx = makeAdapter();
    const router = new CdpRouter();
    assert.throws(() => router.attach("", ctx.adapter), isCdpError(-32000));
    assert.throws(() => router.attach("   ", ctx.adapter), isCdpError(-32000));
    assert.throws(() => router.attach("ext-a", null), isCdpError(-32000));
    assert.throws(() => router.attach("ext-a", {}), isCdpError(-32000));
    assert.throws(
        () => router.attach("ext-a", { ...ctx.adapter, evaluateMain: undefined }),
        isCdpError(-32000)
    );
    assert.equal(router.sessionCount(), 0);
});

test("attach enforces maxSessions (custom and the default 100)", () => {
    const ctx = makeAdapter();
    const small = new CdpRouter({ maxSessions: 2 });
    small.attach("ext-a", ctx.adapter);
    small.attach("ext-a", ctx.adapter);
    assert.throws(() => small.attach("ext-a", ctx.adapter), isCdpError(-32000, /Maximum/));

    const standard = new CdpRouter();
    for (let i = 0; i < 100; i += 1) standard.attach("ext-a", ctx.adapter);
    assert.equal(standard.sessionCount(), 100);
    assert.throws(() => standard.attach("ext-a", ctx.adapter), isCdpError(-32000, /Maximum/));
});

test("unknown session: sendCommand throws -32000, onEvent returns a no-op unsubscribe", async () => {
    const { router } = setup();
    await assert.rejects(
        router.sendCommand("sf-cdp-9999", "Runtime.enable"),
        isCdpError(-32000, "Session not found")
    );
    // Session check wins over method resolution.
    await assert.rejects(
        router.sendCommand("sf-cdp-9999", "Foo.bar"),
        isCdpError(-32000, "Session not found")
    );
    const unsubscribe = router.onEvent("sf-cdp-9999", () => {});
    assert.equal(typeof unsubscribe, "function");
    assert.doesNotThrow(() => unsubscribe());
});

test("onEvent unsubscribe stops delivery and is idempotent", async () => {
    const { router, sessionId, state } = setup();
    const events = [];
    const unsubscribe = router.onEvent(sessionId, (method) => events.push(method));
    unsubscribe();
    unsubscribe();
    state.network.push({
        url: "https://example.com/a.js",
        method: "GET",
        status: 200,
        type: "script",
        durationMs: 1,
        sizeBytes: 1,
        time: 1700000000000
    });
    await router.sendCommand(sessionId, "Network.enable");
    assert.deepEqual(events, []);
});

test("Runtime.evaluate MAIN: returnByValue primitives, objects/arrays, and clone isolation", async () => {
    const { router, sessionId, dom } = setup();

    const number = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "1 + 1",
        returnByValue: true
    });
    assert.deepEqual(number, { result: { type: "number", value: 2 }, contextId: 1 });

    dom.window.__obj = { a: 1, nested: [1, 2] };
    const object = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "window.__obj",
        returnByValue: true
    });
    assert.deepEqual(object.result.value, { a: 1, nested: [1, 2] });
    assert.notEqual(object.result.value, dom.window.__obj);
    assert.notEqual(object.result.value.nested, dom.window.__obj.nested);

    const array = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "[1, 2]",
        returnByValue: true
    });
    assert.deepEqual(array.result, { type: "object", subtype: "array", value: [1, 2] });

    const circular = { a: 1 };
    circular.self = circular;
    dom.window.__circ = circular;
    const circularResult = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "window.__circ",
        returnByValue: true
    });
    assert.equal(circularResult.result.type, "object");
    assert.match(circularResult.result.description, /\[Circular\]/);
    assert.equal("value" in circularResult.result, false);
});

test("Runtime.evaluate MAIN: description mode (default) uses serializeConsoleValue", async () => {
    const { router, sessionId } = setup();

    const string = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "'hi'"
    });
    assert.deepEqual(string.result, { type: "string", description: '"hi"' });
    assert.equal(string.contextId, 1);

    const object = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "({a: 1})"
    });
    assert.deepEqual(object.result, { type: "object", description: '{"a": 1}' });

    const nullResult = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "null"
    });
    assert.deepEqual(nullResult.result, {
        type: "object",
        subtype: "null",
        description: "null"
    });
});

test("Runtime.evaluate MAIN: exceptions become exceptionDetails instead of throwing", async () => {
    const { router, sessionId } = setup();
    const result = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "throw new Error('boom')"
    });
    assert.equal(result.result.type, "object");
    assert.equal(result.result.subtype, "error");
    assert.match(result.result.description, /Error: boom/);
    assert.equal(result.exceptionDetails.text, "boom");
    assert.match(result.exceptionDetails.exception.description, /Error: boom/);

    const stringThrow = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "throw 'oops'"
    });
    assert.equal(stringThrow.exceptionDetails.text, "oops");
    assert.equal(stringThrow.result.subtype, "error");
});

test("Runtime.evaluate MAIN: awaitPromise awaits thenables; missing expression is -32000", async () => {
    const { router, sessionId } = setup();
    const awaited = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "Promise.resolve(42)",
        awaitPromise: true,
        returnByValue: true
    });
    assert.deepEqual(awaited.result, { type: "number", value: 42 });

    await assert.rejects(router.sendCommand(sessionId, "Runtime.evaluate", {}), isCdpError(-32000));
    await assert.rejects(
        router.sendCommand(sessionId, "Runtime.evaluate", { expression: 42 }),
        isCdpError(-32000)
    );
});

test("Runtime.evaluate ISOLATED routes to evaluateIsolated (contextId 2)", async () => {
    const { router, sessionId, state } = setup();
    const result = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "1 + 1",
        contextId: 2,
        returnByValue: true
    });
    assert.deepEqual(result, { result: { type: "number", value: 2 }, contextId: 2 });
    assert.deepEqual(state.isolatedCalls, ["1 + 1"]);
    assert.deepEqual(state.mainCalls, []);

    const failed = await router.sendCommand(sessionId, "Runtime.evaluate", {
        expression: "throw-isolated",
        contextId: 2
    });
    assert.equal(failed.result.subtype, "error");
    assert.equal(failed.exceptionDetails.text, "boom-isolated");
    assert.deepEqual(state.mainCalls, []);
});

test("Runtime.getProperties is unsupported (-32000); releaseObject is a no-op", async () => {
    const { router, sessionId } = setup();
    await assert.rejects(
        router.sendCommand(sessionId, "Runtime.getProperties", { objectId: "x" }),
        isCdpError(-32000, "Runtime.getProperties is not supported by the virtual CDP server")
    );
    assert.deepEqual(
        await router.sendCommand(sessionId, "Runtime.releaseObject", { objectId: "x" }),
        {}
    );
    assert.deepEqual(await router.sendCommand(sessionId, "Runtime.enable"), {});
    assert.deepEqual(await router.sendCommand(sessionId, "Runtime.disable"), {});
});

test("DOM.getDocument: depth 0 is root-only, depth expands children incl. text nodes", async () => {
    const { router, sessionId, adapter, doc, div, span } = setup();

    const shallow = await router.sendCommand(sessionId, "DOM.getDocument", { depth: 0 });
    assert.equal(shallow.root.nodeType, 1);
    assert.equal(shallow.root.nodeName, "HTML");
    assert.equal(shallow.root.localName, "html");
    assert.equal(shallow.root.childNodeCount, 2);
    assert.equal(shallow.root.children, undefined);
    assert.deepEqual(shallow.root.attributes, []);
    assert.equal(shallow.root.nodeId, adapter.nodeIdFor(doc.documentElement));

    const depth1 = await router.sendCommand(sessionId, "DOM.getDocument", { depth: 1 });
    assert.deepEqual(
        depth1.root.children.map((node) => node.nodeName),
        ["HEAD", "BODY"]
    );
    const body1 = depth1.root.children[1];
    assert.equal(body1.childNodeCount, 2);
    assert.equal(body1.children, undefined);

    const depth3 = await router.sendCommand(sessionId, "DOM.getDocument", { depth: 3 });
    const body = depth3.root.children.find((node) => node.nodeName === "BODY");
    const divSnap = body.children.find((node) => node.nodeName === "DIV");
    assert.deepEqual(divSnap.attributes, ["id", "app", "class", "card", "data-x", "1"]);
    assert.equal(divSnap.nodeId, adapter.nodeIdFor(div));
    assert.equal(adapter.nodeForId(divSnap.nodeId), div);
    assert.equal(divSnap.children[0].nodeType, 3);
    assert.equal(divSnap.children[0].nodeName, "#text");
    assert.equal(divSnap.children[0].nodeValue, "Hello ");
    assert.equal(divSnap.children[1].nodeName, "SPAN");
    assert.equal(divSnap.children[1].nodeId, adapter.nodeIdFor(span));

    // Default depth is 1.
    const defaulted = await router.sendCommand(sessionId, "DOM.getDocument");
    assert.deepEqual(
        defaulted.root.children.map((node) => node.nodeName),
        ["HEAD", "BODY"]
    );
});

test("DOM querySelector/querySelectorAll/describeNode/getOuterHTML", async () => {
    const { router, sessionId, adapter, doc, div, para } = setup();
    const htmlId = adapter.nodeIdFor(doc.documentElement);
    const bodyId = adapter.nodeIdFor(doc.body);

    const found = await router.sendCommand(sessionId, "DOM.querySelector", {
        nodeId: htmlId,
        selector: "#app"
    });
    assert.deepEqual(found, { nodeId: adapter.nodeIdFor(div) });

    const missing = await router.sendCommand(sessionId, "DOM.querySelector", {
        nodeId: htmlId,
        selector: ".nope"
    });
    assert.deepEqual(missing, { nodeId: 0 });

    const unknownBase = await router.sendCommand(sessionId, "DOM.querySelector", {
        nodeId: 9999,
        selector: "#app"
    });
    assert.deepEqual(unknownBase, { nodeId: 0 });

    await assert.rejects(
        router.sendCommand(sessionId, "DOM.querySelector", { nodeId: htmlId }),
        isCdpError(-32000)
    );
    await assert.rejects(
        router.sendCommand(sessionId, "DOM.querySelector", { selector: "#app" }),
        isCdpError(-32000)
    );

    const all = await router.sendCommand(sessionId, "DOM.querySelectorAll", {
        nodeId: bodyId,
        selector: "div, p"
    });
    assert.deepEqual(all, {
        nodeIds: [adapter.nodeIdFor(div), adapter.nodeIdFor(para)]
    });

    const described = await router.sendCommand(sessionId, "DOM.describeNode", {
        nodeId: adapter.nodeIdFor(div)
    });
    assert.equal(described.node.nodeName, "DIV");
    assert.equal(described.node.nodeType, 1);
    assert.equal(described.node.childNodeCount, 2);
    assert.equal(described.node.children, undefined);
    assert.deepEqual(described.node.attributes, ["id", "app", "class", "card", "data-x", "1"]);

    const outer = await router.sendCommand(sessionId, "DOM.getOuterHTML", {
        nodeId: adapter.nodeIdFor(div)
    });
    assert.equal(outer.outerHTML, div.outerHTML);

    await assert.rejects(
        router.sendCommand(sessionId, "DOM.describeNode", { nodeId: 9999 }),
        isCdpError(-32000)
    );
});

test("DOM attributes: getAttributes, setAttributeValue, removeAttribute, requestChildNodes", async () => {
    const { router, sessionId, adapter, div } = setup();
    const divId = adapter.nodeIdFor(div);

    const before = await router.sendCommand(sessionId, "DOM.getAttributes", { nodeId: divId });
    assert.deepEqual(before.attributes, ["id", "app", "class", "card", "data-x", "1"]);

    assert.deepEqual(
        await router.sendCommand(sessionId, "DOM.setAttributeValue", {
            nodeId: divId,
            name: "data-y",
            value: "2"
        }),
        {}
    );
    assert.equal(div.getAttribute("data-y"), "2");

    const after = await router.sendCommand(sessionId, "DOM.getAttributes", { nodeId: divId });
    assert.deepEqual(after.attributes.slice(-2), ["data-y", "2"]);

    assert.deepEqual(
        await router.sendCommand(sessionId, "DOM.removeAttribute", {
            nodeId: divId,
            name: "data-x"
        }),
        {}
    );
    assert.equal(div.getAttribute("data-x"), null);

    await assert.rejects(
        router.sendCommand(sessionId, "DOM.setAttributeValue", { nodeId: divId, name: "data-z" }),
        isCdpError(-32000)
    );
    await assert.rejects(
        router.sendCommand(sessionId, "DOM.removeAttribute", { nodeId: divId }),
        isCdpError(-32000)
    );

    const children = await router.sendCommand(sessionId, "DOM.requestChildNodes", {
        nodeId: adapter.nodeIdFor(div.ownerDocument.body),
        depth: 1
    });
    assert.deepEqual(
        children.nodes.map((node) => node.nodeName),
        ["DIV", "P"]
    );
    assert.equal(children.nodes[0].children, undefined);
});

test("DOM handles plain structural fakes (array attributes, no outerHTML/querySelector natives)", async () => {
    const { router, sessionId, adapter } = setup();
    const fakeChild = {
        nodeType: 1,
        tagName: "span",
        localName: "span",
        attributes: [{ name: "class", value: "k" }],
        childNodes: [{ nodeType: 3, textContent: "inner" }],
        setAttribute(name, value) {
            const existing = this.attributes.find((attr) => attr.name === name);
            if (existing) existing.value = value;
            else this.attributes.push({ name, value });
        }
    };
    const fakeRoot = {
        nodeType: 1,
        tagName: "div",
        localName: "div",
        attributes: [{ name: "id", value: "fake" }],
        childNodes: [{ nodeType: 3, textContent: "loose <text>" }, fakeChild],
        querySelector: (selector) => (selector === "#kid" ? fakeChild : null),
        querySelectorAll: (selector) => (selector === "span" ? [fakeChild] : [])
    };
    adapter.documentRoot = () => fakeRoot;

    const docResult = await router.sendCommand(sessionId, "DOM.getDocument", { depth: 2 });
    assert.equal(docResult.root.nodeName, "DIV");
    assert.deepEqual(docResult.root.attributes, ["id", "fake"]);
    assert.equal(docResult.root.children[0].nodeType, 3);
    assert.equal(docResult.root.children[0].nodeValue, "loose <text>");
    assert.deepEqual(docResult.root.children[1].attributes, ["class", "k"]);

    const outer = await router.sendCommand(sessionId, "DOM.getOuterHTML", {
        nodeId: adapter.nodeIdFor(fakeRoot)
    });
    assert.equal(
        outer.outerHTML,
        '<div id="fake">loose &lt;text&gt;<span class="k">inner</span></div>'
    );

    const found = await router.sendCommand(sessionId, "DOM.querySelector", {
        nodeId: adapter.nodeIdFor(fakeRoot),
        selector: "#kid"
    });
    assert.equal(found.nodeId, adapter.nodeIdFor(fakeChild));

    assert.deepEqual(
        await router.sendCommand(sessionId, "DOM.setAttributeValue", {
            nodeId: adapter.nodeIdFor(fakeChild),
            name: "data-z",
            value: "9"
        }),
        {}
    );
    assert.deepEqual(fakeChild.attributes.at(-1), { name: "data-z", value: "9" });
});

test("Page.navigate/reload/getLayoutMetrics/getFrameTree", async () => {
    const { router, sessionId, adapter, state } = setup();

    const navigated = await router.sendCommand(sessionId, "Page.navigate", {
        url: "https://example.com/next"
    });
    assert.deepEqual(navigated, { frameId: "sf-main", loaderId: "sf-loader" });
    assert.deepEqual(state.navigations, ["https://example.com/next"]);
    assert.equal(adapter.url(), "https://example.com/next");

    await assert.rejects(router.sendCommand(sessionId, "Page.navigate", {}), isCdpError(-32000));

    assert.deepEqual(await router.sendCommand(sessionId, "Page.reload"), {});
    assert.equal(state.reloads, 1);

    const metrics = await router.sendCommand(sessionId, "Page.getLayoutMetrics");
    const viewport = { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 };
    const contentSize = { x: 0, y: 0, width: 1200, height: 3000 };
    assert.deepEqual(metrics, {
        layoutViewport: viewport,
        visualViewport: { ...viewport, scale: 1 },
        contentSize,
        cssLayoutViewport: viewport,
        cssVisualViewport: { ...viewport, scale: 1 },
        cssContentSize: contentSize
    });

    const tree = await router.sendCommand(sessionId, "Page.getFrameTree");
    assert.deepEqual(tree, {
        frameTree: {
            frame: { id: "sf-main", url: "https://example.com/next", loaderId: "sf-loader" },
            childFrames: []
        }
    });
});

test("enable/disable commands return {} across domains", async () => {
    const { router, sessionId } = setup();
    for (const method of [
        "Runtime.enable",
        "Runtime.disable",
        "DOM.enable",
        "DOM.disable",
        "Page.enable",
        "Page.disable",
        "Network.enable",
        "Network.disable",
        "Log.enable",
        "Log.disable",
        "Inspector.enable",
        "Inspector.disable"
    ]) {
        assert.deepEqual(await router.sendCommand(sessionId, method), {}, method);
    }
});

test("Network.enable publishes existing entries once; publishNetwork diffs without duplicates", async () => {
    const { router, sessionId, state } = setup();
    const events = [];
    router.onEvent(sessionId, (method, params) => events.push({ method, params }));

    state.network.push({
        url: "https://example.com/a.js",
        method: "GET",
        status: 200,
        type: "script",
        durationMs: 10,
        sizeBytes: 100,
        time: 1700000000000
    });
    await router.sendCommand(sessionId, "Network.enable");
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], {
        method: "Network.requestWillBeSent",
        params: {
            requestId: "sf-net-0",
            timestamp: 1700000000,
            request: { url: "https://example.com/a.js", method: "GET" },
            type: "script"
        }
    });
    assert.deepEqual(events[1], {
        method: "Network.responseReceived",
        params: {
            requestId: "sf-net-0",
            timestamp: 1700000000,
            response: { url: "https://example.com/a.js", status: 200, mimeType: "", type: "script" }
        }
    });

    router.publishNetwork();
    assert.equal(events.length, 2, "second publish must not duplicate");

    // Pending entry (status null): requestWillBeSent only, no responseReceived.
    state.network.push({
        url: "https://example.com/b.png",
        method: "GET",
        status: null,
        type: "image",
        durationMs: null,
        sizeBytes: null,
        time: 1700000001000
    });
    router.publishNetwork();
    assert.equal(events.length, 3);
    assert.equal(events[2].method, "Network.requestWillBeSent");
    assert.equal(events[2].params.requestId, "sf-net-1");

    // While disabled nothing is published (and the diff does not advance);
    // re-enabling flushes the missed entry.
    await router.sendCommand(sessionId, "Network.disable");
    state.network.push({
        url: "https://example.com/c.json",
        method: "POST",
        status: 404,
        type: "fetch",
        durationMs: 5,
        sizeBytes: 10,
        time: 1700000002000
    });
    router.publishNetwork();
    assert.equal(events.length, 3);
    await router.sendCommand(sessionId, "Network.enable");
    assert.equal(events.length, 5);
    assert.equal(events[3].params.requestId, "sf-net-2");
    assert.equal(events[4].method, "Network.responseReceived");
    assert.equal(events[4].params.response.status, 404);
});

test("Network.setCacheDisabled/getResponseBody are unsupported (-32000)", async () => {
    const { router, sessionId } = setup();
    await assert.rejects(
        router.sendCommand(sessionId, "Network.setCacheDisabled", { cacheDisabled: true }),
        isCdpError(-32000, "Network.setCacheDisabled is not supported by the virtual CDP server")
    );
    await assert.rejects(
        router.sendCommand(sessionId, "Network.getResponseBody", { requestId: "sf-net-0" }),
        isCdpError(-32000, "Network.getResponseBody is not supported by the virtual CDP server")
    );
});

test("publishConsole emits Runtime.consoleAPICalled and Log.entryAdded without duplicates", async () => {
    const { router, sessionId, state } = setup();
    const events = [];
    router.onEvent(sessionId, (method, params) => events.push({ method, params }));
    await router.sendCommand(sessionId, "Runtime.enable");

    state.console.push({ level: "log", text: "hello", time: 1700000000000 });
    router.publishConsole();
    assert.equal(events.length, 1);
    assert.deepEqual(events[0], {
        method: "Runtime.consoleAPICalled",
        params: {
            type: "log",
            args: [{ type: "string", value: "hello" }],
            executionContextId: 1,
            timestamp: 1700000000
        }
    });

    router.publishConsole();
    assert.equal(events.length, 1, "second publish must not duplicate");

    state.console.push({ level: "warn", text: "careful", time: 1700000001000 });
    router.publishConsole();
    assert.equal(events.length, 2);
    assert.equal(events[1].params.type, "warning");

    await router.sendCommand(sessionId, "Log.enable");
    state.console.push({ level: "error", text: "bad", time: 1700000002000 });
    router.publishConsole();
    const logEvents = events.filter((event) => event.method === "Log.entryAdded");
    assert.deepEqual(logEvents, [
        {
            method: "Log.entryAdded",
            params: { entry: { level: "error", text: "bad", timestamp: 1700000002 } }
        }
    ]);

    // With Runtime disabled but Log enabled, only Log.entryAdded is emitted.
    await router.sendCommand(sessionId, "Runtime.disable");
    const before = events.length;
    state.console.push({ level: "info", text: "fyi", time: 1700000003000 });
    router.publishConsole();
    assert.deepEqual(
        events.slice(before).map((event) => event.method),
        ["Log.entryAdded"]
    );
});

test("unknown method throws -32601 with the CDP-style message", async () => {
    const { router, sessionId } = setup();
    await assert.rejects(
        router.sendCommand(sessionId, "Foo.bar"),
        isCdpError(-32601, `'Foo.bar' wasn't found`)
    );
    await assert.rejects(
        router.sendCommand(sessionId, "Runtime.nope"),
        isCdpError(-32601, `'Runtime.nope' wasn't found`)
    );
});
