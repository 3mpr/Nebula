import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { AI_PARTNER, partnerBrowserUrl } from "./aiPartner.ts";

test("the partner website opens through the localized Superfission browser", () => {
    for (const lang of ["en_US", "jp"]) {
        const link = new URL(partnerBrowserUrl(lang), "https://nebula.example");
        assert.equal(link.pathname, `/${lang}/browser/`);
        assert.equal(link.searchParams.get("url"), "https://gpt.crax.lol");
        assert.equal(link.searchParams.size, 1);
    }
    assert.equal(partnerBrowserUrl("../unsafe"), partnerBrowserUrl("en_US"));
});

test("the partner uses its documented OpenAI-compatible API base", () => {
    assert.equal(AI_PARTNER.apiBase, `${AI_PARTNER.website}/v1`);
});

test("AI chat advertises the partnership with a browser-routed link and private key input", async () => {
    const markup = await readFile(new URL("../components/AIChat.astro", import.meta.url), "utf8");
    assert.match(markup, /Superfission partner/);
    assert.match(markup, /Free API keys\./);
    assert.match(markup, /Generous limits\./);
    assert.match(markup, /Superfission is partnered with/);
    // No target=_blank: the link opens in a Superfission browser tab
    // (workspace capture handler / app-wide link routing), never a real tab.
    assert.match(markup, /href=\{partnerBrowserUrl\(lang\)\}[\s\S]*?data-partner-link/);
    assert.doesNotMatch(markup, /href=\{partnerBrowserUrl\(lang\)\}[\s\S]*?target="_blank"/);
    assert.match(markup, /data-api-key type="password"/);
    assert.match(markup, /Only use providers and Wisp servers you trust/);
    assert.match(markup, /Superfission does not save your chats; API providers may retain requests/);
});

test("AI chat is reachable from desktop and mobile navigation and the Superfission browser", async () => {
    for (const file of ["Header.astro", "MobileNavigation.astro"]) {
        const markup = await readFile(new URL(`../components/${file}`, import.meta.url), "utf8");
        assert.match(markup, /text="AI Chat" route=\{sfDestUrl\(lang, 'ai'\)\}/);
        assert.doesNotMatch(markup, /text="AI Chat"[^>]*reload/);
    }
    const home = await readFile(new URL("../pages/[lang]/index.astro", import.meta.url), "utf8");
    assert.match(home, /<BrowserWorkspace\b/);
    const workspace = await readFile(new URL("../components/BrowserWorkspace.astro", import.meta.url), "utf8");
    assert.match(workspace, /data-action="open-app"[^>]*data-sf="ai"/);
});
