import assert from "node:assert/strict";
import test from "node:test";
import {
    MAX_PROFILES,
    PROFILE_COLORS,
    createProfile,
    deleteProfile,
    deriveInitial,
    parseProfiles,
    renameProfile,
    sanitizeProfileName,
    serializeProfiles,
    setDefaultProfile,
    storageKeyForProfile
} from "./profiles.ts";

const NOW = 1_700_000_000_000;

// A canonical profile literal as stored data might contain it.
function rawProfile(overrides = {}) {
    return {
        id: "p1",
        name: "Personal",
        color: "blue",
        initial: "Z",
        createdAt: 100,
        isDefault: false,
        ...overrides
    };
}

function assertExactlyOneDefault(profiles) {
    if (profiles.length === 0) return;
    assert.equal(profiles.filter((p) => p.isDefault).length, 1);
    assert.equal(profiles.findIndex((p) => p.isDefault) >= 0, true);
}

test("constants match the whitelist and caps", () => {
    assert.deepEqual(
        [...PROFILE_COLORS],
        ["blue", "cyan", "purple", "green", "yellow", "red", "grey", "orange"]
    );
    assert.equal(MAX_PROFILES, 8);
});

test("parseProfiles repairs exactly one default on every path", () => {
    // Empty / invalid raw input -> [].
    for (const raw of [null, undefined, "", "not json", 42, {}, { profiles: "nope" }, []]) {
        assert.deepEqual(parseProfiles(raw), []);
    }
    // None marked -> first profile becomes default.
    let profiles = parseProfiles([rawProfile(), rawProfile({ id: "p2", name: "Work" })]);
    assert.deepEqual(
        profiles.map((p) => p.isDefault),
        [true, false]
    );
    // Exactly one marked -> that one wins, stale initial is recomputed.
    profiles = parseProfiles([
        rawProfile(),
        rawProfile({ id: "p2", name: "Work", isDefault: true })
    ]);
    assert.deepEqual(
        profiles.map((p) => p.isDefault),
        [false, true]
    );
    assert.equal(profiles[1].initial, "W");
    assert.equal(profiles[0].initial, "P");
    // Multiple marked -> first marked wins.
    profiles = parseProfiles([
        rawProfile({ isDefault: true }),
        rawProfile({ id: "p2", name: "Work", isDefault: true }),
        rawProfile({ id: "p3", name: "School", isDefault: true })
    ]);
    assert.deepEqual(
        profiles.map((p) => p.isDefault),
        [true, false, false]
    );
    // Truthy non-boolean flags do not count as marked.
    profiles = parseProfiles([
        rawProfile({ isDefault: 1 }),
        rawProfile({ id: "p2", name: "Work", isDefault: "true" })
    ]);
    assert.deepEqual(
        profiles.map((p) => p.isDefault),
        [true, false]
    );
    // A default mark beyond the cap cannot leak in; capped first profile wins.
    const nine = Array.from({ length: 9 }, (_, i) =>
        rawProfile({ id: `p${i + 1}`, name: `P${i + 1}`, isDefault: i === 8 })
    );
    profiles = parseProfiles(nine);
    assert.equal(profiles.length, MAX_PROFILES);
    assert.deepEqual(
        profiles.map((p) => p.isDefault),
        [true, false, false, false, false, false, false, false]
    );
    assertExactlyOneDefault(profiles);
});

