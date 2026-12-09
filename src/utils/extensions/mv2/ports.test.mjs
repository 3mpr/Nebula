import assert from "node:assert/strict";
import test from "node:test";

const { PortRegistry } = await import("./ports.ts");

test("connect creates a client/server pair linked to each other", () => {
    const registry = new PortRegistry();
    const { client, server } = registry.connect({
        extId: "ext-alpha",
        name: "chat",
        senderTabId: 7,
        senderUrl: "https://example.com/page"
    });

    assert.equal(typeof client.portId, "string");
    assert.notEqual(client.portId, "");
    assert.equal(typeof server.portId, "string");
    assert.notEqual(server.portId, "");
    assert.notEqual(client.portId, server.portId);

    assert.equal(client.peerPortId, server.portId);
    assert.equal(server.peerPortId, client.portId);

    for (const port of [client, server]) {
        assert.equal(port.extId, "ext-alpha");
        assert.equal(port.name, "chat");
        assert.deepEqual(port.sender, {
            id: "ext-alpha",
            tabId: 7,
            url: "https://example.com/page"
        });
    }

    assert.equal(registry.has(client.portId), true);
    assert.equal(registry.has(server.portId), true);
    assert.equal(registry.has("no-such-port"), false);
});

test("connect defaults name to '' and omits absent sender fields", () => {
    const registry = new PortRegistry();
    const { client, server } = registry.connect({ extId: "ext-alpha" });

    assert.equal(client.name, "");
    assert.equal(server.name, "");
    // deepEqual distinguishes an absent key from `tabId: undefined`.
    assert.deepEqual(client.sender, { id: "ext-alpha" });
    assert.deepEqual(server.sender, { id: "ext-alpha" });
    assert.equal("tabId" in client.sender, false);
    assert.equal("url" in client.sender, false);
});

test("connect preserves a senderTabId of 0", () => {
    const registry = new PortRegistry();
    const { client, server } = registry.connect({ extId: "ext-alpha", senderTabId: 0 });
    assert.deepEqual(client.sender, { id: "ext-alpha", tabId: 0 });
    assert.deepEqual(server.sender, { id: "ext-alpha", tabId: 0 });
});

test("port ids are unique across many pairs", () => {
    const registry = new PortRegistry();
    const ids = new Set();
    for (let i = 0; i < 50; i += 1) {
        const { client, server } = registry.connect({ extId: "ext-alpha" });
        assert.equal(ids.has(client.portId), false);
        assert.equal(ids.has(server.portId), false);
        ids.add(client.portId);
        ids.add(server.portId);
    }
    assert.equal(ids.size, 100);
});

test("routeMessage delivers to the peer in both directions, by reference", () => {
    const registry = new PortRegistry();
    const { client, server } = registry.connect({ extId: "ext-alpha", name: "chat" });

    const fromClient = { text: "hello server" };
    const toServer = registry.routeMessage(client.portId, fromClient);
    assert.equal(toServer.toPortId, server.portId);
    assert.equal(toServer.message, fromClient);

    const fromServer = { text: "hello client" };
    const toClient = registry.routeMessage(server.portId, fromServer);
    assert.equal(toClient.toPortId, client.portId);
    assert.equal(toClient.message, fromServer);

    // Falsy payloads are still routed, not treated as unknown ports.
    assert.deepEqual(registry.routeMessage(client.portId, null), {
        toPortId: server.portId,
        message: null
    });
    assert.deepEqual(registry.routeMessage(client.portId, 0), {
        toPortId: server.portId,
        message: 0
    });
    assert.deepEqual(registry.routeMessage(server.portId, undefined), {
        toPortId: client.portId,
        message: undefined
    });
});

test("routeMessage returns null for an unknown port", () => {
    const registry = new PortRegistry();
    const { client } = registry.connect({ extId: "ext-alpha" });
    assert.equal(registry.routeMessage("no-such-port", { hi: 1 }), null);
    assert.equal(registry.routeMessage("", { hi: 1 }), null);
    // The live pair is undisturbed by the failed lookups.
    assert.equal(registry.has(client.portId), true);
});

