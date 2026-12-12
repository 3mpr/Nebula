import assert from "node:assert/strict";
import { test } from "node:test";
import {
    DEFAULT_PERMISSIONS,
    MAX_SITE_PERMISSION_ORIGINS,
    PERMISSIONS,
    clearSitePermissions,
    getPermission,
    originOf,
    parseSitePermissionSets,
    parseSitePermissions,
    serializeSitePermissionSets,
    serializeSitePermissions,
    setPermission,
    sitesWithAnySetting
} from "./sitePermissions.ts";

test("PERMISSIONS and DEFAULT_PERMISSIONS match the spec", () => {
    assert.deepEqual([...PERMISSIONS], [
        "camera",
        "microphone",
        "notifications",
        "geolocation",
        "clipboard-read",
        "midi"
    ]);
    assert.deepEqual({ ...DEFAULT_PERMISSIONS }, {
        camera: "ask",
        microphone: "ask",
        notifications: "ask",
        geolocation: "ask",
        "clipboard-read": "ask",
        midi: "ask"
    });
    assert.equal(MAX_SITE_PERMISSION_ORIGINS, 200);
});

test("originOf canonicalizes scheme, host and default ports, drops path/query/fragment", () => {
    assert.equal(
        originOf("HTTPS://Example.COM:443/some/path?q=1#frag"),
        "https://example.com"
    );
    assert.equal(originOf("http://example.com:80/a"), "http://example.com");
    assert.equal(originOf("https://example.com:0443/a"), "https://example.com");
    // Non-default ports are significant and are kept.
    assert.equal(
        originOf("https://example.com:8443/a"),
        "https://example.com:8443"
    );
    assert.equal(
        originOf("http://example.com:443/a"),
        "http://example.com:443"
    );
    assert.equal(originOf("https://example.com:80/a"), "https://example.com:80");
    // Bare origins pass through; URL instances are accepted.
    assert.equal(originOf("https://example.com"), "https://example.com");
    assert.equal(
        originOf(new URL("https://example.com:8443/deep/path")),
        "https://example.com:8443"
    );
    // An "@" in the path is not userinfo.
    assert.equal(
        originOf("https://example.com/@user"),
        "https://example.com"
    );
});

test("originOf rejects credentials, non-web schemes and junk", () => {
    assert.equal(originOf("https://user:pass@example.com/"), null);
    assert.equal(originOf("https://user@example.com/"), null);
    assert.equal(originOf("https://:pass@example.com/"), null);
    assert.equal(originOf("https://@example.com/"), null);
    assert.equal(
        originOf(new URL("https://user:pass@example.com/")),
        null
    );
    assert.equal(originOf("ftp://example.com/file"), null);
    assert.equal(originOf("file:///etc/passwd"), null);
    assert.equal(originOf("ws://example.com/socket"), null);
    assert.equal(originOf("wss://example.com/socket"), null);
    assert.equal(originOf("data:text/plain,hello"), null);
    assert.equal(originOf("about:blank"), null);
    assert.equal(originOf("chrome://settings"), null);
    assert.equal(originOf("example.com"), null);
    assert.equal(originOf("//example.com/path"), null);
    assert.equal(originOf("https://"), null);
    assert.equal(originOf(""), null);
    assert.equal(originOf("   "), null);
    assert.equal(originOf(null), null);
    assert.equal(originOf(undefined), null);
    assert.equal(originOf(42), null);
    assert.equal(originOf({}), null);
    assert.equal(originOf([]), null);
});