test("parseProfiles sanitizes, dedupes by id and name, and caps", () => {
    const profiles = parseProfiles([
        rawProfile({ id: "P1", name: "  A\u0000lpha\t ", color: "Purple", createdAt: 123.9 }),
        rawProfile({ id: "p1", name: "DuplicateId" }), // dup id (case-insensitive), first wins
        rawProfile({ id: "p2", name: "alpha" }), // dup name (case-insensitive)
        rawProfile({ id: "bad id!", name: "BadId" }),
        rawProfile({ id: "p3", name: "   " }),
        rawProfile({ id: "", name: "EmptyId" }),
        null,
        "nope",
        [rawProfile({ id: "p4", name: "ArrayEntry" })],
        rawProfile({ id: "p5", name: "Beta", color: "plaid", createdAt: -5 }),
        rawProfile({ id: "p6", name: "Gamma", color: "grey", createdAt: "soon" }),
        rawProfile({ id: "p7", name: "x".repeat(40), createdAt: Infinity })
    ]);
    assert.deepEqual(
        profiles.map((p) => p.id),
        ["p1", "p5", "p6", "p7"]
    );
    assert.equal(profiles[0].name, "Alpha", "control chars stripped, trimmed");
    assert.equal(profiles[0].color, "purple", "color casing normalized");
    assert.equal(profiles[0].createdAt, 123, "createdAt floored");
    assert.equal(profiles[1].color, "blue", "unknown color falls back to blue");
    assert.equal(profiles[1].createdAt, 0, "negative createdAt becomes 0");
    assert.equal(profiles[2].color, "grey");
    assert.equal(profiles[2].createdAt, 0, "non-numeric createdAt becomes 0");
    assert.equal(profiles[3].name.length, 32, "name capped at 32");
    assertExactlyOneDefault(profiles);

    // Cap keeps the first MAX_PROFILES deduped entries.
    const many = Array.from({ length: 12 }, (_, i) =>
        rawProfile({ id: `p${i + 1}`, name: `P${i + 1}` })
    );
    const capped = parseProfiles(many);
    assert.equal(capped.length, MAX_PROFILES);
    assert.deepEqual(
        capped.map((p) => p.id),
        ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"]
    );
});

test("serialize/parse roundtrip preserves canonical profiles", () => {
    const messy = [
        rawProfile({ id: "P1", name: " 🚀Ship ", color: "ORANGE", isDefault: true, evil: "<x>" }),
        rawProfile({ id: "p2", name: "Work", color: "plaid" })
    ];
    const canonical = parseProfiles(messy);
    assert.deepEqual(canonical[0], {
        id: "p1",
        name: "🚀Ship",
        color: "orange",
        initial: "🚀",
        createdAt: 100,
        isDefault: true
    });
    assert.equal("evil" in canonical[0], false, "unknown fields are stripped");

    const serialized = serializeProfiles(canonical);
    assert.deepEqual(JSON.parse(serialized), { version: 1, profiles: canonical });
    assert.deepEqual(parseProfiles(serialized), canonical);
    // Serializing messy input repairs it identically to parsing it directly.
    assert.deepEqual(parseProfiles(serializeProfiles(messy)), canonical);
    // Legacy bare-array JSON strings parse too.
    assert.deepEqual(parseProfiles(JSON.stringify(canonical)), canonical);
    // Unknown wrapper versions are ignored rather than half-read.
    assert.deepEqual(parseProfiles(JSON.stringify({ version: 2, profiles: canonical })), []);
    assert.deepEqual(parseProfiles({ version: 1, profiles: canonical }), canonical);
});

test("deriveInitial takes the first grapheme, uppercases, and falls back to ?", () => {
    assert.equal(deriveInitial("alice"), "A");
    assert.equal(deriveInitial("  émile"), "É");
    assert.equal(deriveInitial("e\u0301lise"), "E\u0301", "combining mark stays attached");
    assert.equal(deriveInitial("🚀ship"), "🚀", "emoji surrogate pair stays intact");
    assert.equal(deriveInitial("👩‍💻code"), "👩‍💻", "ZWJ sequence is one grapheme");
    assert.equal(deriveInitial("7eleven"), "7");
    assert.equal(deriveInitial("ßeta"), "SS");
    assert.equal(deriveInitial(""), "?");
    assert.equal(deriveInitial("   "), "?");
    assert.equal(deriveInitial("\u0000\u0001"), "?");
    assert.equal(deriveInitial(null), "?");
    assert.equal(deriveInitial(undefined), "?");
    assert.equal(deriveInitial(42), "?");
});

