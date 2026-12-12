import assert from "node:assert/strict";
import test from "node:test";
import {
    buildBridgePostMessage,
    classifyGoogleFlow,
    extractBridgeTargetOrigin,
    googleFlowRequirements,
    openerBridgeClosedState,
    openerLocationParts,
    redirectRewrite,
    resolveOpenerLocationAssignment,
    shouldInstallOpenerBridge,
    storageAccessPolicy,
} from "./googleWorkspace.ts";

const PROXY = "https://superfission.example";

test("classifyGoogleFlow: accounts/drive/docs/gsi/other/non-google", () => {
    assert.equal(classifyGoogleFlow("https://accounts.google.com/v3/signin/identifier?x=1"), "sign-in");
    assert.equal(classifyGoogleFlow("https://accounts.google.com/gsi/client"), "gsi");
    assert.equal(classifyGoogleFlow("https://drive.google.com/drive/my-drive"), "drive");
    assert.equal(classifyGoogleFlow("https://docs.google.com/document/d/abc"), "docs");
    assert.equal(classifyGoogleFlow("https://www.google.com/search?q=x"), "google-other");
    assert.equal(classifyGoogleFlow("https://example.com/"), "non-google");
    assert.equal(classifyGoogleFlow("not a url"), "non-google");
    assert.equal(classifyGoogleFlow(null), "non-google");
});

test("googleFlowRequirements: sign-in sets __Host cookies; drive redirects to sign-in", () => {
    const signIn = googleFlowRequirements("https://accounts.google.com/ServiceLogin");
    assert.equal(signIn.flow, "sign-in");
    assert.equal(signIn.setsPrefixedCookies, true);
    assert.equal(signIn.upstreamFrameDenied, true);
    assert.match(signIn.coopUpstream, /unsafe-none/);

    const drive = googleFlowRequirements("https://drive.google.com/");
    assert.equal(drive.redirectsToSignIn, true);
    assert.equal(drive.setsSameSiteNoneCookies, true);
    assert.equal(drive.coopUpstream, "same-origin");

    assert.equal(googleFlowRequirements("https://example.com/"), null);
});

test("shouldInstallOpenerBridge: requires distinct live opener and http(s) urls", () => {
    const base = {
        openerTabId: "opener-1",
        selfTabId: "popup-1",
        openerExists: true,
        popupRealUrl: "https://accounts.google.com/signin/oauth/error",
        openerRealUrl: "https://app.example/login",
    };
    assert.equal(shouldInstallOpenerBridge(base), true);
    assert.equal(shouldInstallOpenerBridge({ ...base, openerTabId: undefined }), false);
    assert.equal(shouldInstallOpenerBridge({ ...base, openerTabId: "popup-1" }), false);
    assert.equal(shouldInstallOpenerBridge({ ...base, openerExists: false }), false);
    assert.equal(shouldInstallOpenerBridge({ ...base, openerRealUrl: "sf://home" }), false);
    assert.equal(shouldInstallOpenerBridge({ ...base, popupRealUrl: null }), true);
});

test("extractBridgeTargetOrigin: string and options-object forms", () => {
    assert.equal(extractBridgeTargetOrigin([{ a: 1 }, "https://app.example"]), "https://app.example");
    assert.equal(extractBridgeTargetOrigin([{ a: 1 }, { targetOrigin: "https://app.example" }]), "https://app.example");
    assert.equal(extractBridgeTargetOrigin([{ a: 1 }]), undefined);
});

test("buildBridgePostMessage: semantic match delivers Scramjet envelope to proxy origin", () => {
    const decision = buildBridgePostMessage({
        data: { code: "abc" },
        requestedTargetOrigin: "https://app.example",
        senderRealOrigin: "https://accounts.google.com/signin/oauth/callback",
        openerRealOrigin: "https://app.example/login",
        proxyOrigin: PROXY,
    });
    assert.equal(decision.deliver, true);
    assert.equal(decision.nativeTargetOrigin, PROXY);
    assert.equal(decision.envelope.$scramjet$messagetype, "window");
    assert.equal(decision.envelope.$scramjet$origin, "https://accounts.google.com");
    assert.deepEqual(decision.envelope.$scramjet$data, { code: "abc" });
});

