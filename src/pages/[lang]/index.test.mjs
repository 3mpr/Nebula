import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("root and localized entry points render the Superfission browser directly with no landing page", () => {
    const rootPage = readFileSync(new URL("../index.astro", import.meta.url), "utf8");
    const localePage = readFileSync(new URL("./index.astro", import.meta.url), "utf8");

    for (const [label, source] of [
        ["src/pages/index.astro", rootPage],
        ["src/pages/[lang]/index.astro", localePage],
    ]) {
        assert.match(source, /import BrowserWorkspace from "@components\/BrowserWorkspace\.astro"/, label);
        assert.match(source, /noHeader="browser"/, label);
        assert.match(source, /<BrowserWorkspace\b/, label);
        assert.doesNotMatch(source, /nebula-input|neb-iframe|<Loading/, `${label} must not render the old landing page or redirect screen`);
    }
});

test("Superfission browser exposes native connection settings and internal tools without a landing-page exit", () => {
    const workspace = readFileSync(new URL("../../components/BrowserWorkspace.astro", import.meta.url), "utf8");
    assert.match(workspace, /import ConnectionSettings from "\.\/ConnectionSettings\.astro"/);
    assert.match(workspace, /<div data-connection-source hidden><ConnectionSettings lang=\{locale\} \/><\/div>/);
    assert.match(workspace, /data-action="open-app"[^>]*data-sf="connection"/);
    assert.match(workspace, /data-action="home"/);
    assert.doesNotMatch(workspace, /href=\{`\/\$\{locale\}\/`\}/, "workspace must not link out to an external landing page");
});
