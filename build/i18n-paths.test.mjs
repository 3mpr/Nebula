import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { join } from "node:path";

test("localized pages return independent path tables for Astro's route-specific cache", async () => {
    const directory = new URL("../src/pages/[lang]/", import.meta.url);
    const paths = [{ params: { lang: "en_US" } }, { params: { lang: "jp" } }];
    let checked = 0;
    async function verify(root) {
        for (const file of await readdir(root, { withFileTypes: true })) {
            const path = join(root, file.name);
            if (file.isDirectory()) { await verify(path); continue; }
            if (!file.name.endsWith(".astro")) continue;
            const source = await readFile(path, "utf8");
            const expression = source.match(/export const getStaticPaths = \(\) => ([^;]+);/)?.[1];
            assert.ok(expression, `Missing localized path table in ${path}`);
            const getPaths = new Function("STATIC_PATHS", `return (${expression});`);
            const first = getPaths(paths);
            const second = getPaths(paths);
            assert.deepEqual(first, paths);
            assert.notEqual(first, second, `${path} reused its route cache array`);
            assert.notEqual(first[0].params, second[0].params);
            first.keyed = new Map([["/another/route", first[0]]]);
            assert.equal(second.keyed, undefined);
            assert.equal(paths.keyed, undefined);
            checked++;
        }
    }
    await verify(decodeURIComponent(directory.pathname));
    assert.equal(checked, 13);
});
