import assert from "node:assert/strict";
import test from "node:test";
import {
    base32DecodeStrict,
    base32Encode,
    commerceRedirectDecision,
    commerceSiteOf,
    decodeProxiedCommerceUrl,
    encodeProxiedCommerceUrl,
    framePrefixOf
} from "./commerce.ts";

// Production codec mirror (Loader.astro): Base32, RFC 4648, no padding.
const prodEncode = (url) => {
    if (!url) return url;
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    const bytes = new TextEncoder().encode(url);
    let bits = 0,
        value = 0,
        out = "";
    for (let i = 0; i < bytes.length; i++) {
        value = (value << 8) | bytes[i];
        bits += 8;
        while (bits >= 5) {
            out += A[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += A[(value << (5 - bits)) & 31];
    return out;
};

const FRAME = "https://nebula.example/study/science/ctrl1/frame1/";
const prodProxied = (real, search = "") => FRAME + prodEncode(real) + search;

test("base32 codec matches the production Loader codec", () => {
    for (const u of [
        "https://www.amazon.com/",
        "https://www.ebay.com/sch/i.html?_nkw=a+b",
        "https://www.amazon.com/ap/signin?openid.mode=checkid_setup&x=ünïcode"
    ]) {
        assert.equal(base32Encode(u), prodEncode(u));
        assert.equal(base32DecodeStrict(prodEncode(u)), u);
    }
    assert.equal(base32DecodeStrict("not base32!!"), null);
    assert.equal(base32DecodeStrict(""), null);
});

test("decodeProxiedCommerceUrl decodes production Base32 URLs (incl. query)", () => {
    const real = "https://www.amazon.com/s?k=laptop&ref=nb_sb_noss";
    assert.equal(decodeProxiedCommerceUrl(prodProxied(real)), real);
    assert.equal(
        decodeProxiedCommerceUrl(prodProxied("https://www.ebay.com/itm/123?hash=item1")),
        "https://www.ebay.com/itm/123?hash=item1"
    );
});

test("decodeProxiedCommerceUrl strips Scramjet meta params, keeps GET-form extras", () => {
    const real = "https://www.amazon.com/s";
    // Scramjet appends $meta params; a native GET form appends its fields.
    const proxied = prodProxied(
        real,
        "?$rfs=https%3A%2F%2Fwww.amazon.com%2F&$csr=1&$dest=document&k=headphones&field-keywords=shoes"
    );
    assert.equal(
        decodeProxiedCommerceUrl(proxied),
        "https://www.amazon.com/s?k=headphones&field-keywords=shoes"
    );
});

test("decodeProxiedCommerceUrl legacy encodeURIComponent fallback", () => {
    const real = "https://www.amazon.com/gp/product/B08N5WRWNW?th=1";
    assert.equal(decodeProxiedCommerceUrl(FRAME + encodeURIComponent(real)), real);
});

test("decodeProxiedCommerceUrl returns null for non-target segments", () => {
    assert.equal(decodeProxiedCommerceUrl(FRAME + "scramjet.wasm.js"), null);
    assert.equal(decodeProxiedCommerceUrl("https://nebula.example/plain/path"), null);
    assert.equal(decodeProxiedCommerceUrl("not a url"), null);
    assert.equal(decodeProxiedCommerceUrl(""), null);
    assert.doesNotThrow(() => decodeProxiedCommerceUrl(FRAME + "%E0%A4%A"));
});

test("encodeProxiedCommerceUrl round-trips through decode + framePrefixOf", () => {
    const target = "https://www.amazon.com/gp/buy/spc/handlers/display.html?x=1&y=two%20words";
    const proxied = encodeProxiedCommerceUrl(FRAME, target);
    assert.equal(framePrefixOf(proxied), FRAME);
    assert.equal(decodeProxiedCommerceUrl(proxied), target);
    // And Scramjet's own decoder (production codec) reads it back:
    assert.equal(base32DecodeStrict(proxied.slice(FRAME.length)), target);
});

test("commerceRedirectDecision: only GET/HEAD may be SW-307 redirected", () => {
    assert.equal(commerceRedirectDecision("GET"), "allow-307");
    assert.equal(commerceRedirectDecision("head"), "allow-307");
    for (const m of ["POST", "PUT", "PATCH", "DELETE", "", null, undefined, 42]) {
        assert.equal(commerceRedirectDecision(m), "fall-through", String(m));
    }
});

test("commerceSiteOf classifies amazon/ebay registrable domains only", () => {
    for (const u of [
        "https://www.amazon.com/",
        "https://smile.amazon.co.uk/gp",
        "https://www.amazon.de/",
        "https://sso.ebay.com/",
        "https://payments.ebay.com/checkout"
    ]) {
        assert.ok(commerceSiteOf(u), u);
    }
    assert.equal(commerceSiteOf("https://www.amazon.com/"), "amazon");
    assert.equal(commerceSiteOf("https://www.ebay.com/"), "ebay");
    assert.equal(commerceSiteOf("https://evilamazon.com/"), null);
    assert.equal(commerceSiteOf("https://amazon.evil.com/"), null);
    assert.equal(commerceSiteOf("https://example.com/"), null);
    assert.equal(commerceSiteOf("not a url"), null);
});