test("buildBridgePostMessage: '*' and omitted deliver; mismatched origin is refused", () => {
    const base = {
        data: "x",
        senderRealOrigin: "https://accounts.google.com",
        openerRealOrigin: "https://app.example",
        proxyOrigin: PROXY,
    };
    assert.equal(buildBridgePostMessage({ ...base, requestedTargetOrigin: "*" }).deliver, true);
    assert.equal(buildBridgePostMessage({ ...base }).deliver, true);
    const refused = buildBridgePostMessage({ ...base, requestedTargetOrigin: "https://evil.example" });
    assert.equal(refused.deliver, false);
    assert.equal(refused.refuseReason, "target-origin-mismatch");
    assert.equal(refused.envelope, null);
    assert.equal(buildBridgePostMessage({ ...base, senderRealOrigin: "blob:x" }).refuseReason, "invalid-sender-origin");
});

test("openerBridgeClosedState: tracks the popup, not the opener", () => {
    assert.equal(openerBridgeClosedState({ popupClosed: false }), false);
    assert.equal(openerBridgeClosedState({ popupClosed: true }), true);
});

test("openerLocationParts: full origin/host fields, null on bad url", () => {
    const parts = openerLocationParts("https://app.example:8443/login?next=/dash#top");
    assert.equal(parts.origin, "https://app.example:8443");
    assert.equal(parts.hostname, "app.example");
    assert.equal(parts.port, "8443");
    assert.equal(parts.pathname, "/login");
    assert.equal(parts.search, "?next=/dash");
    assert.equal(openerLocationParts("sf://home"), null);
});

test("resolveOpenerLocationAssignment: http(s) only, resolved relatively", () => {
    assert.deepEqual(resolveOpenerLocationAssignment("https://app.example/login", "/done"), {
        action: "navigate-opener",
        url: "https://app.example/done",
    });
    assert.equal(resolveOpenerLocationAssignment("https://app.example/", "javascript:alert(1)").action, "none");
    assert.equal(resolveOpenerLocationAssignment("junk", "/done").reason, "invalid-current-url");
});

test("storageAccessPolicy: subframe grant keys frame origin under top site", () => {
    const gsi = storageAccessPolicy({
        frameRealUrl: "https://accounts.google.com/gsi/status?p=1",
        topLevelRealUrl: "https://app.example/some/page",
        isTopFrame: false,
    });
    assert.equal(gsi.installShim, true);
    assert.equal(gsi.grantOrigin, "https://accounts.google.com");
    assert.equal(gsi.topSite, "app.example");
    assert.equal(gsi.reason, "cross-site-frame");

    const top = storageAccessPolicy({
        frameRealUrl: "https://drive.google.com/drive",
        topLevelRealUrl: "https://drive.google.com/drive",
        isTopFrame: true,
    });
    assert.equal(top.installShim, true);
    assert.equal(top.grantOrigin, "https://drive.google.com");
    assert.equal(top.topSite, "google.com");
    assert.equal(top.reason, "top-frame");

    const sameOrigin = storageAccessPolicy({
        frameRealUrl: "https://app.example/frame",
        topLevelRealUrl: "https://app.example/page",
        isTopFrame: false,
    });
    assert.equal(sameOrigin.installShim, false);
    assert.equal(sameOrigin.reason, "same-origin-frame");

    const noTop = storageAccessPolicy({
        frameRealUrl: "https://accounts.google.com/gsi/client",
        topLevelRealUrl: null,
        isTopFrame: false,
    });
    assert.equal(noTop.installShim, false);
    assert.equal(noTop.reason, "invalid-top-url");
});

test("redirectRewrite: fetch-spec method/body handling that the bare loop omits", () => {
    assert.deepEqual(redirectRewrite(303, "POST"), { method: "GET", dropBody: true });
    assert.deepEqual(redirectRewrite(303, "HEAD"), { method: "HEAD", dropBody: false });
    assert.deepEqual(redirectRewrite(302, "POST"), { method: "GET", dropBody: true });
    assert.deepEqual(redirectRewrite(302, "GET"), { method: "GET", dropBody: false });
    assert.deepEqual(redirectRewrite(307, "POST"), { method: "POST", dropBody: false });
    assert.deepEqual(redirectRewrite(308, "PUT"), { method: "PUT", dropBody: false });
    assert.deepEqual(redirectRewrite(200, "POST"), { method: "POST", dropBody: false });
});
