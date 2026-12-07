import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

// Run with: node --test server/health.test.mjs
// Execute the real startup code and Fastify/middie routing without config, SSR build, or a DB.
const require = createRequire(import.meta.url);
const Fastify = require("fastify");
const middie = require("@fastify/middie");
const masqr = require("@rubynetwork/corlink-fastify");
const ts = require("typescript");
const serverURL = new URL("./server.ts", import.meta.url);
const source = readFileSync(serverURL, "utf8").replaceAll("import.meta.url", JSON.stringify(serverURL.href));
const code = ts.transpileModule(source, {
    compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
        esModuleInterop: true
    }
}).outputText;

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return { promise, resolve };
}

function fixture(t, options = {}) {
    const listening = deferred();
    const syncStarted = deferred();
    const setupStarted = deferred();
    const state = {
        process: { env: {}, exitCode: undefined, once() {} },
        errors: [],
        imports: [],
        ssrPaths: [],
        staticOptions: [],
        syncCalls: 0,
        setupCalls: 0,
        dbCloseCalls: 0,
        closeCalls: 0
    };
    const noPlugin = async () => {};
    const color = Object.assign((text) => text, { bold: (text) => text });
    const mocks = {
        fastify: (config) => {
            state.app = Fastify(config);
            const close = state.app.close.bind(state.app);
            state.app.close = async () => {
                state.closeCalls++;
                await close();
            };
            state.app.listen = async () => {
                await state.app.ready();
                listening.resolve();
                if (options.listenGate) await options.listenGate.promise;
                if (options.failure === "listen") throw new Error("private-config-secret");
                return "http://localhost:8080";
            };
            return state.app;
        },
        "@fastify/compress": async () => {
            if (options.failure === "plugin") throw new Error("private-config-secret");
        },
        "@fastify/helmet": noPlugin,
        "@fastify/multipart": noPlugin,
        "@fastify/static": async (_app, config) => { state.staticOptions.push(config); },
        "@fastify/middie": middie,
        "@rubynetwork/corlink-fastify": masqr,
        chalk: { hex: () => color },
        "gradient-string": () => ({ multiline: (text) => text }),
        "./config.js": {
            parsedDoc: {
                server: { server: { logging: false, port: 8080 } },
                marketplace: { enabled: !!options.marketplace, psk: "private-config-secret" },
                masqr: {
                    enabled: !!options.masqr,
                    failed: options.deniedFile || fileURLToPath(new URL("../failed.html", import.meta.url)),
                    whitelisted: ["allowed.test"],
                    url: "https://invalid.example"
                }
            }
        },
        "./serverFactory.js": { serverFactory: (handler) => createServer(handler) },
        "./marketplace.js": {
            catalogAssets: {
                sync: async () => {
                    state.syncCalls++;
                    syncStarted.resolve();
                    if (options.syncGate) await options.syncGate.promise;
                    if (options.failure === "sync") throw new Error("private-config-secret");
                }
            },
            db: {
                close: async () => {
                    state.dbCloseCalls++;
                    if (options.closeFailure) throw new Error("private-config-secret");
                }
            },
            marketplaceAPI: (app) => {
                app.get("/api/catalog-stats/", () => ({ enabled: true }));
            }
        },
        "./dbSetup.js": {
            setupDB: async () => {
                state.setupCalls++;
                setupStarted.resolve();
                if (options.setupGate) await options.setupGate.promise;
                if (options.failure === "setup") throw new Error("private-config-secret");
            }
        },
        "../dist/server/entry.mjs": {
            handler: (request, response, next) => {
                state.ssrPaths.push(request.url);
                if (request.url.startsWith("/api/")) return next();
                // Deliberately greedy: health must explicitly bypass the SSR middleware.
                response.end("SSR page");
            }
        }
    };
    const startup = new Script(`(async () => { ${code}\n })()`, {
        filename: fileURLToPath(serverURL)
    }).runInNewContext({
        exports: {},
        require: (specifier) => {
            state.imports.push(specifier);
            return Object.hasOwn(mocks, specifier) ? mocks[specifier] : require(specifier);
        },
        process: state.process,
        console: { log() {}, error: (...args) => state.errors.push(args.join(" ")) },
        URL
    });
    t.after(async () => {
        options.listenGate?.resolve();
        options.syncGate?.resolve();
        options.setupGate?.resolve();
        await startup;
        if (!state.closeCalls) await state.app.close();
    });
    return { state, startup, listening, syncStarted, setupStarted };
}

