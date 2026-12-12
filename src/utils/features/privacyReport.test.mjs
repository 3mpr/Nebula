import assert from "node:assert/strict";
import test from "node:test";
import {
    analyzePrivacy,
    isTrackerHost,
    registrableHost,
    sameSite,
    summarizePrivacy,
} from "./privacyReport.ts";

test("registrableHost handles second-level suffixes", () => {
    assert.equal(registrableHost("www.example.co.uk"), "example.co.uk");
    assert.equal(registrableHost("example.co.uk"), "example.co.uk");
    assert.equal(registrableHost("co.uk"), "co.uk");
    assert.equal(registrableHost("deep.sub.example.com.au"), "example.com.au");
    assert.equal(registrableHost("www.example.co.jp"), "example.co.jp");
    assert.equal(registrableHost("loja.example.com.br"), "example.com.br");
    assert.equal(registrableHost("www.example.org.uk"), "example.org.uk");
});

test("registrableHost uses last two labels and normalizes input", () => {
    assert.equal(registrableHost("a.b.c.example.com"), "example.com");
    assert.equal(registrableHost("example.com"), "example.com");
    assert.equal(registrableHost("WWW.Example.COM."), "example.com");
    assert.equal(registrableHost("example.com:8080"), "example.com");
    assert.equal(registrableHost("https://www.example.com/some/path?x=1"), "example.com");
    assert.equal(registrableHost("intranet"), "intranet");
    assert.equal(registrableHost(""), "");
});

test("registrableHost returns localhost and IPs as-is", () => {
    assert.equal(registrableHost("localhost"), "localhost");
    assert.equal(registrableHost("api.localhost"), "api.localhost");
    assert.equal(registrableHost("localhost:3000"), "localhost");
    assert.equal(registrableHost("127.0.0.1"), "127.0.0.1");
    assert.equal(registrableHost("192.168.0.1"), "192.168.0.1");
    assert.equal(registrableHost("::1"), "::1");
    assert.equal(registrableHost("[::1]"), "::1");
});

test("sameSite compares registrable hosts, including subdomains", () => {
    assert.equal(sameSite("www.example.com", "api.example.com"), true);
    assert.equal(sameSite("example.com", "example.com"), true);
    assert.equal(sameSite("www.shop.example.co.uk", "example.co.uk"), true);
    assert.equal(sameSite("WWW.Example.COM.", "example.com"), true);
    assert.equal(sameSite("127.0.0.1", "127.0.0.1"), true);
    assert.equal(sameSite("example.com", "example.co.uk"), false);
    assert.equal(sameSite("a.example.com", "b.other.com"), false);
    assert.equal(sameSite("127.0.0.1", "127.0.0.2"), false);
    assert.equal(sameSite("", "example.com"), false);
    assert.equal(sameSite("", ""), false);
});

test("isTrackerHost matches exact hosts and subdomains of trackers", () => {
    assert.equal(isTrackerHost("google-analytics.com"), true);
    assert.equal(isTrackerHost("www.google-analytics.com"), true);
    assert.equal(isTrackerHost("stats.google-analytics.com"), true);
    assert.equal(isTrackerHost("WWW.GOOGLE-ANALYTICS.COM."), true);
    assert.equal(isTrackerHost("connect.facebook.net"), true);
    assert.equal(isTrackerHost("platform.twitter.com"), true);
    assert.equal(isTrackerHost("bat.bing.com"), true);
    assert.equal(isTrackerHost("data.scorecardresearch.com"), true);
});

test("isTrackerHost does not match lookalike suffixes", () => {
    assert.equal(isTrackerHost("notfacebook.net"), false);
    assert.equal(isTrackerHost("fake-google-analytics.com"), false);
    assert.equal(isTrackerHost("facebook.net.evil.example"), false);
    assert.equal(isTrackerHost("google-analytics.com.evil.example"), false);
    assert.equal(isTrackerHost("example.com"), false);
    assert.equal(isTrackerHost("analytics.example.com"), false);
    assert.equal(isTrackerHost("localhost"), false);
    assert.equal(isTrackerHost("127.0.0.1"), false);
    assert.equal(isTrackerHost(""), false);
});

