import assert from "node:assert/strict";
import { test } from "node:test";

const {
    PartitionedCookieJar,
    StorageAccessGrants,
    installStorageAccessShim,
    parseSetCookie,
    partitionKeyForTopLevel
} = await import("./partitionedCookies.ts");

const T0 = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function makeClock(start = T0) {
    let cur = start;
    return {
        now: () => cur,
        advance: (ms) => {
            cur += ms;
        },
        get: () => cur
    };
}

function names(records) {
    return records.map((r) => r.name);
}

// ---------------------------------------------------------------- parse

test("parseSetCookie: quoted value, attributes, domain normalization", () => {
    const rec = parseSetCookie(
        'sess="abc=def"; Domain=.Example.COM; Path=/app; Secure; HttpOnly; SameSite=Lax; Max-Age=3600',
        "https://www.example.com/app/page?x=1",
        { now: T0 }
    );
    assert.ok(rec);
    assert.equal(rec.name, "sess");
    assert.equal(rec.value, "abc=def", "surrounding DQUOTE pair stripped, inner = kept");
    assert.equal(rec.domain, "example.com");
    assert.equal(rec.path, "/app");
    assert.equal(rec.secure, true);
    assert.equal(rec.httpOnly, true);
    assert.equal(rec.sameSite, "Lax");
    assert.equal(rec.partitioned, false);
    assert.equal(rec.partitionKey, null);
    assert.equal(rec.hostOnly, false, "Domain attribute present => not host-only");
    assert.equal(rec.expiresAt, T0 + 3600 * 1000);
    assert.equal(rec.createdAt, T0);
});

test("parseSetCookie: bare number opts is accepted as now", () => {
    const rec = parseSetCookie("a=1", "https://example.com/", T0);
    assert.ok(rec);
    assert.equal(rec.createdAt, T0);
});

test("parseSetCookie: default-path is the directory of the request path", () => {
    assert.equal(
        parseSetCookie("a=1", "https://example.com/foo/bar/baz", { now: T0 }).path,
        "/foo/bar"
    );
    assert.equal(parseSetCookie("a=1", "https://example.com/foo/", { now: T0 }).path, "/foo");
    assert.equal(parseSetCookie("a=1", "https://example.com/foo", { now: T0 }).path, "/");
    assert.equal(parseSetCookie("a=1", "https://example.com/", { now: T0 }).path, "/");
    // Path attribute not starting with / falls back to the default-path.
    assert.equal(
        parseSetCookie("a=1; Path=relative", "https://example.com/foo/bar", { now: T0 }).path,
        "/foo"
    );
    // Empty value is allowed; absent Domain => host-only request host.
    const rec = parseSetCookie("empty=", "https://www.example.com/x/y", { now: T0 });
    assert.equal(rec.value, "");
    assert.equal(rec.domain, "www.example.com");
    assert.equal(rec.hostOnly, true);
    assert.equal(rec.expiresAt, null, "no Max-Age/Expires => session cookie");
});

test("parseSetCookie: domain mismatch rejects, suffix trick rejects", () => {
    assert.equal(
        parseSetCookie("a=1; Domain=other.com", "https://example.com/", { now: T0 }),
        null
    );
    assert.equal(
        parseSetCookie("a=1; Domain=ample.com", "https://example.com/", { now: T0 }),
        null
    );
    assert.equal(
        parseSetCookie("a=1; Domain=sub.example.com", "https://example.com/", { now: T0 }),
        null,
        "parent may not set a cookie for a child domain"
    );
    const ok = parseSetCookie("a=1; Domain=example.com", "https://www.example.com/", { now: T0 });
    assert.ok(ok);
    assert.equal(ok.hostOnly, false);
});