test("getPermission resolves exact origin, then defaults, then ask", () => {
    const sets = [
        {
            origin: "https://example.com",
            permissions: {
                camera: "allow",
                microphone: "block",
                notifications: "ask"
            },
            updatedAt: 10
        }
    ];
    // Full URLs and bare origins both resolve to the site's entry.
    assert.equal(
        getPermission(sets, "https://example.com/deep/page?q=1", "camera"),
        "allow"
    );
    assert.equal(getPermission(sets, "https://example.com", "microphone"), "block");
    // Explicit "ask" is a stored state and overrides a caller default.
    assert.equal(
        getPermission(sets, "https://example.com", "notifications", {
            notifications: "block"
        }),
        "ask"
    );
    // Missing permission on a known site falls back to defaults, then ask.
    assert.equal(
        getPermission(sets, "https://example.com", "geolocation", {
            geolocation: "allow"
        }),
        "allow"
    );
    assert.equal(getPermission(sets, "https://example.com", "geolocation"), "ask");
    // Unknown site falls back the same way.
    assert.equal(
        getPermission(sets, "https://other.example", "camera", {
            camera: "block"
        }),
        "block"
    );
    assert.equal(getPermission(sets, "https://other.example", "camera"), "ask");
    // Invalid URL and bogus runtime inputs fall back without throwing.
    assert.equal(
        getPermission(sets, "https://user:pass@example.com/", "camera", {
            camera: "block"
        }),
        "block"
    );
    assert.equal(
        getPermission(sets, "https://example.com", "camera", {
            camera: "bogus"
        }),
        "allow"
    );
    assert.equal(
        getPermission(sets, "https://unknown.example", "camera", {
            camera: "bogus"
        }),
        "ask"
    );
    assert.equal(getPermission(sets, "https://example.com", "bogus"), "ask");
    assert.equal(getPermission(null, "https://example.com", "camera"), "ask");
});

test("getPermission never suffix-matches subdomains, schemes or ports", () => {
    const parentOnly = [
        {
            origin: "https://example.com",
            permissions: { camera: "allow" },
            updatedAt: 1
        }
    ];
    assert.equal(
        getPermission(parentOnly, "https://sub.example.com", "camera"),
        "ask"
    );
    assert.equal(
        getPermission(parentOnly, "https://deep.sub.example.com", "camera"),
        "ask"
    );
    const subOnly = [
        {
            origin: "https://sub.example.com",
            permissions: { camera: "allow" },
            updatedAt: 1
        }
    ];
    assert.equal(getPermission(subOnly, "https://example.com", "camera"), "ask");
    // Scheme and (non-default) port are part of the origin.
    assert.equal(getPermission(parentOnly, "http://example.com", "camera"), "ask");
    assert.equal(
        getPermission(parentOnly, "https://example.com:8443", "camera"),
        "ask"
    );
});

test("setPermission adds and updates entries immutably with injected timestamps", () => {
    const empty = [];
    const withCamera = setPermission(
        empty,
        "https://Example.com:443/some/path",
        "camera",
        "allow",
        1000
    );
    assert.deepEqual(withCamera, [
        {
            origin: "https://example.com",
            permissions: { camera: "allow" },
            updatedAt: 1000
        }
    ]);
    assert.deepEqual(empty, []);

    const withMic = setPermission(
        withCamera,
        "https://example.com/other",
        "microphone",
        "block",
        2000
    );
    assert.deepEqual(withMic, [
        {
            origin: "https://example.com",
            permissions: { camera: "allow", microphone: "block" },
            updatedAt: 2000
        }
    ]);
    // The earlier array is untouched and the new one is a fresh array.
    assert.deepEqual(withCamera, [
        {
            origin: "https://example.com",
            permissions: { camera: "allow" },
            updatedAt: 1000
        }
    ]);
    assert.notEqual(withMic, withCamera);

    // A new origin is appended; an existing origin keeps its position.
    const withSub = setPermission(
        withMic,
        "https://sub.example.com",
        "camera",
        "allow",
        3000
    );
    assert.deepEqual(
        withSub.map(entry => entry.origin),
        ["https://example.com", "https://sub.example.com"]
    );
    const updatedSub = setPermission(
        withSub,
        "https://sub.example.com/page",
        "camera",
        "ask",
        4000
    );
    assert.deepEqual(
        updatedSub.map(entry => entry.origin),
        ["https://example.com", "https://sub.example.com"]
    );
    assert.deepEqual(updatedSub[1], {
        origin: "https://sub.example.com",
        permissions: { camera: "ask" },
        updatedAt: 4000
    });
});

