import assert from "node:assert/strict";
import test from "node:test";
import {
    applyProxyResponseStripping,
    classifyFramePolicy,
    headerOpsApplyToMethod,
    isBodyCarryingMethod,
    parseFrameAncestors,
    parseXFrameOptions
} from "./baseline.ts";

// Header fixtures trimmed from live `curl -sI` responses (Dec 2026).
const CHASE = [
    ["x-frame-options", "SAMEORIGIN"],
    ["content-security-policy", "frame-ancestors 'none'"],
    ["strict-transport-security", "max-age=31536000"],
    ["content-type", "text/html; charset=utf-8"]
];
const WELLSFARGO = [
    [
        "content-security-policy",
        "default-src 'none'; frame-ancestors 'self' *.wellsfargo.com ; base-uri 'none'"
    ],
    ["x-frame-options", "SAMEORIGIN"],
    ["set-cookie", "_abck=...; Domain=.wellsfargo.com; Path=/; SameSite=None; Secure"],
    ["content-type", "text/html;charset=UTF-8"]
];
const USA_GOV = [
    ["x-frame-options", "DENY"],
    ["strict-transport-security", "max-age=63072000; includeSubdomains"],
    ["content-type", "text/html"]
];
const IRS_GOV = [
    ["x-frame-options", "SAMEORIGIN"],
    ["set-cookie", "_abck=...; Domain=.irs.gov; Path=/; Secure"],
    ["content-type", "text/html; charset=UTF-8"]
];
const BBC = [
    ["x-frame-options", "SAMEORIGIN"],
    ["strict-transport-security", "max-age=31536000; preload"],
    ["content-type", "text/html; charset=utf-8"]
];
const CNN = [
    [
        "content-security-policy",
        "default-src 'self'; frame-ancestors 'self' https://*.cnn.com:* http://*.cnn.com;"
    ],
    ["content-type", "text/html; charset=utf-8"]
];
const WIKIPEDIA = [
    [
        "content-security-policy",
        "script-src 'self'; default-src 'self' data: blob:; object-src 'none'"
    ],
    [
        "content-security-policy-report-only",
        "script-src 'self'; frame-ancestors 'self' *.wikipedia.org; base-uri 'none'"
    ],
    ["set-cookie", "WMF-Uniq=...;Domain=.wikipedia.org;Path=/;HttpOnly;secure;SameSite=None"],
    ["content-type", "text/html; charset=UTF-8"]
];
const STACKOVERFLOW = [
    ["x-frame-options", "SAMEORIGIN"],
    [
        "content-security-policy",
        "upgrade-insecure-requests; frame-ancestors 'self' https://stackexchange.com"
    ],
    ["content-type", "text/html"]
];

test("parseXFrameOptions classifies DENY/SAMEORIGIN/ALLOW-FROM/unknown", () => {
    assert.deepEqual(parseXFrameOptions("DENY"), { kind: "deny" });
    assert.deepEqual(parseXFrameOptions(" deny "), { kind: "deny" });
    assert.deepEqual(parseXFrameOptions("SAMEORIGIN"), { kind: "sameorigin" });
    assert.deepEqual(parseXFrameOptions("ALLOW-FROM https://example.com"), {
        kind: "allow-from",
        uri: "https://example.com"
    });
    assert.deepEqual(parseXFrameOptions("SOMETIMES"), {
        kind: "unknown",
        raw: "SOMETIMES"
    });
    assert.equal(parseXFrameOptions(null), null);
    assert.equal(parseXFrameOptions(""), null);
});

test("parseFrameAncestors extracts the directive value only", () => {
    assert.equal(parseFrameAncestors("frame-ancestors 'none'"), "'none'");
    assert.equal(
        parseFrameAncestors(
            "default-src 'self'; frame-ancestors 'self' *.example.com ; script-src 'self'"
        ),
        "'self' *.example.com"
    );
    assert.equal(parseFrameAncestors("default-src 'self'"), null);
    assert.equal(parseFrameAncestors(null), null);
});

test("live fixtures: native blockers match observed headers", () => {
    const cases = [
        ["chase.com", CHASE, ["x-frame-options", "csp-frame-ancestors"]],
        ["wellsfargo.com", WELLSFARGO, ["x-frame-options", "csp-frame-ancestors"]],
        ["usa.gov", USA_GOV, ["x-frame-options"]],
        ["irs.gov", IRS_GOV, ["x-frame-options"]],
        ["bbc.com", BBC, ["x-frame-options"]],
        ["cnn.com", CNN, ["csp-frame-ancestors"]],
        // Wikipedia's enforcing CSP has no frame-ancestors; only the
        // report-only policy does, and report-only never blocks.
        ["en.wikipedia.org", WIKIPEDIA, []],
        ["stackoverflow.com", STACKOVERFLOW, ["x-frame-options", "csp-frame-ancestors"]]
    ];
    for (const [host, headers, expected] of cases) {
        const verdict = classifyFramePolicy(headers);
        assert.deepEqual(verdict.nativeBlockers, expected, host);
        assert.equal(verdict.strippedByProxy, true, host);
    }
});

test("report-only frame-ancestors is recorded but never blocks", () => {
    const verdict = classifyFramePolicy(WIKIPEDIA);
    assert.deepEqual(verdict.frameAncestors, []);
    assert.equal(verdict.reportOnlyFrameAncestors.length, 1);
    assert.match(verdict.reportOnlyFrameAncestors[0], /wikipedia\.org/);
});

test("wildcard frame-ancestors and same-origin embedders do not block", () => {
    const wildcard = classifyFramePolicy([["content-security-policy", "frame-ancestors *"]]);
    assert.deepEqual(wildcard.nativeBlockers, []);

    const sameOrigin = classifyFramePolicy(BBC, { embedderSameOrigin: true });
    assert.deepEqual(sameOrigin.nativeBlockers, []);
    assert.equal(sameOrigin.xfo.kind, "sameorigin");
});

test("proxy stripping removes XFO/CSP/HSTS/Set-Cookie, keeps payload headers", () => {
    const kept = applyProxyResponseStripping(WELLSFARGO);
    const names = kept.map(([name]) => name.toLowerCase());
    assert.deepEqual(names, ["content-type"]);

    const keptChase = applyProxyResponseStripping(CHASE);
    assert.deepEqual(
        keptChase.map(([name]) => name.toLowerCase()),
        ["content-type"]
    );
});

test("header-op method gate mirrors the SW GET/HEAD-only rule", () => {
    assert.equal(headerOpsApplyToMethod("GET"), true);
    assert.equal(headerOpsApplyToMethod("head"), true);
    assert.equal(headerOpsApplyToMethod("POST"), false);
    assert.equal(headerOpsApplyToMethod("PUT"), false);
    assert.equal(isBodyCarryingMethod("POST"), true);
    assert.equal(isBodyCarryingMethod("GET"), false);
});