test("parseSetCookie: rejects garbage headers and URLs", () => {
    assert.equal(parseSetCookie(42, "https://example.com/"), null);
    assert.equal(parseSetCookie(null, "https://example.com/"), null);
    assert.equal(parseSetCookie("noequals", "https://example.com/"), null);
    assert.equal(parseSetCookie("=v", "https://example.com/"), null);
    assert.equal(parseSetCookie("bad name=v", "https://example.com/"), null);
    assert.equal(parseSetCookie("a/b=v", "https://example.com/"), null);
    assert.equal(parseSetCookie("a=1", "not a url"), null);
    assert.equal(parseSetCookie("a=1", "data:text/html,hi"), null);
    assert.equal(parseSetCookie("a=1", 42), null);
    assert.equal(
        parseSetCookie(`a=${"x".repeat(8200)}`, "https://example.com/"),
        null,
        "header > 8192"
    );
});

test("parseSetCookie: attributes are case-insensitive; bad SameSite ignored", () => {
    const rec = parseSetCookie(
        "a=1; secure; httponly; samesite=STRICT; max-age=10",
        "https://example.com/",
        { now: T0 }
    );
    assert.equal(rec.secure, true);
    assert.equal(rec.httpOnly, true);
    assert.equal(rec.sameSite, "Strict");
    assert.equal(rec.expiresAt, T0 + 10_000);

    const bogus = parseSetCookie("a=1; SameSite=Bogus", "https://example.com/", { now: T0 });
    assert.equal(bogus.sameSite, null);
});

test("parseSetCookie: CHIPS requires Secure + SameSite=None", () => {
    const url = "https://example.com/";
    assert.equal(
        parseSetCookie("p=1; Partitioned; SameSite=None", url, { now: T0 }),
        null,
        "no Secure"
    );
    assert.equal(
        parseSetCookie("p=1; Partitioned; Secure; SameSite=Lax", url, { now: T0 }),
        null,
        "SameSite=Lax"
    );
    assert.equal(parseSetCookie("p=1; Partitioned; Secure", url, { now: T0 }), null, "no SameSite");
    const ok = parseSetCookie("p=1; Partitioned; Secure; SameSite=None", url, { now: T0 });
    assert.ok(ok);
    assert.equal(ok.partitioned, true);
    assert.equal(ok.partitionKey, null, "parse leaves partitionKey null by default (jar assigns)");
    const withKey = parseSetCookie("p=1; Partitioned; Secure; SameSite=None", url, {
        now: T0,
        partitionKey: "TopExample.com"
    });
    assert.equal(withKey.partitionKey, "topexample.com");
    // partitionKey opt is dropped for unpartitioned cookies.
    const plain = parseSetCookie("a=1", url, { now: T0, partitionKey: "top.com" });
    assert.equal(plain.partitionKey, null);
});

test("parseSetCookie: Max-Age precedence, deletion, Expires handling, cap", () => {
    const url = "https://example.com/";
    const past = "Wed, 01 Jan 2020 00:00:00 GMT";
    const future = "Sat, 01 Jun 2024 00:00:00 GMT"; // within the 400-day expiry cap from T0

    const maxWins = parseSetCookie(`a=1; Expires=${past}; Max-Age=60`, url, { now: T0 });
    assert.equal(maxWins.expiresAt, T0 + 60_000, "Max-Age overrides Expires regardless of order");

    const deleted = parseSetCookie(`a=1; Expires=${future}; Max-Age=0`, url, { now: T0 });
    assert.equal(deleted.expiresAt, T0, "Max-Age=0 => expiresAt = now (deletion)");
    const negative = parseSetCookie("a=1; Max-Age=-5", url, { now: T0 });
    assert.equal(negative.expiresAt, T0);

    const fromExpires = parseSetCookie(`a=1; Expires=${future}`, url, { now: T0 });
    assert.equal(fromExpires.expiresAt, Date.parse(future));

    const badExpires = parseSetCookie("a=1; Expires=not-a-date", url, { now: T0 });
    assert.equal(badExpires.expiresAt, null, "invalid Expires ignored => session");
    const badMaxAge = parseSetCookie("a=1; Max-Age=soon", url, { now: T0 });
    assert.equal(badMaxAge.expiresAt, null, "invalid Max-Age ignored => session");

    const huge = parseSetCookie("a=1; Max-Age=999999999999", url, { now: T0 });
    assert.equal(huge.expiresAt, T0 + 400 * DAY, "computed expiry capped at now + 400 days");
});