async function expectHealth(app, path, statusCode, body) {
    const response = await app.inject(path);
    assert.equal(response.statusCode, statusCode);
    assert.deepEqual(response.json(), body);
    assert.equal(response.headers["cache-control"], "no-store");
    assert.doesNotMatch(response.body, /secret|psk|password|postgres|stack/i);
}

test("probes are cheap, bypass SSR, and do not load a disabled marketplace", async (t) => {
    const listenGate = deferred();
    const { state, startup, listening } = fixture(t, { listenGate });
    await listening.promise;
    await expectHealth(state.app, "/health/live?probe=1", 200, { status: "ok" });
    await expectHealth(state.app, "/health/ready", 503, { status: "not_ready" });
    listenGate.resolve();
    await startup;
    await expectHealth(state.app, "/health/ready/", 200, { status: "ready" });
    await expectHealth(state.app, "//health//live//", 200, { status: "ok" });
    const head = await state.app.inject({ method: "HEAD", url: "/health/live" });
    assert.equal(head.statusCode, 200);
    assert.equal(head.body, "");
    assert.equal(state.ssrPaths.length, 0);
    assert.equal(state.syncCalls, 0);
    assert.equal(state.setupCalls, 0);
    assert.ok(!state.imports.includes("./marketplace.js"));
    assert.ok(!state.imports.includes("./dbSetup.js"));
    assert.equal((await state.app.inject("/")).body, "SSR page");
    assert.equal(state.staticOptions.length, 1);
    assert.equal(state.process.exitCode, undefined);
});

test("readiness waits for both optional DB stages and probes bypass masquerade", async (t) => {
    const syncGate = deferred();
    const setupGate = deferred();
    const { state, startup, syncStarted, setupStarted } = fixture(t, {
        marketplace: true, masqr: true, syncGate, setupGate
    });
    await syncStarted.promise;
    await expectHealth(state.app, "/health/live", 200, { status: "ok" });
    await expectHealth(state.app, "/health/ready?probe=1", 503, { status: "not_ready" });
    assert.equal(state.setupCalls, 0);
    syncGate.resolve();
    await setupStarted.promise;
    await expectHealth(state.app, "/health/ready/", 503, { status: "not_ready" });
    setupGate.resolve();
    await startup;
    await expectHealth(state.app, "/health/ready", 200, { status: "ready" });
    assert.equal(state.syncCalls, 1);
    assert.equal(state.setupCalls, 1);
    assert.equal(state.ssrPaths.length, 0);
    const locked = await state.app.inject("/");
    assert.match(locked.headers["content-type"], /text\/html/);
    assert.match(locked.headers["set-cookie"], /^refreshcheck=/);
    const catalog = await state.app.inject({ url: "/api/catalog-stats/", headers: { host: "allowed.test" } });
    assert.deepEqual(catalog.json(), { enabled: true });
    assert.equal(state.staticOptions[1].prefix, "/packages/");
    await state.app.close();
    assert.equal(state.dbCloseCalls, 1);
});

test("health does not read the masquerade failure page", async (t) => {
    const { state, startup } = fixture(t, { masqr: true, deniedFile: "/nonexistent/health-probe-test.html" });
    await startup;
    await expectHealth(state.app, "/health/live", 200, { status: "ok" });
    await expectHealth(state.app, "/health/ready?probe=1", 200, { status: "ready" });
    assert.equal(state.process.exitCode, undefined);
});

for (const failure of ["plugin", "listen", "sync", "setup"]) {
    test(`${failure} startup failures close the app and fail without leaking details`, async (t) => {
        const { state, startup } = fixture(t, { marketplace: true, failure });
        await startup;
        assert.equal(state.process.exitCode, 1);
        assert.equal(state.closeCalls, 1);
        assert.equal(state.dbCloseCalls, failure === "plugin" ? 0 : 1);
        assert.deepEqual(state.errors, ["Server startup failed."]);
    });
}

test("cleanup failures are caught without exposing DB errors", async (t) => {
    const { state, startup } = fixture(t, { marketplace: true, failure: "sync", closeFailure: true });
    await startup;
    assert.equal(state.process.exitCode, 1);
    assert.deepEqual(state.errors, ["Server startup failed.", "Server cleanup failed."]);
});
