import assert from "node:assert/strict";
import test, { describe } from "node:test";
import {
    googleRegistrableSite,
    googleServiceForUrl,
    isGoogleHost,
    isGoogleLongPollCandidate,
    normalizeGoogleSetCookie,
    sameSiteRelation,
    scramjetJarVerdict,
    scramjetSameSiteContext,
    storageAccessPlan,
} from "./google.ts";

// Shapes captured live (Chrome UA, curl -sI -L, 2026-12-11).
const NID = "NID=abc123; expires=Sun, 13-Jun-2027 04:53:25 GMT; path=/; domain=.google.com; Secure; HttpOnly; SameSite=none";
const STRP = "__Secure-STRP=xyz; expires=Sat, 12-Dec-2026 04:58:25 GMT; path=/; domain=.google.com; Secure; HttpOnly; SameSite=strict";
const SEARCH_SAMESITE = "SEARCH_SAMESITE=CgQI; expires=Thu, 10-Jun-2027 04:53:25 GMT; path=/; domain=.google.com; SameSite=strict";
const GAPS = "__Host-GAPS=1:abc:def; Expires=Mon, 11-Dec-2028 04:53:26 GMT; Path=/; Secure; HttpOnly; Priority=HIGH";

describe("isGoogleHost / googleRegistrableSite", () => {
    test("accepts google.* and subdomains incl. ccTLDs", () => {
        assert.equal(isGoogleHost("www.google.com"), true);
        assert.equal(isGoogleHost("mail.google.com"), true);
        assert.equal(isGoogleHost("accounts.google.com"), true);
        assert.equal(isGoogleHost("www.google.co.uk"), true);
        assert.equal(isGoogleHost("google.com.au"), true);
        assert.equal(googleRegistrableSite("mail.google.co.uk"), "google.co.uk");
        assert.equal(googleRegistrableSite("www.google.com"), "google.com");
    });
    test("rejects lookalikes", () => {
        assert.equal(isGoogleHost("google.com.evil.com"), false);
        assert.equal(isGoogleHost("evilgoogle.com"), false);
        assert.equal(isGoogleHost("googleusercontent.com"), false);
        assert.equal(isGoogleHost("example.com"), false);
        assert.equal(isGoogleHost(""), false);
        assert.equal(isGoogleHost(null), false);
    });
    test("non-google fallback is last two labels", () => {
        assert.equal(googleRegistrableSite("deep.sub.example.org"), "example.org");
        assert.equal(googleRegistrableSite("localhost"), "localhost");
    });
});

describe("googleServiceForUrl", () => {
    test("classifies services", () => {
        assert.equal(googleServiceForUrl("https://www.google.com/search?q=x"), "search");
        assert.equal(googleServiceForUrl("https://google.com/"), "search");
        assert.equal(googleServiceForUrl("https://mail.google.com/mail/u/0/"), "gmail");
        assert.equal(googleServiceForUrl("https://calendar.google.com/calendar/u/0/r"), "calendar");
        assert.equal(googleServiceForUrl("https://accounts.google.com/v3/signin/identifier"), "accounts");
        assert.equal(googleServiceForUrl("https://consent.google.com/ml?continue=x"), "consent");
        assert.equal(googleServiceForUrl("https://ogs.google.com/widget"), "google");
        assert.equal(googleServiceForUrl("https://example.com/"), null);
        assert.equal(googleServiceForUrl("not a url"), null);
    });
});

describe("sameSiteRelation / scramjetSameSiteContext", () => {
    test("google.ccTLD same-site that upstream naive rule misses", () => {
        assert.equal(sameSiteRelation("https://www.google.co.uk/", "https://mail.google.co.uk/mail"), "same-site");
        assert.equal(
            scramjetSameSiteContext("https://www.google.co.uk/", "https://mail.google.co.uk/mail", { destination: "", method: "POST" }),
            "strict",
        );
    });
    test("google.com family is same-site", () => {
        assert.equal(sameSiteRelation("https://mail.google.com/", "https://accounts.google.com/"), "same-site");
        assert.equal(sameSiteRelation("https://mail.google.com/", "https://mail.google.com/mail"), "same-origin");
    });
    test("cross-site contexts mirror upstream", () => {
        assert.equal(sameSiteRelation("https://example.com/", "https://www.google.com/"), "cross-site");
        assert.equal(
            scramjetSameSiteContext("https://example.com/", "https://www.google.com/", { destination: "iframe", method: "GET" }),
            "lax",
        );
        assert.equal(
            scramjetSameSiteContext("https://example.com/", "https://www.google.com/", { destination: "", method: "POST" }),
            "cross-site",
        );
        assert.equal(
            scramjetSameSiteContext("https://example.com/", "https://www.google.com/", { destination: "iframe", method: "GET", crossSiteRedirect: true }),
            "lax",
        );
        assert.equal(scramjetSameSiteContext(null, "https://www.google.com/", {}), "strict");
    });
    test("google.com vs google.co.uk are cross-site (different registrable sites)", () => {
        assert.equal(sameSiteRelation("https://www.google.com/", "https://www.google.co.uk/"), "cross-site");
    });
});

