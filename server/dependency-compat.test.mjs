import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Sequelize, DataTypes } from "sequelize";

test("patched tar supports SQLite's synchronous source archive extraction API", async (t) => {
    const require = createRequire(import.meta.url);
    const sqliteRequire = createRequire(require.resolve("sqlite3/package.json"));
    const tar = sqliteRequire("tar");
    const directory = await mkdtemp(join(tmpdir(), "nebula-tar-compat-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const input = join(directory, "input");
    const output = join(directory, "output");
    await mkdir(input);
    await mkdir(output);
    await writeFile(join(input, "sqlite-source.txt"), "fixture");
    const archive = join(directory, "source.tar.gz");
    tar.createSync({ gzip: true, file: archive, cwd: input }, ["sqlite-source.txt"]);
    // Run the patched production helper, not a second copy of its implementation.
    execFileSync(process.execPath, [sqliteRequire.resolve("./deps/extract.js"), archive, output]);
    assert.equal(await readFile(join(output, "sqlite-source.txt"), "utf8"), "fixture");
});

test("Sequelize and the SQLite runtime can seed and read a local database", async () => {
    const db = new Sequelize({ dialect: "sqlite", storage: ":memory:", logging: false });
    try {
        const packages = db.define("compat_packages", { name: { type: DataTypes.STRING, unique: true } });
        await db.sync();
        await packages.create({ name: "com.nebula.compat" });
        assert.equal(await packages.count(), 1);
        assert.equal((await packages.findOne()).get("name"), "com.nebula.compat");
    } finally {
        await db.close();
    }
});