test("disconnect removes the pair and returns the peer exactly once", () => {
    const registry = new PortRegistry();
    const { client, server } = registry.connect({ extId: "ext-alpha" });

    assert.equal(registry.disconnect(client.portId), server.portId);
    assert.equal(registry.has(client.portId), false);
    assert.equal(registry.has(server.portId), false);
    assert.equal(registry.routeMessage(client.portId, "x"), null);
    assert.equal(registry.routeMessage(server.portId, "x"), null);

    // Second disconnects, from either end, report nothing more.
    assert.equal(registry.disconnect(client.portId), null);
    assert.equal(registry.disconnect(server.portId), null);
});

test("disconnect initiated from the server end returns the client", () => {
    const registry = new PortRegistry();
    const { client, server } = registry.connect({ extId: "ext-alpha" });
    assert.equal(registry.disconnect(server.portId), client.portId);
    assert.equal(registry.disconnect(server.portId), null);
    assert.equal(registry.has(client.portId), false);
    assert.equal(registry.has(server.portId), false);
});

test("disconnect returns null for an unknown port and leaves pairs intact", () => {
    const registry = new PortRegistry();
    const { client, server } = registry.connect({ extId: "ext-alpha" });
    assert.equal(registry.disconnect("no-such-port"), null);
    assert.equal(registry.has(client.portId), true);
    assert.equal(registry.has(server.portId), true);
});

test("disconnecting one pair does not disturb other pairs", () => {
    const registry = new PortRegistry();
    const first = registry.connect({ extId: "ext-alpha", name: "one" });
    const second = registry.connect({ extId: "ext-alpha", name: "two" });

    registry.disconnect(first.client.portId);
    assert.equal(registry.has(second.client.portId), true);
    assert.equal(registry.has(second.server.portId), true);
    assert.deepEqual(registry.routeMessage(second.client.portId, "ping"), {
        toPortId: second.server.portId,
        message: "ping"
    });
});

test("clearExtension removes only that extension's pairs and returns peer ids", () => {
    const registry = new PortRegistry();
    const a1 = registry.connect({ extId: "ext-alpha", name: "a1" });
    const a2 = registry.connect({ extId: "ext-alpha", name: "a2" });
    const b1 = registry.connect({ extId: "ext-beta", name: "b1" });

    // Peer of each removed port (client end created before its server end):
    // a1.client -> a1.server, a1.server -> a1.client, then a2 likewise.
    assert.deepEqual(registry.clearExtension("ext-alpha"), [
        a1.server.portId,
        a1.client.portId,
        a2.server.portId,
        a2.client.portId
    ]);

    for (const port of [a1.client, a1.server, a2.client, a2.server]) {
        assert.equal(registry.has(port.portId), false);
        assert.equal(registry.routeMessage(port.portId, "x"), null);
    }

    // The other extension's pair is untouched and still routes.
    assert.equal(registry.has(b1.client.portId), true);
    assert.equal(registry.has(b1.server.portId), true);
    assert.deepEqual(registry.routeMessage(b1.server.portId, "still live"), {
        toPortId: b1.client.portId,
        message: "still live"
    });

    // Clearing again (or an unknown extension) removes and returns nothing.
    assert.deepEqual(registry.clearExtension("ext-alpha"), []);
    assert.deepEqual(registry.clearExtension("ext-unknown"), []);
    assert.equal(registry.has(b1.client.portId), true);
});

test("mutating a returned PortInfo does not corrupt routing", () => {
    const registry = new PortRegistry();
    const { client, server } = registry.connect({ extId: "ext-alpha" });
    const clientId = client.portId;
    const serverId = server.portId;
    client.peerPortId = "forged";
    client.portId = "forged";
    client.sender.id = "forged";
    server.peerPortId = "forged";

    // Routing uses the registry's own records, keyed by the original ids,
    // and still reaches the real peer.
    assert.equal(registry.has(clientId), true);
    assert.equal(registry.has(serverId), true);
    assert.deepEqual(registry.routeMessage(clientId, "ok"), {
        toPortId: serverId,
        message: "ok"
    });
    assert.deepEqual(registry.routeMessage(serverId, "ok"), {
        toPortId: clientId,
        message: "ok"
    });
});
