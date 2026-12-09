import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import test from "node:test";
import Fastify from "fastify";
import multipart from "@fastify/multipart";
import ts from "typescript";
import * as validation from "./marketplaceValidation.ts";

const require = createRequire(import.meta.url);
const source = await readFile(new URL("./marketplace.ts", import.meta.url), "utf8");
const metadata = {
    uuid: "com.nebula.test", title: "Test theme", image: "preview.png", author: "Superfission",
    version: "1.0.0", description: "Test package", tags: ["Theme"], payload: "theme.css", type: "theme",
    background_image: "", background_video: "",
};

async function fixture(t, options = {}) {
    const directory = await mkdtemp(join(tmpdir(), "nebula-marketplace-"));
    const assets = join(directory, "database_assets");
    await mkdir(assets);
    const rows = new Map();
    const model = {
        async count() { return rows.size; },
        async findAll({ offset, limit }) { return [...rows.values()].sort((a, b) => a.package_name.localeCompare(b.package_name)).slice(offset, offset + limit); },
        async findOne({ where }) { return rows.get(where.package_name) ?? null; },
        async create(data) {
            if (options.failCreate || rows.has(data.package_name)) throw new Error("private database details");
            rows.set(data.package_name, { ...data, get(key) { return this[key]; } });
        },
    };
    class Sequelize { define() { return model; } }
    const mocks = {
        sequelize: { Sequelize, DataTypes: { STRING: "STRING", TEXT: "TEXT", JSON: "JSON" } },
        "./config.js": { parsedDoc: {
            db: { name: "", username: "", password: "", postgres: false },
            postgres: {}, server: { server: { logging: false } },
            marketplace: { psk: options.key ?? "test-key" },
        } },
        "./marketplaceValidation.js": validation,
    };
    const compiled = ts.transpileModule(source.replaceAll("import.meta.url", JSON.stringify(pathToFileURL(join(directory, "server", "marketplace.js")).href)), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const exports = {};
    vm.runInNewContext(compiled, {
        exports, Buffer, Object, URL,
        require: (name) => Object.hasOwn(mocks, name) ? mocks[name] : require(name),
    });
    const app = Fastify();
    await app.register(multipart, { limits: { fileSize: options.fileSize ?? 1024 } });
    exports.marketplaceAPI(app);
    await app.ready();
    t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
    const create = (body = metadata, key = "test-key") => app.inject({ method: "POST", url: "/api/create-package", headers: { psk: key }, payload: body });
    const upload = (filename, content, packageName = metadata.uuid, key = "test-key") => app.inject({
        method: "POST", url: "/api/upload-asset",
        headers: { psk: key, packagename: packageName, "content-type": "multipart/form-data; boundary=nebula-test" },
        payload: `--nebula-test\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${content}\r\n--nebula-test--\r\n`,
    });
    return { app, assets, rows, create, upload, directory };
}

test("marketplace write authentication rejects wrong and sample credentials", async (t) => {
    const app = await fixture(t);
    assert.equal((await app.create(metadata, "wrong-key")).statusCode, 403);
    assert.equal((await app.upload("theme.css", "body{}", metadata.uuid, "wrong-key")).statusCode, 403);
    assert.equal(app.rows.size, 0);
    const sample = await fixture(t, { key: "CHANGEME" });
    assert.equal((await sample.create(metadata, "CHANGEME")).statusCode, 403);
});

test("package creation validates metadata, reports conflicts, and rolls back a failed insert", async (t) => {
    const app = await fixture(t);
    assert.equal((await app.create({ ...metadata, uuid: "../escape" })).statusCode, 400);
    assert.equal((await app.create({ ...metadata, tags: "not an array" })).statusCode, 400);
    assert.equal((await app.create()).statusCode, 201);
    assert.equal((await app.create()).statusCode, 409);
    assert.equal(app.rows.size, 1);
    const failed = await fixture(t, { failCreate: true });
    const response = await failed.create();
    assert.equal(response.statusCode, 409);
    assert.doesNotMatch(response.body, /private database/);
    assert.deepEqual(await readdir(failed.assets), []);
});

test("asset uploads cannot escape a package, follow a directory symlink, or overwrite files", async (t) => {
    const app = await fixture(t);
    await app.create();
    assert.equal((await app.upload("theme.css", "body{}")).statusCode, 201);
    assert.equal((await app.upload("theme.css", "replacement")).statusCode, 409);
    assert.equal(await readFile(join(app.assets, metadata.uuid, "theme.css"), "utf8"), "body{}");
    assert.equal((await app.upload("x.css", "bad", "../escape")).statusCode, 400);
    assert.equal((await app.upload("x.css", "bad", "missing.package")).statusCode, 404);
    await symlink(app.directory, join(app.assets, "linked.package"));
    assert.equal((await app.upload("x.css", "bad", "linked.package")).statusCode, 404);
});

test("oversized uploads leave no partial asset", async (t) => {
    const app = await fixture(t, { fileSize: 8 });
    await app.create();
    assert.equal((await app.upload("oversized.css", "0123456789abcdef")).statusCode, 413);
    assert.deepEqual(await readdir(join(app.assets, metadata.uuid)), []);
});

test("catalog pagination and package lookup return predictable client errors", async (t) => {
    const { app, create } = await fixture(t);
    await create();
    for (const page of ["0", "-1", "2junk", "1.2", "1000001"]) {
        assert.equal((await app.inject(`/api/catalog-assets/?page=${page}`)).statusCode, 400);
    }
    const catalog = await app.inject("/api/catalog-assets/");
    assert.equal(catalog.statusCode, 200);
    assert.equal(catalog.json().pages, 1);
    assert.ok(catalog.json().assets[metadata.uuid]);
    assert.equal((await app.inject(`/api/packages/${metadata.uuid}`)).statusCode, 200);
    assert.equal((await app.inject("/api/packages/missing.package")).statusCode, 404);
});