test("analyzePrivacy counts, dedupes hosts, and sorts third-party hosts", () => {
    const report = analyzePrivacy("https://www.example.com/page", [
        { url: "https://www.example.com/app.js", type: "script" },
        { url: "https://cdn.example.com/lib.js", type: "script" },
        { url: "/local.png", type: "image" },
        { url: "https://www.google-analytics.com/collect", type: "fetch" },
        { url: "https://www.google-analytics.com/collect", type: "fetch" },
        { url: "https://stats.google-analytics.com/collect", type: "fetch" },
        { url: "https://connect.facebook.net/sdk.js", type: "script" },
        { url: "https://images.example.net/a.png", type: "image" },
        { url: "https://images.example.net/b.png", type: "image" },
        { url: "https://static.other.org/lib.js", type: "script" },
    ]);
    assert.deepEqual(report, {
        pageHost: "www.example.com",
        total: 10,
        firstParty: 3,
        thirdParty: 7,
        trackersBlockedCandidate: 4,
        trackerHosts: [
            "connect.facebook.net",
            "stats.google-analytics.com",
            "www.google-analytics.com",
        ],
        thirdPartyHosts: [
            { host: "images.example.net", count: 2 },
            { host: "www.google-analytics.com", count: 2 },
            { host: "connect.facebook.net", count: 1 },
            { host: "static.other.org", count: 1 },
            { host: "stats.google-analytics.com", count: 1 },
        ],
    });
});

test("analyzePrivacy skips invalid and non-HTTP(S) URLs entirely", () => {
    const report = analyzePrivacy("https://example.com/", [
        { url: "data:image/png;base64,iVBORw0KGgo=" },
        { url: "blob:https://example.com/550e8400-e29b-41d4-a716-446655440000" },
        { url: "javascript:alert(1)" },
        { url: "ftp://example.com/file.txt" },
        { url: "https://exa mple.com/broken.js" },
        { url: "http://[::1" },
        { url: "" },
        {},
        { url: 42 },
        null,
        "https://cdn.example.net/only-counted.js",
        { url: "https://cdn.example.net/tracker-independent.js", type: "script" },
    ]);
    assert.deepEqual(report, {
        pageHost: "example.com",
        total: 2,
        firstParty: 0,
        thirdParty: 2,
        trackersBlockedCandidate: 0,
        trackerHosts: [],
        thirdPartyHosts: [{ host: "cdn.example.net", count: 2 }],
    });
});

test("analyzePrivacy handles an unusable page URL as all third-party", () => {
    const report = analyzePrivacy("not a page url", [
        { url: "https://cdn.example.net/a.js" },
        { url: "/relative.js" },
    ]);
    assert.equal(report.pageHost, "");
    assert.equal(report.total, 1);
    assert.equal(report.firstParty, 0);
    assert.equal(report.thirdParty, 1);
});

test("analyzePrivacy does not count a same-site tracker host as a blocked candidate", () => {
    const report = analyzePrivacy("https://www.google-analytics.com/", [
        { url: "https://www.google-analytics.com/collect", type: "fetch" },
    ]);
    assert.equal(report.firstParty, 1);
    assert.equal(report.trackersBlockedCandidate, 0);
    assert.deepEqual(report.trackerHosts, []);
    assert.deepEqual(report.thirdPartyHosts, []);
});

test("summarizePrivacy renders en and jp one-line summaries", () => {
    const mixed = analyzePrivacy("https://www.example.com/", [
        { url: "https://www.google-analytics.com/collect" },
        { url: "https://connect.facebook.net/sdk.js" },
        { url: "https://cdn.example.net/a.js" },
    ]);
    assert.equal(
        summarizePrivacy(mixed),
        "2 trackers blocked on this site · 3 third-party requests",
    );
    assert.equal(
        summarizePrivacy(mixed, "jp"),
        "2件のトラッカーがブロック候補です · 3件のサードパーティリクエスト",
    );
    assert.equal(
        summarizePrivacy(mixed, { locale: "jp" }),
        "2件のトラッカーがブロック候補です · 3件のサードパーティリクエスト",
    );
    assert.equal(
        summarizePrivacy({ trackersBlockedCandidate: 1, thirdParty: 1 }),
        "1 tracker blocked on this site · 1 third-party request",
    );
    assert.equal(
        summarizePrivacy({ trackersBlockedCandidate: 0, thirdParty: 0 }),
        "0 trackers blocked on this site · 0 third-party requests",
    );
    assert.equal(
        summarizePrivacy(
            { trackersBlockedCandidate: 12, thirdParty: 34 },
        ),
        "12 trackers blocked on this site · 34 third-party requests",
    );
});