// ------------------------------------------------------- partition keys

test("partitionKeyForTopLevel: registrable host rules", () => {
    assert.equal(partitionKeyForTopLevel("https://www.example.co.uk/path?q=1"), "example.co.uk");
    assert.equal(partitionKeyForTopLevel("https://sub.example.com/"), "example.com");
    assert.equal(partitionKeyForTopLevel("http://localhost:3000/page"), "localhost");
    assert.equal(partitionKeyForTopLevel("https://foo.localhost/"), "foo.localhost");
    assert.equal(partitionKeyForTopLevel("https://127.0.0.1:8080/"), "127.0.0.1");
    assert.equal(partitionKeyForTopLevel("data:text/html,hi"), null);
    assert.equal(partitionKeyForTopLevel("about:blank"), null);
    assert.equal(partitionKeyForTopLevel("not a url"), null);
    assert.equal(partitionKeyForTopLevel(42), null);
    assert.equal(partitionKeyForTopLevel(undefined), null);
    assert.equal(partitionKeyForTopLevel(""), null);
});

// ------------------------------------------------------------------ jar

test("jar: partitioned visibility matrix (same top, cross-site top, no top)", () => {
    const clock = makeClock();
    const jar = new PartitionedCookieJar({ now: clock.now });

    const unp = jar.setFromHeader(
        "https://sub.example.com/",
        "u=1; Path=/",
        "https://app.top.com/"
    );
    assert.ok(unp);
    const p = jar.setFromHeader(
        "https://sub.example.com/",
        "p=1; Secure; SameSite=None; Partitioned; Path=/",
        "https://app.top.com/"
    );
    assert.ok(p);
    assert.equal(p.partitionKey, "top.com");

    const resource = "https://sub.example.com/";
    // Same registrable top, different subdomain of it.
    assert.deepEqual(names(jar.getCookiesFor(resource, "https://other.top.com/page")).sort(), [
        "p",
        "u"
    ]);
    // Exact top.
    assert.deepEqual(names(jar.getCookiesFor(resource, "https://app.top.com/")).sort(), ["p", "u"]);
    // Cross-site top: partitioned denied, unpartitioned always eligible.
    assert.deepEqual(names(jar.getCookiesFor(resource, "https://evil.com/")), ["u"]);
    // No top-level context: partitioned cookies are not returned.
    assert.deepEqual(names(jar.getCookiesFor(resource)), ["u"]);
    assert.deepEqual(names(jar.getCookiesFor(resource, undefined)), ["u"]);
    assert.deepEqual(names(jar.getCookiesFor(resource, "data:text/html,x")), ["u"]);
});

test("jar: partitioned set without a valid top-level is rejected", () => {
    const jar = new PartitionedCookieJar({ now: makeClock().now });
    const header = "p=1; Secure; SameSite=None; Partitioned; Path=/";
    assert.equal(jar.setFromHeader("https://example.com/", header), null);
    assert.equal(jar.setFromHeader("https://example.com/", header, "data:text/html,x"), null);
    assert.equal(jar.setFromHeader("https://example.com/", header, "not a url"), null);
    assert.equal(jar.count(), 0);
});

