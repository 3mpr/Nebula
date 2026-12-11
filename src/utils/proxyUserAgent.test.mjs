import assert from "node:assert/strict";
import test from "node:test";
import { sanitizeUserAgent, userAgentHints, installProxyUserAgent, getProxyUserAgent, saveProxyUserAgent } from "./proxyUserAgent.ts";

const CHROME_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const FIREFOX_UA = "Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0";
const SAFARI_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const IPHONE_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

test("sanitizeUserAgent collapses whitespace, strips controls, caps length", () => {
    assert.equal(sanitizeUserAgent("  Mozilla/5.0   (X11;\nLinux)  "), "Mozilla/5.0 (X11; Linux)");
    assert.equal(sanitizeUserAgent("a\u0000b\u007fc"), "a b c");
    assert.equal(sanitizeUserAgent(42), "");
    assert.equal(sanitizeUserAgent(null), "");
    assert.equal(sanitizeUserAgent("x".repeat(600)).length, 512);
});

test("userAgentHints derives platform/vendor/appVersion per browser family", () => {
    const chrome = userAgentHints(CHROME_UA);
    assert.equal(chrome.platform, "Win32");
    assert.equal(chrome.vendor, "Google Inc.");
    assert.match(chrome.appVersion, /^5\.0 \(Windows NT/);
    assert.equal(chrome.userAgentData?.platform, "Windows");
    assert.equal(chrome.userAgentData?.mobile, false);
    assert.deepEqual(chrome.userAgentData?.brands[1], { brand: "Google Chrome", version: "126" });

    const firefox = userAgentHints(FIREFOX_UA);
    assert.equal(firefox.platform, "Linux x86_64");
    assert.equal(firefox.vendor, "");
    assert.equal(firefox.userAgentData, undefined, "Firefox has no userAgentData");

    const safari = userAgentHints(SAFARI_UA);
    assert.equal(safari.platform, "MacIntel");
    assert.equal(safari.vendor, "Apple Computer, Inc.");

    const iphone = userAgentHints(IPHONE_UA);
    assert.equal(iphone.platform, "iPhone");
});

test("installProxyUserAgent patches createFrame and taps fetch/init hooks", async () => {
    // Minimal fake of the pinned Scramjet TapInternal shape:
    // hook entries are { tap: { callbacks: {} }, key } and registration
    // pushes { callback, plugin, order } into callbacks[key].
    const makeHook = (key) => ({ tap: { callbacks: {} }, key });
    const frames = [];
    const controller = {
        frames,
        createFrame(element) {
            const frame = {
                element: element ?? { contentWindow: null },
                hooks: {
                    fetch: { request: makeHook("request") },
                    init: { pre: makeHook("pre"), post: makeHook("post") },
                },
            };
            frames.push(frame);
            return frame;
        },
    };
    await installProxyUserAgent(controller);
    const frame = controller.createFrame();
    const callbacksFor = (hook) => hook.tap.callbacks[hook.key] ?? [];
    assert.equal(callbacksFor(frame.hooks.fetch.request).length, 1, "fetch tap registered");
    assert.equal(callbacksFor(frame.hooks.init.pre).length, 1, "init.pre tap registered");
    assert.equal(callbacksFor(frame.hooks.init.post).length, 1, "init.post tap registered");

    // With no override stored (no UA), the fetch tap leaves headers alone.
    const init = { headers: [["User-Agent", "real-browser"], ["Accept", "*/*"]] };
    callbacksFor(frame.hooks.fetch.request)[0].callback({}, { init });
    assert.deepEqual(init.headers, [["User-Agent", "real-browser"], ["Accept", "*/*"]]);
    assert.equal(getProxyUserAgent(), "");
});

test("active override rewrites the User-Agent header and navigator properties", async () => {
    await saveProxyUserAgent(CHROME_UA).catch(() => {}); // Node has no localforage driver; live apply still happens
    assert.equal(getProxyUserAgent(), CHROME_UA);

    const makeHook = (key) => ({ tap: { callbacks: {} }, key });
    const frames = [];
    const controller = {
        frames,
        createFrame(element) {
            const frame = {
                element: element ?? { contentWindow: null },
                hooks: {
                    fetch: { request: makeHook("request") },
                    init: { pre: makeHook("pre"), post: makeHook("post") },
                },
            };
            frames.push(frame);
            return frame;
        },
    };
    await installProxyUserAgent(controller);
    const frame = controller.createFrame();
    const callbacksFor = (hook) => hook.tap.callbacks[hook.key] ?? [];

    const init = { headers: [["user-agent", "real-browser"], ["Accept", "*/*"]] };
    callbacksFor(frame.hooks.fetch.request)[0].callback({}, { init });
    assert.deepEqual(init.headers, [["Accept", "*/*"], ["User-Agent", CHROME_UA]]);

    const fakeWindow = { navigator: {} };
    callbacksFor(frame.hooks.init.pre)[0].callback({ window: fakeWindow });
    assert.equal(fakeWindow.navigator.userAgent, CHROME_UA);
    assert.equal(fakeWindow.navigator.platform, "Win32");
    assert.equal(fakeWindow.navigator.vendor, "Google Inc.");
    assert.equal(fakeWindow.navigator.userAgentData.platform, "Windows");
    const highEntropy = await fakeWindow.navigator.userAgentData.getHighEntropyValues(["platform", "mobile"]);
    assert.deepEqual(highEntropy, { platform: "Windows", mobile: false });

    await saveProxyUserAgent("").catch(() => {});
    assert.equal(getProxyUserAgent(), "", "clearing restores browser default");
});
