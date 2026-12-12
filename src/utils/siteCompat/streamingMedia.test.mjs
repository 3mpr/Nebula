import assert from "node:assert/strict";
import test from "node:test";
import {
    STREAMING_IFRAME_ALLOW,
    STREAMING_IFRAME_FEATURES,
    buildHostPermissionsPolicy,
    mergeIframeAllow,
    streamingIframeAllow
} from "./streamingMedia.ts";

test("streamingIframeAllow defaults pin media features to 'self'", () => {
    assert.equal(
        STREAMING_IFRAME_ALLOW,
        "encrypted-media 'self'; autoplay 'self'; fullscreen 'self'; picture-in-picture 'self'"
    );
    assert.equal(streamingIframeAllow(null), STREAMING_IFRAME_ALLOW);
    assert.equal(streamingIframeAllow(undefined), STREAMING_IFRAME_ALLOW);
    // Camera/microphone/geolocation are omitted without recorded state.
    assert.doesNotMatch(STREAMING_IFRAME_ALLOW, /camera|microphone|geolocation/);
});

test("streamingIframeAllow honors allow/ask/block states", () => {
    assert.match(streamingIframeAllow({ camera: "allow" }), /camera 'self'/);
    assert.match(streamingIframeAllow({ microphone: "ask" }), /microphone 'self'/);
    assert.match(streamingIframeAllow({ geolocation: "allow" }), /geolocation 'self'/);
    assert.match(streamingIframeAllow({ "encrypted-media": "block" }), /encrypted-media 'none'/);
    assert.match(streamingIframeAllow({ autoplay: "block" }), /autoplay 'none'/);
    // Unknown features and invalid states are ignored.
    assert.doesNotMatch(streamingIframeAllow({ downloads: "allow" }), /downloads/);
    assert.match(streamingIframeAllow({ camera: "prompt" }), /^encrypted-media 'self'/);
    assert.doesNotMatch(streamingIframeAllow({ camera: "prompt" }), /camera/);
});

test("mergeIframeAllow replaces streaming directives, preserves the rest", () => {
    const merged = mergeIframeAllow(
        "camera 'none'; usb; encrypted-media *; clipboard-write 'self'",
        { camera: "allow" }
    );
    assert.match(merged, /^encrypted-media 'self'; autoplay 'self'/);
    assert.match(merged, /camera 'self'/);
    assert.doesNotMatch(merged, /encrypted-media \*/);
    assert.match(merged, /usb/);
    assert.match(merged, /clipboard-write 'self'/);
    assert.equal(mergeIframeAllow(""), STREAMING_IFRAME_ALLOW);
    assert.equal(mergeIframeAllow(null), STREAMING_IFRAME_ALLOW);
    assert.equal(mergeIframeAllow(42), STREAMING_IFRAME_ALLOW);
    assert.equal(mergeIframeAllow(" ; ; "), STREAMING_IFRAME_ALLOW);
});

test("buildHostPermissionsPolicy emits (self) grants and () denials", () => {
    assert.equal(
        buildHostPermissionsPolicy(),
        "encrypted-media=(self), autoplay=(self), fullscreen=(self), picture-in-picture=(self)"
    );
    assert.match(
        buildHostPermissionsPolicy({ camera: "allow", microphone: "ask" }),
        /camera=\(self\), microphone=\(self\)/
    );
    assert.match(buildHostPermissionsPolicy({ autoplay: "block" }), /autoplay=\(\)/);
    assert.doesNotMatch(buildHostPermissionsPolicy(), /geolocation/);
    assert.ok(STREAMING_IFRAME_FEATURES.includes("encrypted-media"));
});