test("setPermission with null deletes one permission, then the emptied set", () => {
    const sets = [
        {
            origin: "https://example.com",
            permissions: { camera: "allow", microphone: "block" },
            updatedAt: 100
        },
        {
            origin: "https://other.example",
            permissions: { midi: "allow" },
            updatedAt: 100
        }
    ];
    const afterDelete = setPermission(
        sets,
        "https://example.com/page",
        "camera",
        null,
        500
    );
    assert.deepEqual(afterDelete, [
        {
            origin: "https://example.com",
            permissions: { microphone: "block" },
            updatedAt: 500
        },
        {
            origin: "https://other.example",
            permissions: { midi: "allow" },
            updatedAt: 100
        }
    ]);
    const afterLastDelete = setPermission(
        afterDelete,
        "https://example.com",
        "microphone",
        null,
        600
    );
    assert.deepEqual(afterLastDelete, [
        {
            origin: "https://other.example",
            permissions: { midi: "allow" },
            updatedAt: 100
        }
    ]);
    // Deleting a permission the site does not have is a no-op:
    // same content, same updatedAt (sanitized copy, not a bump).
    const noop = setPermission(sets, "https://example.com", "midi", null, 999);
    assert.deepEqual(noop, sets);
    // Original input was never mutated.
    assert.deepEqual(sets[0].permissions, {
        camera: "allow",
        microphone: "block"
    });
});

test("setPermission ignores invalid name/state/url without throwing", () => {
    const sets = [
        {
            origin: "https://example.com",
            permissions: { camera: "allow" },
            updatedAt: 7
        }
    ];
    assert.deepEqual(
        setPermission(sets, "ftp://example.com", "camera", "block", 1),
        sets
    );
    assert.deepEqual(
        setPermission(sets, "https://user:pass@example.com", "camera", "block", 1),
        sets
    );
    assert.deepEqual(
        setPermission(sets, "https://example.com", "bogus", "block", 1),
        sets
    );
    assert.deepEqual(
        setPermission(sets, "https://example.com", "camera", "granted", 1),
        sets
    );
    assert.deepEqual(
        setPermission(sets, null, "camera", "block", 1),
        sets
    );
});

test("clearSitePermissions removes only the exact origin", () => {
    const sets = [
        {
            origin: "https://example.com",
            permissions: { camera: "allow" },
            updatedAt: 1
        },
        {
            origin: "https://sub.example.com",
            permissions: { camera: "block" },
            updatedAt: 2
        }
    ];
    assert.deepEqual(
        clearSitePermissions(sets, "https://example.com/some/page"),
        [sets[1]]
    );
    assert.deepEqual(clearSitePermissions(sets, "https://sub.example.com"), [
        sets[0]
    ]);
    assert.deepEqual(clearSitePermissions(sets, "https://missing.example"), sets);
    assert.deepEqual(clearSitePermissions(sets, "not a url"), sets);
    assert.equal(sets.length, 2);
});

