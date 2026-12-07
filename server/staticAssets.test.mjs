import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import fastifyCompress from "@fastify/compress";
import fastifyMiddie from "@fastify/middie";
import fastifyStatic from "@fastify/static";
import Fastify from "fastify";
import ts from "typescript";
import { clientStaticOptions } from "./staticAssets.js";

// Run with: node --test server/staticAssets.test.mjs
// Exercise the real Fastify/static/compress plugins, not a mock response object.
const IMMUTABLE = "public, max-age=31536000, immutable";
const REVALIDATE = "public, max-age=0, must-revalidate";
const chunk = "export const build = 'cache-policy-fixture';\n".repeat(512);
const hashedFiles = [
    "_astro/client.B-RBhW6C.js",
    "_astro/Loader.astro_astro_type_script_index_0_lang.CodGoke_.js",
    "_astro/Layout.lRgPgiW8.css",
    "_astro/nested/image.q-vs06AA.png",
    "_astro/Roboto.CjGhQ2_b.woff2",
    "_astro/module.DwaR_yyt.wasm"
];
const mutableFiles = [
    "index.html", "index.svg", "en_US/index.html", "sw.js", "manifest.webmanifest",
    "marketplace-config.js", "nebula.css", "ob-fonts.js", "ob-fonts.css",
    "roboto-obf.woff2", "roboto-obf.ttf", "roboto-obf-mappings.json",
    "roboto-obf-reverse-mappings.json", "ttf/Roboto-Regular.ttf",
    "scram/scramjet.js", "scram/scramjet.wasm", "scram-controller/controller.sw.js",
    "epoxy/index.js", "libcurl/index.js", "proxyContext.js",
    "_astro/runtime.js", "_astro/styles.css", "_astro/chunk.short.js",
    "_astro/chunk.ABCDEFGH123.js", "_astro/index.ABCDEFGH.html",
    "_astro/config.ABCDEFGH.json", "_astro/chunk.ABCDEFGH.js.map",
    "_astro/chunk.ABCDEFGH.js.gz", "_astro/chunk.ABCDEFGH.js.br",
    "_astro/chunk.ABCDEFGH.js.deflate", "_astro-copy/client.B-RBhW6C.js",
    "scripts/client.B-RBhW6C.js", "scram/client.B-RBhW6C.js",
    "fonts/Roboto.CjGhQ2_b.woff2", "client.B-RBhW6C.js"
];