test("sanitizeProfileName strips controls, trims, and caps at 32 code points", () => {
    assert.equal(sanitizeProfileName("  Work\t2026\u007f "), "Work2026");
    assert.equal(
        Array.from(sanitizeProfileName("🚀".repeat(40))).length,
        32,
        "32 emoji code points"
    );
    assert.equal(sanitizeProfileName("\u0000\u001f"), "");
    assert.equal(sanitizeProfileName(42), "");
    assert.equal(sanitizeProfileName(null), "");
});

test("createProfile is deterministic with injected now/id and rejects invalid input", () => {
    const first = createProfile([], "  Personal\u0000 ", "purple", NOW, "My-Profile");
    assert.deepEqual(first, {
        id: "my-profile",
        name: "Personal",
        color: "purple",
        initial: "P",
        createdAt: NOW,
        isDefault: true
    });

    const existing = [first];
    const second = createProfile(existing, "Work", "orange", NOW + 1, "work-1");
    assert.equal(second.isDefault, false);
    assert.equal(existing.length, 1, "existing is not mutated");

    // Duplicate names reject case-insensitively; invalid names reject too.
    assert.equal(createProfile(existing, "personal"), null);
    assert.equal(createProfile(existing, "PERSONAL"), null);
    assert.equal(createProfile(existing, "   "), null);
    assert.equal(createProfile(existing, "\u0000"), null);
    assert.equal(createProfile(existing, null), null);
    // Injected ids must be valid and unique (case-insensitive).
    assert.equal(createProfile(existing, "Other", undefined, NOW, "bad id!"), null);
    assert.equal(createProfile(existing, "Other", undefined, NOW, "MY-PROFILE"), null);
    assert.equal(createProfile(existing, "Other", undefined, NOW, ""), null);
    // Unknown colors fall back instead of rejecting the profile.
    assert.equal(createProfile(existing, "Other", "plaid", NOW, "other-1").color, "blue");

    // Over the cap rejects even with a fresh name/id.
    const full = Array.from({ length: MAX_PROFILES }, (_, i) =>
        createProfile([], `P${i + 1}`, undefined, NOW + i, `p${i + 1}`)
    );
    const fullList = full.map((p, i) => ({ ...p, isDefault: i === 0 }));
    assert.equal(createProfile(fullList, "Overflow", undefined, NOW, "overflow"), null);

    // Omitted id is derived deterministically from now and bumps on collision.
    const auto1 = createProfile([], "Solo", undefined, NOW);
    assert.equal(auto1.id, `p-${NOW}-1`);
    const auto2 = createProfile([auto1], "Second", undefined, NOW);
    assert.equal(auto2.id, `p-${NOW}-2`);
    const colliding = { ...auto1, id: `p-${NOW}-2`, name: "Taken" };
    const auto3 = createProfile([colliding], "Third", undefined, NOW);
    assert.equal(auto3.id, `p-${NOW}-2-2`);
});

function sampleProfiles() {
    return parseProfiles([
        rawProfile({ id: "p1", name: "Personal", isDefault: true }),
        rawProfile({ id: "p2", name: "Work", color: "cyan" }),
        rawProfile({ id: "p3", name: "School", color: "green" })
    ]);
}

test("renameProfile updates name/initial in a new array and rejects dups/invalid", () => {
    const profiles = sampleProfiles();
    const renamed = renameProfile(profiles, "P2", "  Job\u0000 ");
    assert.notEqual(renamed, profiles);
    assert.equal(renamed[1].name, "Job");
    assert.equal(renamed[1].initial, "J");
    assert.equal(profiles[1].name, "Work", "original profile untouched");
    assertExactlyOneDefault(renamed);
    assert.equal(renamed[0].isDefault, true, "default flag preserved");

    // Same name in different casing is a self-rename, not a duplicate.
    const recased = renameProfile(profiles, "p2", "WORK");
    assert.equal(recased[1].name, "WORK");

    assert.equal(renameProfile(profiles, "p2", "personal"), null, "dup of another (case-insens)");
    assert.equal(renameProfile(profiles, "p2", "   "), null);
    assert.equal(renameProfile(profiles, "p2", null), null);
    assert.equal(renameProfile(profiles, "missing", "New"), null);
    assert.equal(renameProfile(profiles, "bad id!", "New"), null);
    assert.equal(renameProfile([], "p1", "New"), null);
});