test("jar: secure cookies only on https, except trustworthy http://localhost", () => {
    const jar = new PartitionedCookieJar({ now: makeClock().now });
    jar.setFromHeader("https://example.com/", "s=1; Secure; Path=/");
    jar.setFromHeader("https://example.com/", "plain=1; Path=/");
    assert.deepEqual(names(jar.getCookiesFor("http://example.com/")), ["plain"]);
    assert.deepEqual(names(jar.getCookiesFor("https://example.com/")).sort(), ["plain", "s"]);

    jar.setFromHeader("http://localhost:8080/", "lh=1; Secure; Path=/");
    assert.deepEqual(names(jar.getCookiesFor("http://localhost:8080/")), ["lh"]);
    assert.deepEqual(
        names(jar.getCookiesFor("http://sub.localhost:8080/")),
        [],
        "different host, host-only"
    );
});

test("jar: path-match boundaries", () => {
    const jar = new PartitionedCookieJar({ now: makeClock().now });
    jar.setFromHeader("https://example.com/app/page", "a=1; Path=/app");
    jar.setFromHeader("https://example.com/app/", "b=1; Path=/app/");
    const visibleAt = (url) => names(jar.getCookiesFor(url)).sort();
    assert.deepEqual(visibleAt("https://example.com/app"), ["a"]);
    assert.deepEqual(visibleAt("https://example.com/app/"), ["a", "b"]);
    assert.deepEqual(visibleAt("https://example.com/app/x"), ["a", "b"]);
    assert.deepEqual(visibleAt("https://example.com/application"), [], "next char must be /");
    assert.deepEqual(visibleAt("https://example.com/ap"), []);
    assert.deepEqual(visibleAt("https://example.com/"), []);
});

test("jar: host-only cookies are not sent to subdomains; Domain cookies are", () => {
    const jar = new PartitionedCookieJar({ now: makeClock().now });
    jar.setFromHeader("https://sub.example.com/", "h=1; Path=/");
    jar.setFromHeader("https://sub.example.com/", "d=1; Domain=example.com; Path=/");
    assert.deepEqual(names(jar.getCookiesFor("https://sub.example.com/")).sort(), ["d", "h"]);
    assert.deepEqual(names(jar.getCookiesFor("https://other.example.com/")), ["d"]);
    assert.deepEqual(names(jar.getCookiesFor("https://example.com/")), ["d"]);
    assert.deepEqual(names(jar.getCookiesFor("https://example.com.evil.com/")), []);
    assert.deepEqual(names(jar.getCookiesFor("https://notexample.com/")), []);
});

test("jar: ordering is longer path first, then createdAt ascending", () => {
    const clock = makeClock();
    const jar = new PartitionedCookieJar({ now: clock.now });
    jar.setFromHeader("https://example.com/", "root=1; Path=/");
    clock.advance(10);
    jar.setFromHeader("https://example.com/x/y/", "deep=1; Path=/x/y");
    clock.advance(10);
    jar.setFromHeader("https://example.com/x/", "mid=1; Path=/x");
    clock.advance(10);
    jar.setFromHeader("https://example.com/x/", "mid2=1; Path=/x");
    assert.deepEqual(names(jar.getCookiesFor("https://example.com/x/y/z")), [
        "deep",
        "mid",
        "mid2",
        "root"
    ]);
});

test("jar: expiry purge with fake now; session cookies persist", () => {
    const clock = makeClock();
    const jar = new PartitionedCookieJar({ now: clock.now });
    jar.setFromHeader("https://example.com/", "temp=1; Max-Age=10; Path=/");
    jar.setFromHeader("https://example.com/", "sess=1; Path=/");
    clock.advance(9_999);
    assert.equal(jar.count(), 2);
    clock.advance(2);
    assert.deepEqual(names(jar.getCookiesFor("https://example.com/")), ["sess"]);
    assert.equal(jar.count(), 1, "count() purges expired first");
    clock.advance(365 * DAY);
    assert.deepEqual(names(jar.getCookiesFor("https://example.com/")), ["sess"]);
});