test("sitesWithAnySetting lists non-ask sites sorted by origin", () => {
    const sets = [
        {
            origin: "https://b.example",
            permissions: { camera: "allow" },
            updatedAt: 1
        },
        {
            origin: "https://a.example",
            permissions: { microphone: "block" },
            updatedAt: 1
        },
        {
            origin: "https://c.example",
            permissions: { camera: "ask" },
            updatedAt: 1
        },
        {
            origin: "https://d.example",
            permissions: { notifications: "allow", microphone: "ask" },
            updatedAt: 1
        }
    ];
    assert.deepEqual(
        sitesWithAnySetting(sets).map(entry => entry.origin),
        ["https://a.example", "https://b.example", "https://d.example"]
    );
    assert.deepEqual(
        sitesWithAnySetting(sets, "camera").map(entry => entry.origin),
        ["https://b.example"]
    );
    assert.deepEqual(
        sitesWithAnySetting(sets, "microphone").map(entry => entry.origin),
        ["https://a.example"]
    );
    assert.deepEqual(sitesWithAnySetting(sets, "geolocation"), []);
    assert.deepEqual(sitesWithAnySetting(sets, "bogus"), []);
    // Input order is not disturbed by the sorted output.
    assert.deepEqual(
        sets.map(entry => entry.origin),
        [
            "https://b.example",
            "https://a.example",
            "https://c.example",
            "https://d.example"
        ]
    );
});

test("parseSitePermissionSets sanitizes bogus entries, states and timestamps", () => {
    assert.deepEqual(parseSitePermissionSets(null), []);
    assert.deepEqual(parseSitePermissionSets(42), []);
    assert.deepEqual(parseSitePermissionSets({}), []);
    assert.deepEqual(parseSitePermissionSets("not json"), []);
    assert.deepEqual(parseSitePermissionSets("{}"), []);
    assert.deepEqual(parseSitePermissionSets(""), []);

    const parsed = parseSitePermissionSets([
        null,
        "junk",
        [],
        { origin: "ftp://example.com", permissions: { camera: "allow" } },
        {
            origin: "https://user:pass@example.com",
            permissions: { camera: "allow" }
        },
        { origin: "https://no-perms.example" },
        { origin: "https://bad-perms.example", permissions: "allow" },
        {
            origin: "HTTPS://Example.COM:443/deep",
            permissions: {
                camera: "allow",
                microphone: "prompt",
                notifications: 1,
                geolocation: true,
                midi: "block",
                cookies: "allow"
            },
            updatedAt: 12.9
        },
        {
            origin: "https://only-bogus.example",
            permissions: { camera: "granted" },
            updatedAt: 5
        },
        {
            origin: "https://string-ts.example",
            permissions: { camera: "ask" },
            updatedAt: "123"
        },
        {
            origin: "https://negative-ts.example",
            permissions: { camera: "ask" },
            updatedAt: -5
        }
    ]);
    assert.deepEqual(parsed, [
        {
            origin: "https://example.com",
            permissions: { camera: "allow", midi: "block" },
            updatedAt: 12
        },
        {
            origin: "https://string-ts.example",
            permissions: { camera: "ask" },
            updatedAt: 0
        },
        {
            origin: "https://negative-ts.example",
            permissions: { camera: "ask" },
            updatedAt: 0
        }
    ]);

    // A JSON string encoding an array is accepted (the serialize path).
    assert.deepEqual(
        parseSitePermissionSets(
            '[{"origin":"https://json.example","permissions":{"midi":"allow"},"updatedAt":3}]'
        ),
        [
            {
                origin: "https://json.example",
                permissions: { midi: "allow" },
                updatedAt: 3
            }
        ]
    );
});

test("parseSitePermissionSets dedupes by origin: last valid entry wins entirely", () => {
    const parsed = parseSitePermissionSets([
        {
            origin: "https://example.com",
            permissions: { camera: "allow", microphone: "allow" },
            updatedAt: 1
        },
        {
            origin: "https://other.example",
            permissions: { midi: "allow" },
            updatedAt: 2
        },
        {
            // Same canonical origin via case/default port/path.
            origin: "HTTPS://EXAMPLE.COM:443/page",
            permissions: { camera: "block" },
            updatedAt: 3
        }
    ]);
    // The later entry replaces (does not merge) and takes the last position.
    assert.deepEqual(parsed, [
        {
            origin: "https://other.example",
            permissions: { midi: "allow" },
            updatedAt: 2
        },
        {
            origin: "https://example.com",
            permissions: { camera: "block" },
            updatedAt: 3
        }
    ]);
});