async function fixture(t, { configure, serverStartup = false } = {}) {
    const root = await mkdtemp(join(tmpdir(), "nebula-static-assets-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const name of [...hashedFiles, ...mutableFiles]) {
        const path = join(root, name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, chunk);
    }

    let app;
    if (serverStartup) {
        // Execute the real server registration without listening on a TCP port,
        // reading private config, importing the built SSR app, or loading the DB.
        const require = createRequire(import.meta.url);
        const serverURL = new URL("./server.ts", import.meta.url);
        const source = (await readFile(serverURL, "utf8"))
            .replaceAll("import.meta.url", JSON.stringify(serverURL.href));
        const { outputText } = ts.transpileModule(source, {
            compilerOptions: {
                target: ts.ScriptTarget.ES2022,
                module: ts.ModuleKind.CommonJS,
                esModuleInterop: true
            }
        });
        const noPlugin = async () => {};
        const processMock = { env: {}, once() {}, exitCode: undefined };
        const color = Object.assign((text) => text, { bold: (text) => text });
        const mocks = {
            fastify: (options) => {
                app = Fastify(options);
                app.listen = async () => { await app.ready(); };
                return app;
            },
            "@fastify/compress": fastifyCompress,
            "@fastify/middie": fastifyMiddie,
            "@fastify/static": async (instance, options) => {
                assert.equal(options.root, root);
                await fastifyStatic(instance, options);
            },
            "@fastify/helmet": noPlugin,
            "@fastify/multipart": noPlugin,
            "@rubynetwork/corlink-fastify": { masqr: noPlugin },
            chalk: { hex: () => color },
            "gradient-string": () => ({ multiline: (text) => text }),
            "./config.js": {
                parsedDoc: {
                    server: { server: { logging: false, port: 8080 } },
                    marketplace: { enabled: false },
                    masqr: { enabled: false }
                }
            },
            "./serverFactory.js": { serverFactory: (handler) => createServer(handler) },
            "./staticAssets.js": {
                clientStaticOptions(configuredRoot) {
                    assert.equal(configuredRoot, fileURLToPath(new URL("../dist/client", import.meta.url)));
                    return clientStaticOptions(root);
                }
            },
            "../dist/server/entry.mjs": {
                handler(request, response, next) {
                    if (request.url === "/ssr-page") {
                        response.setHeader("cache-control", "no-cache");
                        response.setHeader("content-type", "text/html");
                        response.end("SSR page");
                    } else {
                        next();
                    }
                }
            }
        };
        const errors = [];
        await new Script(`(async () => { ${outputText}\n })()`).runInNewContext({
            exports: {},
            require: (name) => Object.hasOwn(mocks, name) ? mocks[name] : require(name),
            process: processMock,
            console: { log() {}, error: (...args) => errors.push(args.join(" ")) },
            URL
        });
        assert.deepEqual(errors, []);
        assert.equal(processMock.exitCode, undefined);
    } else {
        app = Fastify();
        await app.register(fastifyCompress, { encodings: ["br", "gzip", "deflate"] });
        configure?.(app, root);
        await app.register(fastifyStatic, clientStaticOptions(root));
    }
    t.after(() => app.close());
    return app;
}

function assertVary(response) {
    assert.equal(String(response.headers.vary).split(",").map((field) => field.trim().toLowerCase())
        .filter((field) => field === "accept-encoding").length, 1);
}

test("only fingerprinted Astro build assets receive a one-year immutable policy", async (t) => {
    const app = await fixture(t);
    for (const file of hashedFiles) {
        for (const suffix of ["", "?v=mutable-name-is-irrelevant"]) {
            const response = await app.inject(`/${file}${suffix}`);
            assert.equal(response.statusCode, 200, file);
            assert.equal(response.headers["cache-control"], IMMUTABLE, file);
            assert.ok(response.headers.etag, file);
            assert.ok(response.headers["last-modified"], file);
            assertVary(response);
        }
    }
});

test("HTML, service worker, config, font and proxy runtimes always revalidate", async (t) => {
    const app = await fixture(t);
    for (const path of ["/", "/en_US/", ...mutableFiles.map((file) => `/${file}`), "/sw.js?v=ABCDEFGH"]) {
        const response = await app.inject(path);
        assert.equal(response.statusCode, 200, path);
        assert.equal(response.headers["cache-control"], REVALIDATE, path);
        assert.ok(response.headers.etag, path);
        assertVary(response);
    }
});

test("HEAD, conditional GET and byte ranges preserve cache policy and validators", async (t) => {
    const app = await fixture(t);
    for (const [url, policy] of [[`/${hashedFiles[0]}`, IMMUTABLE], ["/sw.js", REVALIDATE], ["/", REVALIDATE]]) {
        const get = await app.inject(url);
        const head = await app.inject({ method: "HEAD", url });
        assert.equal(head.statusCode, 200);
        assert.equal(head.body, "");
        assert.equal(head.headers["cache-control"], policy);
        assert.equal(head.headers.etag, get.headers.etag);
        assertVary(head);
        for (const headers of [
            { "if-none-match": get.headers.etag },
            { "if-modified-since": get.headers["last-modified"] }
        ]) {
            const conditional = await app.inject({ url, headers });
            assert.equal(conditional.statusCode, 304, url);
            assert.equal(conditional.body, "");
            assert.equal(conditional.headers["cache-control"], policy);
            assertVary(conditional);
        }
        const partial = await app.inject({ url, headers: { range: "bytes=0-15" } });
        assert.equal(partial.statusCode, 206);
        assert.equal(partial.headers["cache-control"], policy);
        assert.equal(partial.body, chunk.slice(0, 16));
        assertVary(partial);
    }
});

test("errors and missing hash-shaped URLs do not inherit immutable caching", async (t) => {
    const app = await fixture(t, { configure(instance) {
        instance.get("/error-page", (_request, reply) => reply.code(404).sendFile(hashedFiles[0]));
    } });
    for (const url of ["/_astro/missing.ABCDEFGH.js", "/missing.ABCDEFGH.js", "/error-page"]) {
        const response = await app.inject(url);
        assert.ok(response.statusCode >= 400, url);
        assert.doesNotMatch(response.headers["cache-control"] || "", /immutable/, url);
    }
    // light-my-request normalizes dot segments before Fastify sees the URL;
    // the resulting /sw.js must be classified by its actual served file.
    assert.equal((await app.inject("/_astro/%2e%2e/sw.js")).headers["cache-control"], REVALIDATE);
});

test("dynamic Brotli/gzip compression is preserved and identity responses also vary", async (t) => {
    const app = await fixture(t);
    for (const url of [`/${hashedFiles[0]}`, "/sw.js"]) {
        for (const [encoding, decode] of [["br", brotliDecompressSync], ["gzip", gunzipSync], ["identity", (data) => data]]) {
            const response = await app.inject({ url, headers: { "accept-encoding": encoding } });
            assert.equal(response.statusCode, 200);
            assert.equal(response.headers["cache-control"], url.startsWith("/_astro/") ? IMMUTABLE : REVALIDATE);
            assert.equal(response.headers["content-encoding"] || "identity", encoding);
            assert.equal(decode(response.rawPayload).toString(), chunk);
            assertVary(response);
        }
    }
});

test("existing stricter cache controls and Vary fields survive sendFile", async (t) => {
    const app = await fixture(t, { configure(instance) {
        instance.get("/private-file", (_request, reply) => reply.header("cache-control", "private, no-store")
            .header("vary", "Origin").sendFile(hashedFiles[0]));
        instance.get("/already-varies", (_request, reply) => reply.header("vary", ["Origin", "Accept-Encoding"])
            .sendFile(hashedFiles[0]));
        instance.get("/vary-star", (_request, reply) => reply.header("vary", "*").sendFile(hashedFiles[0]));
    } });
    const response = await app.inject("/private-file");
    assert.equal(response.headers["cache-control"], "private, no-store");
    assert.match(response.headers.vary, /Origin/);
    assertVary(response);
    const alreadyVaries = await app.inject("/already-varies");
    assert.match(String(alreadyVaries.headers.vary), /Origin/);
    assertVary(alreadyVaries);
    assert.equal((await app.inject("/vary-star")).headers.vary, "*");
});

test("real server startup wires the policy without affecting SSR or health responses", async (t) => {
    const app = await fixture(t, { serverStartup: true });
    const asset = await app.inject(`/${hashedFiles[0]}`);
    assert.equal(asset.statusCode, 200);
    assert.equal(asset.headers["cache-control"], IMMUTABLE);
    assertVary(asset);
    assert.equal((await app.inject("/sw.js")).headers["cache-control"], REVALIDATE);
    const page = await app.inject("/ssr-page");
    assert.equal(page.body, "SSR page");
    assert.equal(page.headers["cache-control"], "no-cache");
    for (const url of ["/health/live", "/health/ready"]) {
        const response = await app.inject(url);
        assert.equal(response.statusCode, 200);
        assert.equal(response.headers["cache-control"], "no-store");
    }
});