test("jar: setting an expired cookie deletes the existing record", () => {
    const clock = makeClock();
    const jar = new PartitionedCookieJar({ now: clock.now });
    jar.setFromHeader("https://example.com/", "a=1; Path=/");
    assert.equal(jar.count(), 1);
    const result = jar.setFromHeader("https://example.com/", "a=gone; Max-Age=0; Path=/");
    assert.equal(result, null);
    assert.equal(jar.count(), 0);
    assert.deepEqual(jar.getCookiesFor("https://example.com/"), []);

    // Same via set() with a past expiry.
    jar.setFromHeader("https://example.com/", "b=1; Path=/");
    const viaSet = jar.set({
        name: "b",
        value: "x",
        domain: "example.com",
        path: "/",
        secure: false,
        httpOnly: false,
        sameSite: null,
        partitioned: false,
        partitionKey: null,
        hostOnly: true,
        expiresAt: clock.get() - 1,
        createdAt: clock.get()
    });
    assert.equal(viaSet, null);
    assert.equal(jar.count(), 0);
});

test("jar: replacing a key keeps one record and preserves createdAt", () => {
    const clock = makeClock();
    const jar = new PartitionedCookieJar({ now: clock.now });
    jar.setFromHeader("https://example.com/", "a=first; Path=/");
    clock.advance(5000);
    const replaced = jar.setFromHeader("https://example.com/", "a=second; Path=/");
    assert.equal(replaced.value, "second");
    assert.equal(replaced.createdAt, T0, "original createdAt preserved on replace");
    assert.equal(jar.count(), 1);
});

test("jar: caps evict oldest first (per domain string, then total)", () => {
    const clock = makeClock();
    const jar = new PartitionedCookieJar({ now: clock.now, maxPerDomain: 2, maxCookies: 100 });
    for (const n of ["a", "b", "c"]) {
        jar.setFromHeader("https://www.example.com/", `${n}=1; Domain=example.com; Path=/`);
        clock.advance(1000);
    }
    assert.equal(jar.count(), 2);
    assert.deepEqual(names(jar.getCookiesFor("https://www.example.com/")).sort(), ["b", "c"]);

    const clock2 = makeClock();
    const jar2 = new PartitionedCookieJar({ now: clock2.now, maxPerDomain: 50, maxCookies: 2 });
    for (const host of ["a.com", "b.com", "c.com"]) {
        jar2.setFromHeader(`https://${host}/`, "x=1; Path=/");
        clock2.advance(1000);
    }
    assert.equal(jar2.count(), 2);
    assert.deepEqual(jar2.getCookiesFor("https://a.com/"), [], "oldest overall evicted");
    assert.equal(jar2.getCookiesFor("https://b.com/").length, 1);
    assert.equal(jar2.getCookiesFor("https://c.com/").length, 1);
});

test("jar: set() validates defensively; invalid partitioned fails closed", () => {
    const clock = makeClock();
    const jar = new PartitionedCookieJar({ now: clock.now });
    const base = {
        name: "p",
        value: "1",
        domain: "EXAMPLE.com",
        path: "app",
        secure: true,
        httpOnly: false,
        sameSite: "None",
        partitioned: true,
        partitionKey: "Top.com",
        hostOnly: false,
        expiresAt: null,
        createdAt: clock.get()
    };
    const ok = jar.set(base);
    assert.ok(ok);
    assert.equal(ok.domain, "example.com", "domain lowercased");
    assert.equal(ok.path, "/app", "path gains leading /");
    assert.equal(ok.partitionKey, "top.com");

    assert.equal(jar.set({ ...base, partitionKey: null }), null, "partitioned needs a key");
    assert.equal(jar.set({ ...base, secure: false }), null, "partitioned needs Secure");
    assert.equal(jar.set({ ...base, sameSite: "Lax" }), null, "partitioned needs SameSite=None");
    assert.equal(jar.set(null), null);
    assert.equal(jar.set({}), null);
    assert.equal(
        jar.set({ ...base, name: "bad name", partitioned: false, partitionKey: null }),
        null
    );
    assert.equal(jar.count(), 1, "only the valid record was stored");
});

