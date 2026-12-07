import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const code = ts.transpileModule(await readFile(new URL("./serverFactory.ts", import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

function fixture(enabled = true, routeError = false) {
    const routed = [];
    const exports = {};
    vm.runInNewContext(code, { exports, require: (name) => {
        if (name === "./config.js") return { parsedDoc: { server: { server: { wisp: enabled } } } };
        if (name === "@mercuryworkshop/wisp-js/server") return { server: { routeRequest(request) {
            if (routeError) throw new Error("Routing failed");
            routed.push(request.url);
        } } };
        return require(name);
    } });
    const server = exports.serverFactory(() => {});
    const upgrade = (url) => {
        const socket = Object.assign(new EventEmitter(), { destroyed: false, destroy() { this.destroyed = true; } });
        server.emit("upgrade", { url }, socket, Buffer.alloc(0));
        return socket;
    };
    return { routed, upgrade };
}

test("only the exact enabled Wisp endpoint accepts upgrades; query values are removed", () => {
    const app = fixture();
    assert.equal(app.upgrade("/wisp/").destroyed, false);
    assert.equal(app.upgrade("/wisp/?token=private").destroyed, false);
    assert.deepEqual(app.routed, ["/wisp/", "/wisp/"]);
    for (const url of [undefined, "/", "/wisp", "/nested/wisp/", "//wisp/", "/wisp/#bad", "http://example.com/wisp/"]) {
        assert.equal(app.upgrade(url).destroyed, true);
    }
});

test("disabled Wisp, malformed values, route failures, and socket errors close safely", () => {
    assert.equal(fixture(false).upgrade("/wisp/").destroyed, true);
    assert.equal(fixture().upgrade({}).destroyed, true);
    assert.equal(fixture(true, true).upgrade("/wisp/").destroyed, true);
    const socket = fixture().upgrade("/wisp/");
    socket.emit("error", new Error("Disconnected"));
    assert.equal(socket.destroyed, true);
});