test("setDefaultProfile marks exactly one default and rejects unknown ids", () => {
    const profiles = sampleProfiles();
    const updated = setDefaultProfile(profiles, "p3");
    assert.deepEqual(
        updated.map((p) => p.isDefault),
        [false, false, true]
    );
    assertExactlyOneDefault(updated);
    assert.equal(profiles[0].isDefault, true, "original untouched");

    const again = setDefaultProfile(updated, "P3");
    assert.deepEqual(
        again.map((p) => p.isDefault),
        [false, false, true]
    );

    assert.equal(setDefaultProfile(profiles, "missing"), null);
    assert.equal(setDefaultProfile(profiles, "bad id!"), null);
    assert.equal(setDefaultProfile([], "p1"), null);
});

test("deleteProfile protects the last profile and promotes on default deletion", () => {
    const profiles = sampleProfiles();

    // Non-default deletion preserves the default.
    const withoutWork = deleteProfile(profiles, "p2");
    assert.deepEqual(
        withoutWork.map((p) => p.id),
        ["p1", "p3"]
    );
    assert.deepEqual(
        withoutWork.map((p) => p.isDefault),
        [true, false]
    );
    assert.equal(profiles.length, 3, "original untouched");

    // Deleting the default promotes the first remaining profile.
    const withoutDefault = deleteProfile(profiles, "p1");
    assert.deepEqual(
        withoutDefault.map((p) => p.id),
        ["p2", "p3"]
    );
    assert.deepEqual(
        withoutDefault.map((p) => p.isDefault),
        [true, false]
    );
    assertExactlyOneDefault(withoutDefault);

    // Promotion follows stored order, not the deleted profile's neighbours.
    const reordered = setDefaultProfile(sampleProfiles(), "p2");
    const afterDelete = deleteProfile(reordered, "p2");
    assert.deepEqual(
        afterDelete.map((p) => p.id),
        ["p1", "p3"]
    );
    assert.deepEqual(
        afterDelete.map((p) => p.isDefault),
        [true, false]
    );

    // The only remaining profile can never be deleted.
    const single = parseProfiles([rawProfile()]);
    assert.equal(deleteProfile(single, "p1"), null);
    assert.equal(deleteProfile([], "p1"), null);
    assert.equal(deleteProfile(profiles, "missing"), null);
    assert.equal(deleteProfile(profiles, "bad id!"), null);
});

test("storageKeyForProfile namespaces keys and falls back on bad ids", () => {
    assert.equal(storageKeyForProfile("abc-1", "bookmarks"), "profile:abc-1:bookmarks");
    assert.equal(storageKeyForProfile(" ABC-1 ", "history"), "profile:abc-1:history");
    assert.equal(storageKeyForProfile("a".repeat(64), "k"), `profile:${"a".repeat(64)}:k`);

    for (const bad of [
        "",
        "   ",
        "has space",
        "a/b",
        "a:b",
        "../secret",
        "ünïcode",
        "a".repeat(65),
        null,
        42
    ]) {
        assert.equal(storageKeyForProfile(bad, "settings"), "profile:default:settings");
    }

    // Keys are control-stripped/trimmed; empty or invalid keys fall back.
    assert.equal(storageKeyForProfile("p1", " book\u0000marks "), "profile:p1:bookmarks");
    assert.equal(storageKeyForProfile("p1", "  "), "profile:p1:default");
    assert.equal(storageKeyForProfile("p1", null), "profile:p1:default");
    // Distinct profiles never share a key.
    assert.notEqual(
        storageKeyForProfile("p1", "bookmarks"),
        storageKeyForProfile("p2", "bookmarks")
    );
});