test("jar: httpOnly inclusion, headerFor, find/delete/clear", () => {
    const jar = new PartitionedCookieJar({ now: makeClock().now });
    jar.setFromHeader("https://example.com/", "h=1; HttpOnly; Path=/");
    jar.setFromHeader("https://example.com/", "v=2; Path=/");
    assert.deepEqual(names(jar.getCookiesFor("https://example.com/")).sort(), ["h", "v"]);
    assert.deepEqual(
        names(jar.getCookiesFor("https://example.com/", undefined, { includeHttpOnly: false })),
        ["v"]
    );
    assert.equal(jar.headerFor("https://example.com/"), "h=1; v=2");
    assert.equal(
        jar.headerFor("https://example.com/", undefined, { includeHttpOnly: false }),
        "v=2"
    );

    const found = jar.find("h", "example.com", "/");
    assert.ok(found);
    assert.equal(found.value, "1");
    assert.equal(jar.find("h", "example.com", "/nope"), null);
    assert.equal(jar.find("missing", "example.com", "/"), null);

    assert.equal(jar.delete("h", "EXAMPLE.com", "/"), true);
    assert.equal(jar.delete("h", "example.com", "/"), false, "already gone");
    assert.equal(jar.count(), 1);

    jar.clear();
    assert.equal(jar.count(), 0);
    assert.equal(jar.headerFor("https://example.com/"), "");
});

test("jar: invalid request URLs yield no cookies", () => {
    const jar = new PartitionedCookieJar({ now: makeClock().now });
    jar.setFromHeader("https://example.com/", "a=1; Path=/");
    assert.deepEqual(jar.getCookiesFor("not a url"), []);
    assert.deepEqual(jar.getCookiesFor("data:text/html,x"), []);
    assert.deepEqual(jar.getCookiesFor(42), []);
    assert.deepEqual(jar.getCookiesFor(undefined), []);
});

test("jar: serialize roundtrip preserves records and visibility", () => {
    const clock = makeClock();
    const jar = new PartitionedCookieJar({ now: clock.now });
    jar.setFromHeader("https://sub.example.com/", "u=1; Path=/");
    jar.setFromHeader(
        "https://sub.example.com/",
        "p=1; Secure; SameSite=None; Partitioned; Path=/; Max-Age=86400",
        "https://app.top.com/"
    );
    const raw = jar.serialize();
    assert.equal(raw.length, 2);

    const restored = PartitionedCookieJar.deserialize(raw, { now: clock.now });
    assert.deepEqual(restored.serialize(), raw);
    assert.deepEqual(
        names(restored.getCookiesFor("https://sub.example.com/", "https://other.top.com/")).sort(),
        ["p", "u"]
    );
    assert.deepEqual(names(restored.getCookiesFor("https://sub.example.com/")), ["u"]);
});

test("jar: deserialize never throws on garbage; drops invalid/expired", () => {
    const clock = makeClock();
    for (const garbage of [null, undefined, 42, "junk", {}, [null, 42, "x", {}, { name: 1 }]]) {
        const jar = PartitionedCookieJar.deserialize(garbage, { now: clock.now });
        assert.equal(jar.count(), 0);
    }

    const mixed = PartitionedCookieJar.deserialize(
        [
            {
                name: "keep",
                value: "1",
                domain: "example.com",
                path: "/",
                secure: false,
                httpOnly: false,
                sameSite: null,
                partitioned: false,
                partitionKey: null,
                hostOnly: true,
                expiresAt: null,
                createdAt: T0
            },
            {
                name: "expired",
                value: "1",
                domain: "example.com",
                path: "/",
                secure: false,
                httpOnly: false,
                sameSite: null,
                partitioned: false,
                partitionKey: null,
                hostOnly: true,
                expiresAt: T0 - 1000,
                createdAt: T0
            },
            {
                name: "badchips",
                value: "1",
                domain: "example.com",
                path: "/",
                secure: false,
                httpOnly: false,
                sameSite: "Lax",
                partitioned: true,
                partitionKey: "top.com",
                hostOnly: true,
                expiresAt: null,
                createdAt: T0
            }
        ],
        { now: clock.now }
    );
    assert.deepEqual(names(mixed.serialize()), ["keep"]);
});

