import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";

const page = readFileSync(new URL("../loading.astro", import.meta.url), "utf8");
const component = readFileSync(new URL("../../components/Loading.astro", import.meta.url), "utf8");
const bootstrap = /FONT_OBFUSCATION|ob-fonts|roboto-obf|SettingsLoader|ClientRouter|astro:transitions|proxy-context|scramjet|libcurl|epoxy|baremux|serviceWorker/i;

test("loading is a standalone, prerendered document with no app runtime", () => {
    assert.deepEqual(
        [...page.matchAll(/^import\s+.*?from\s+["']([^"']+)["'];/gm)].map((match) => match[1]),
        ["@components/Loading.astro"]
    );
    assert.match(page, /export const prerender = true;/);
    assert.match(page, /<!doctype html>/i);
    assert.match(page, /<html lang="en">/);
    assert.match(page, /<meta charset="UTF-8"\s*\/>/);
    assert.match(page, /name="viewport" content="width=device-width, initial-scale=1\.0"/);
    assert.match(page, /<title>Loading page\.\.\.<\/title>/);
    assert.match(page, /<link rel="stylesheet" href="\/nebula\.css"\s*\/>/);
    assert.match(page, /<LoadingComponent\s*\/>/);
    for (const source of [page, component]) {
        assert.doesNotMatch(source, /<script\b|\bon\w+\s*=|\bclient:|@import|@font-face/i);
        assert.doesNotMatch(source, bootstrap);
    }
    assert.doesNotMatch(page, /@layouts|@utils|tailwind|<Layout\b/);
});

test("the loader keeps its theme colors, full-frame centering, logo size, and CSS pulse without Tailwind", () => {
    assert.match(page, /html,\s*body\s*\{\s*height: 100%;\s*margin: 0;/);
    const dom = new JSDOM(component);
    try {
        const { document } = dom.window;
        const loader = document.querySelector(".loading");
        const logo = loader.querySelector("svg");
        assert.equal(logo.getAttribute("viewBox"), "0 0 400 400");
        assert.equal(logo.querySelector("path").getAttribute("fill"), "currentColor");
        assert.ok(logo.querySelector("path").getAttribute("d").length > 1000);
        const rules = [...document.styleSheets[0].cssRules];
        const frame = rules.find((rule) => rule.selectorText === ".loading").style;
        assert.equal(frame.width, "100%");
        assert.equal(frame.height, "100%");
        assert.equal(frame.getPropertyValue("background-color"), "var(--background-primary)");
        assert.equal(frame.color, "var(--navbar-text-color)");
        assert.equal(frame.display, "flex");
        assert.equal(frame.getPropertyValue("justify-content"), "center");
        assert.equal(frame.getPropertyValue("align-items"), "center");
        const pulse = rules.find((rule) => rule.selectorText === ".animate-pulse-brighter").style;
        assert.equal(pulse.width, "12rem");
        assert.equal(pulse.height, "11rem");
        assert.equal(pulse.animation, "pulse-brighter 2s infinite");
        const keyframes = rules.find((rule) => rule.name === "pulse-brighter");
        assert.equal(keyframes.cssRules[0].style.opacity, "1");
        assert.equal(keyframes.cssRules[1].style.opacity, "0.5");
    } finally {
        dom.window.close();
    }
});

// Run after either production build:
// LOADING_BUILD_DIR=/absolute/path/to/dist node --test src/pages/loading/index.test.mjs
test("production /loading/ stays script-free with no bootstrap, font, or proxy resources", {
    skip: !process.env.LOADING_BUILD_DIR && "Set LOADING_BUILD_DIR to a production build's dist directory"
}, (t) => {
    const buildDir = resolve(process.env.LOADING_BUILD_DIR);
    const clientDir = existsSync(join(buildDir, "client")) ? join(buildDir, "client") : buildDir;
    const route = join(clientDir, "loading/index.html");
    assert.ok(existsSync(route), `Missing prerendered /loading/ at ${route}`);
    const html = readFileSync(route, "utf8");
    const dom = new JSDOM(html, { url: "https://nebula.test/loading/index.html" });
    try {
        const { document } = dom.window;
        assert.equal(document.title, "Loading page...");
        assert.equal(document.querySelectorAll(".loading svg path").length, 1);
        assert.equal(document.querySelectorAll("iframe, astro-island, video, img, object, embed").length, 0);
        assert.equal(document.querySelectorAll("[src], [srcset]").length, 0);
        assert.doesNotMatch(html, bootstrap);
        assert.doesNotMatch(html, /\bon\w+\s*=|\bclient:/i);
        const links = [...document.querySelectorAll("link")];
        assert.ok(links.length > 0);
        assert.ok(links.every((link) => link.rel === "stylesheet"));
        assert.ok(links.some((link) => new URL(link.href).pathname === "/nebula.css"));
        const stylesheets = links.map((link) => {
            const url = new URL(link.href);
            assert.equal(url.origin, "https://nebula.test");
            assert.match(url.pathname, /\.css$/);
            return readFileSync(join(clientDir, url.pathname), "utf8");
        });
        const css = [...document.querySelectorAll("style")].map((style) => style.textContent)
            .concat(stylesheets).join("\n");
        assert.match(css, /--background-primary\s*:\s*#202124/i);
        assert.match(css, /--navbar-text-color\s*:\s*#8ab4f8/i);
        assert.match(css, /pulse-brighter/);
        assert.doesNotMatch(css, /@import|@font-face|\burl\s*\(/i);
        assert.doesNotMatch(css, bootstrap);
        t.diagnostic(`${route}: ${Buffer.byteLength(html)} HTML bytes; ${document.scripts.length} scripts; ${links.length} CSS links; no font or proxy resources`);
        assert.deepEqual(
            [...document.scripts].map((script) => script.outerHTML),
            [],
            "Post-build hooks must preserve the script-free loading document"
        );
    } finally {
        dom.window.close();
    }
});
