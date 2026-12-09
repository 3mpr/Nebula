import assert from "node:assert/strict";
import test from "node:test";
import {
    catalogPage,
    hasValidMarketplaceKey,
    isSafeAssetFilename,
    isSafePackageName,
    isValidPackageBody,
} from "../server/marketplaceValidation.ts";

test("package and asset names reject traversal, absolute paths, and encoded separators", () => {
    for (const name of ["", ".", "..", "../escape", "/root", "a/b", "a\\b", "%2e%2e", "a?b", "a\0b", "x".repeat(256)]) {
        assert.equal(isSafePackageName(name), false, name);
        assert.equal(isSafeAssetFilename(name), false, name);
    }
    assert.equal(isSafePackageName("com.nebula.lightTheme"), true);
    assert.equal(isSafeAssetFilename("theme-v2.min.css"), true);
});

test("marketplace keys require explicit non-default credentials", () => {
    assert.equal(hasValidMarketplaceKey("correct-key", "correct-key"), true);
    for (const value of [undefined, null, [], ["correct-key"], "wrong-key", "correct-key "]) {
        assert.equal(hasValidMarketplaceKey(value, "correct-key"), false);
    }
    assert.equal(hasValidMarketplaceKey("", ""), false);
    assert.equal(hasValidMarketplaceKey("CHANGEME", "CHANGEME"), false);
});

test("package metadata validates types, resource bounds, and asset references", () => {
    const valid = {
        uuid: "com.nebula.test", title: "Test", image: "preview.png", author: "Superfission",
        version: "1.0.0", description: "Example theme", tags: ["Theme"], payload: "theme.css", type: "theme",
    };
    assert.equal(isValidPackageBody(valid), true);
    assert.equal(isValidPackageBody({ ...valid, background_image: "", background_video: "" }), true);
    for (const value of [null, [], {}, { ...valid, uuid: "../escape" }, { ...valid, tags: "theme" },
        { ...valid, tags: [null] }, { ...valid, type: "unknown" }, { ...valid, title: " " },
        { ...valid, payload: "../theme.css" }, { ...valid, image: "https://example.com/image.png" },
        { ...valid, background_video: "../video.mp4" }, { ...valid, tags: Array(51).fill("x") }]) {
        assert.equal(isValidPackageBody(value), false);
    }
});

test("catalog pagination accepts bounded positive decimal integers only", () => {
    assert.equal(catalogPage(undefined), 1);
    assert.equal(catalogPage("12"), 12);
    assert.equal(catalogPage("1000000"), 1000000);
    for (const value of ["", "0", "-1", "1.5", "2oops", "1e3", "0x10", "01", "1000001", ["2"], null]) {
        assert.equal(catalogPage(value), null);
    }
});