// --------------------------------------------------------------- grants

test("grants: grant/has with canonical origin and registrable top site", () => {
    const clock = makeClock();
    const grants = new StorageAccessGrants({ now: clock.now });
    const g = grants.grant("https://ads.example.com:443/some/path", "https://www.top.com/page");
    assert.ok(g);
    assert.equal(g.origin, "https://ads.example.com", "default port canonicalized away");
    assert.equal(g.topSite, "top.com");
    assert.equal(g.grantedAt, T0);
    assert.equal(g.expiresAt, T0 + 30 * DAY, "default TTL is 30 days");

    assert.equal(grants.has("https://ads.example.com/", "https://other.top.com/"), true);
    assert.equal(grants.has("https://ads.example.com/", "https://evil.com/"), false);
    assert.equal(grants.has("https://other.example.com/", "https://www.top.com/"), false);
    assert.equal(grants.has("data:text/html,x", "https://www.top.com/"), false);

    // Re-grant replaces the same (origin, top) pair.
    clock.advance(1000);
    const g2 = grants.grant("https://ads.example.com/", "https://www.top.com/");
    assert.equal(g2.grantedAt, T0 + 1000);
    assert.equal(grants.list().length, 1);
});

test("grants: invalid origin/top are rejected", () => {
    const grants = new StorageAccessGrants({ now: makeClock().now });
    assert.equal(grants.grant("data:text/html,x", "https://top.com/"), null);
    assert.equal(grants.grant("null", "https://top.com/"), null);
    assert.equal(grants.grant(42, "https://top.com/"), null);
    assert.equal(grants.grant("https://ads.example.com/", "data:text/html,x"), null);
    assert.equal(grants.grant("https://ads.example.com/", "not a url"), null);
    assert.equal(grants.grant("https://ads.example.com/"), null);
    assert.equal(grants.list().length, 0);
});

test("grants: expiry (default and custom TTL) purges lazily", () => {
    const clock = makeClock();
    const grants = new StorageAccessGrants({ now: clock.now });
    grants.grant("https://a.example.com/", "https://top.com/", { ttlMs: 5000 });
    assert.equal(grants.has("https://a.example.com/", "https://top.com/"), true);
    clock.advance(5001);
    assert.equal(grants.has("https://a.example.com/", "https://top.com/"), false);
    assert.equal(grants.list().length, 0);

    grants.grant("https://a.example.com/", "https://top.com/");
    clock.advance(30 * DAY + 1);
    assert.equal(grants.has("https://a.example.com/", "https://app.top.com/"), false);
    assert.deepEqual(grants.list(), []);
});

test("grants: revoke one top, or all tops for an origin", () => {
    const grants = new StorageAccessGrants({ now: makeClock().now });
    grants.grant("https://ads.example.com/", "https://one.com/");
    grants.grant("https://ads.example.com/", "https://two.com/");
    grants.grant("https://other.example.com/", "https://one.com/");

    assert.equal(grants.revoke("https://ads.example.com/", "https://one.com/"), true);
    assert.equal(grants.has("https://ads.example.com/", "https://one.com/"), false);
    assert.equal(grants.has("https://ads.example.com/", "https://two.com/"), true);
    assert.equal(grants.revoke("https://ads.example.com/", "https://one.com/"), false);

    assert.equal(grants.revoke("https://ads.example.com/"), true, "no top => all for origin");
    assert.equal(grants.has("https://ads.example.com/", "https://two.com/"), false);
    assert.equal(grants.has("https://other.example.com/", "https://one.com/"), true);
    assert.equal(grants.revoke("https://ads.example.com/"), false);
    assert.equal(grants.revoke("nonsense"), false);

    grants.clear();
    assert.deepEqual(grants.list(), []);
});