test("parseSitePermissionSets caps at 200 origins, keeping the most recently updated", () => {
    const many = Array.from({ length: 205 }, (_unused, index) => ({
        origin: `https://site${String(index).padStart(3, "0")}.example`,
        permissions: { camera: "allow" },
        updatedAt: index
    }));
    const parsed = parseSitePermissionSets(many);
    assert.equal(parsed.length, 200);
    const origins = parsed.map(entry => entry.origin);
    assert.ok(!origins.includes("https://site000.example"));
    assert.ok(!origins.includes("https://site004.example"));
    assert.ok(origins.includes("https://site005.example"));
    assert.ok(origins.includes("https://site204.example"));

    // Ties on updatedAt break deterministically by ascending origin.
    const tied = Array.from({ length: 205 }, (_unused, index) => ({
        origin: `https://site${String(index).padStart(3, "0")}.example`,
        permissions: { camera: "allow" },
        updatedAt: 0
    }));
    const tiedOrigins = parseSitePermissionSets(tied).map(
        entry => entry.origin
    );
    assert.equal(tiedOrigins.length, 200);
    assert.ok(tiedOrigins.includes("https://site000.example"));
    assert.ok(!tiedOrigins.includes("https://site204.example"));
});

test("setPermission enforces the 200-origin cap when adding a new site", () => {
    const full = parseSitePermissionSets(
        Array.from({ length: 200 }, (_unused, index) => ({
            origin: `https://site${String(index).padStart(3, "0")}.example`,
            permissions: { camera: "allow" },
            updatedAt: index
        }))
    );
    assert.equal(full.length, 200);
    const extended = setPermission(
        full,
        "https://new.example",
        "camera",
        "allow",
        9999
    );
    assert.equal(extended.length, 200);
    const origins = extended.map(entry => entry.origin);
    assert.ok(origins.includes("https://new.example"));
    assert.ok(!origins.includes("https://site000.example"));
    // Updating an existing site at the cap evicts nobody.
    const updated = setPermission(
        extended,
        "https://new.example",
        "microphone",
        "block",
        10000
    );
    assert.equal(updated.length, 200);
    assert.equal(getPermission(updated, "https://new.example", "camera"), "allow");
    assert.equal(
        getPermission(updated, "https://new.example", "microphone"),
        "block"
    );
});

test("serialize/parse round-trips, sanitizing on the way", () => {
    let sets = [];
    sets = setPermission(sets, "https://example.com/page", "camera", "allow", 1000);
    sets = setPermission(sets, "https://example.com", "microphone", "ask", 2000);
    sets = setPermission(sets, "https://sub.example.com", "geolocation", "block", 3000);

    const serialized = serializeSitePermissionSets(sets);
    assert.equal(typeof serialized, "string");
    assert.deepEqual(parseSitePermissionSets(serialized), sets);
    // The alias names point at the same functions.
    assert.equal(serializeSitePermissions, serializeSitePermissionSets);
    assert.equal(parseSitePermissions, parseSitePermissionSets);
    assert.equal(serializeSitePermissions(sets), serialized);
    assert.deepEqual(
        parseSitePermissions(serializeSitePermissions(sets)),
        sets
    );

    // Serializing unsanitized input stores only the clean form.
    const dirty = serializeSitePermissionSets([
        {
            origin: "HTTPS://Example.COM:443/x",
            permissions: { camera: "allow", bogus: "allow", midi: "nope" },
            updatedAt: 42
        },
        { origin: "ftp://example.com", permissions: { camera: "allow" } }
    ]);
    assert.deepEqual(parseSitePermissionSets(dirty), [
        {
            origin: "https://example.com",
            permissions: { camera: "allow" },
            updatedAt: 42
        }
    ]);
    assert.equal(serializeSitePermissionSets([]), "[]");
    assert.deepEqual(parseSitePermissionSets("[]"), []);
});