describe("storageAccessPlan", () => {
    test("first-party google tab: native, do not force (force makes hasStorageAccess false pre-grant)", () => {
        const plan = storageAccessPlan("https://mail.google.com/mail/u/0/", "https://mail.google.com/mail/u/0/");
        assert.equal(plan.mode, "native");
        assert.equal(plan.force, false);
        const accounts = storageAccessPlan("https://accounts.google.com/v3/signin", "https://mail.google.com/mail/u/0/");
        assert.equal(accounts.mode, "native");
    });
    test("cross-site embed on third-party proxied top: shim forced", () => {
        const plan = storageAccessPlan("https://accounts.google.com/v3/signin", "https://example.com/page");
        assert.equal(plan.mode, "shim");
        assert.equal(plan.force, true);
    });
    test("unparseable defaults to native", () => {
        assert.equal(storageAccessPlan(null, null).mode, "native");
    });
});

describe("scramjetJarVerdict + normalizeGoogleSetCookie", () => {
    test("live Google cookies pass the jar unchanged", () => {
        for (const [header, url] of [
            [NID, "https://www.google.com/"],
            [STRP, "https://www.google.com/"],
            [SEARCH_SAMESITE, "https://www.google.com/"],
            [GAPS, "https://accounts.google.com/v3/signin/identifier"],
        ]) {
            assert.equal(scramjetJarVerdict(header).accepted, true, header);
            assert.equal(normalizeGoogleSetCookie(header, url), header, header);
        }
    });
    test("SameSite=None without Secure gains Secure", () => {
        const bad = "NID=abc; path=/; domain=.google.com; HttpOnly; SameSite=none";
        const fixed = normalizeGoogleSetCookie(bad, "https://calendar.google.com/calendar/u/0/r");
        assert.match(fixed, /;\s*Secure$/i);
        assert.equal(scramjetJarVerdict(fixed.replace("NID=", "__Secure-NID=")).accepted, true);
    });
    test("__Host- with Domain and no Path is repaired to jar-accepted shape", () => {
        const bad = "__Host-GAPS=1:x; Domain=.google.com; Secure; HttpOnly";
        assert.equal(scramjetJarVerdict(bad).accepted, false);
        const fixed = normalizeGoogleSetCookie(bad, "https://accounts.google.com/v3/signin/identifier");
        assert.equal(scramjetJarVerdict(fixed).accepted, true, fixed);
        assert.doesNotMatch(fixed, /domain=/i);
        assert.match(fixed, /Path=\//);
    });
    test("__Secure- without Secure gains Secure", () => {
        const fixed = normalizeGoogleSetCookie("__Secure-STRP=x; path=/; domain=.google.com; SameSite=strict", "https://www.google.com/");
        assert.equal(scramjetJarVerdict(fixed).accepted, true, fixed);
    });
    test("Partitioned gains Secure + SameSite=None", () => {
        const fixed = normalizeGoogleSetCookie("SID=abc; path=/; domain=.google.com; Partitioned", "https://www.google.com/");
        assert.match(fixed, /Secure/);
        assert.match(fixed, /SameSite=None/);
        const wrong = normalizeGoogleSetCookie("SID=abc; path=/; SameSite=Lax; Partitioned; Secure", "https://www.google.com/");
        assert.match(wrong, /SameSite=None/);
        assert.doesNotMatch(wrong, /SameSite=Lax/);
    });
    test("non-Google hosts are never rewritten", () => {
        const bad = "__Host-X=1; Domain=.example.com; SameSite=None";
        assert.equal(normalizeGoogleSetCookie(bad, "https://example.com/"), bad);
        assert.equal(normalizeGoogleSetCookie(bad, "not a url"), bad);
    });
});

describe("isGoogleLongPollCandidate", () => {
    test("gmail/calendar XHR sync qualify, documents/assets/search do not", () => {
        assert.equal(isGoogleLongPollCandidate("https://mail.google.com/mail/u/0/?ui=2&ik=abc&view=tl", { destination: "" }), true);
        assert.equal(isGoogleLongPollCandidate("https://calendar.google.com/calendar/u/0/r", { destination: "" }), true);
        assert.equal(isGoogleLongPollCandidate("https://mail.google.com/mail/u/0/", { destination: "document" }), false);
        assert.equal(isGoogleLongPollCandidate("https://mail.google.com/mail/u/0/mail.js", { destination: "" }), false);
        assert.equal(isGoogleLongPollCandidate("https://www.google.com/search?q=x", { destination: "" }), false);
        assert.equal(isGoogleLongPollCandidate("https://example.com/mail", { destination: "" }), false);
    });
});