test("grants: serialize roundtrip; garbage and expired entries dropped", () => {
    const clock = makeClock();
    const grants = new StorageAccessGrants({ now: clock.now });
    grants.grant("https://ads.example.com/", "https://www.top.com/");
    const raw = grants.serialize();

    const restored = StorageAccessGrants.deserialize(raw, { now: clock.now });
    assert.deepEqual(restored.serialize(), raw);
    assert.equal(restored.has("https://ads.example.com/", "https://x.top.com/"), true);

    // Deserializing after expiry drops the grant.
    const later = makeClock(T0 + 31 * DAY);
    const expired = StorageAccessGrants.deserialize(raw, { now: later.now });
    assert.deepEqual(expired.list(), []);

    for (const garbage of [null, 42, "junk", {}, [null, "x", {}, { origin: 1 }]]) {
        assert.deepEqual(StorageAccessGrants.deserialize(garbage, { now: clock.now }).list(), []);
    }
    const mixed = StorageAccessGrants.deserialize(
        [
            ...raw,
            { origin: "data:text/html,x", topSite: "top.com", grantedAt: T0, expiresAt: T0 + 1000 },
            { origin: "https://ok.example.com/", grantedAt: T0, expiresAt: T0 + 1000 },
            {
                origin: "https://ok.example.com/",
                topSite: "top.com",
                grantedAt: "soon",
                expiresAt: "later"
            }
        ],
        { now: clock.now }
    );
    assert.equal(mixed.list().length, 1);
});

// ----------------------------------------------------------------- shim

test("shim: installs on a bare document; has -> request -> has flow", async () => {
    const clock = makeClock();
    const grants = new StorageAccessGrants({ now: clock.now });
    const doc = {};
    const installed = installStorageAccessShim({}, doc, grants, {
        realOrigin: "https://ads.example.com",
        topLevelUrl: "https://www.top.com/page"
    });
    assert.equal(installed, true);
    assert.equal(typeof doc.hasStorageAccess, "function");
    assert.equal(typeof doc.requestStorageAccess, "function");
    assert.equal(await doc.hasStorageAccess(), false);
    await doc.requestStorageAccess();
    assert.equal(await doc.hasStorageAccess(), true);
    assert.equal(grants.has("https://ads.example.com/", "https://top.com/"), true);
});

test("shim: native implementation is left alone unless force", async () => {
    const grants = new StorageAccessGrants({ now: makeClock().now });
    const nativeHas = async () => false;
    const doc = { hasStorageAccess: nativeHas };
    const opts = {
        realOrigin: "https://ads.example.com",
        topLevelUrl: "https://www.top.com/"
    };
    assert.equal(installStorageAccessShim({}, doc, grants, opts), false);
    assert.equal(doc.hasStorageAccess, nativeHas, "native untouched without force");

    assert.equal(installStorageAccessShim({}, doc, grants, { ...opts, force: true }), true);
    assert.notEqual(doc.hasStorageAccess, nativeHas);
    assert.equal(typeof doc.requestStorageAccess, "function");
    assert.equal(await doc.hasStorageAccess(), false);
    await doc.requestStorageAccess();
    assert.equal(await doc.hasStorageAccess(), true);
});

test("shim: refuses non-object documents and frozen documents", () => {
    const grants = new StorageAccessGrants({ now: makeClock().now });
    const opts = { realOrigin: "https://ads.example.com", topLevelUrl: "https://top.com/" };
    assert.equal(installStorageAccessShim({}, null, grants, opts), false);
    assert.equal(installStorageAccessShim({}, 42, grants, opts), false);
    assert.equal(installStorageAccessShim({}, "doc", grants, opts), false);
    assert.equal(installStorageAccessShim({}, Object.freeze({}), grants, opts), false);
});
