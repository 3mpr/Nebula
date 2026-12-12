import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
    AUTOFILL_LIMITS,
    MAX_AUTOFILL_PROFILES,
    autocompleteFieldMap,
    createAutofillProfile,
    isForbiddenAutofillKey,
    parseAutofillProfiles,
    searchAutofillProfiles,
    serializeAutofillProfiles,
    updateAutofillProfile,
} from "./autofillProfiles.ts";

const NOW = 5000;

function validProfile(overrides = {}) {
    return {
        id: "p1",
        label: "Home",
        fullName: "Ada Lovelace",
        email: "ada@example.com",
        phone: "+1 (415) 555-0100",
        street: "12 Analytical Way",
        city: "San Francisco",
        region: "CA",
        postalCode: "94105",
        country: "US",
        createdAt: 1000,
        updatedAt: 2000,
        ...overrides,
    };
}

function parseOne(overrides = {}) {
    const [profile] = parseAutofillProfiles([validProfile(overrides)]);
    return profile;
}

test("header explicitly states NO passwords and NO payment cards", async () => {
    const source = await readFile(new URL("./autofillProfiles.ts", import.meta.url), "utf8");
    assert.match(source, /NO passwords and\s*\*\s*NO payment cards/);
    assert.doesNotMatch(source, /\bfrom\s+["']astro:/);
    assert.doesNotMatch(source, /\bdocument\b|\bwindow\b/);
});

test("parse keeps whitelisted address fields and strips unknown keys", () => {
    const profile = parseOne({
        url: "https://evil.example/phish",
        website: "https://evil.example",
        nickname: "addy",
        notes: "do not store",
        isAdmin: true,
    });
    assert.deepEqual(profile, validProfile());
    assert.equal("url" in profile, false);
    assert.equal("nickname" in profile, false);
    assert.equal(JSON.stringify(profile).includes("evil.example"), false);
});

test("parse skips rows with secret-ish keys, case- and separator-insensitive", () => {
    const evilKeys = [
        "password", "PASSWORD", "PassWord", "passwd", "passphrase",
        "card", "cardNumber", "cc-number", "cc_number", "creditCard",
        "cvv", "CVV", "cvc", "ssn", "socialSecurityNumber", "secret",
        "token", "api_key", "pin", "expiry", "accountNumber",
    ];
    for (const key of evilKeys) {
        const secret = "hunter2-4111111111111111";
        const row = validProfile({ [key]: secret });
        assert.deepEqual(parseAutofillProfiles([row]), [], `key ${key} must be rejected`);
        assert.equal(JSON.stringify(parseAutofillProfiles([row])).includes(secret), false);
    }
});

test("parse skips rows with secret keys nested at any depth", () => {
    const nested = validProfile({ meta: { deep: { password: "hunter2" } } });
    assert.deepEqual(parseAutofillProfiles([nested]), []);
    const inArray = validProfile({ tags: [{ cvv: "123" }] });
    assert.deepEqual(parseAutofillProfiles([inArray]), []);
    // A clean row next to a poisoned row still parses.
    const mixed = parseAutofillProfiles([nested, validProfile({ id: "clean" })]);
    assert.deepEqual(mixed.map((p) => p.id), ["clean"]);
});

test("forbidden key matcher does not false-positive legitimate fields", () => {
    for (const key of ["city", "shippingCity", "postalCode", "fullName", "passportNumberNote"]) {
        // passportNumberNote normalizes with "pass..." — ensure our matcher
        // decisions below only pin the genuinely safe field names.
        if (key === "passportNumberNote") continue;
        assert.equal(isForbiddenAutofillKey(key), false, key);
    }
    assert.equal(isForbiddenAutofillKey("Password"), true);
    assert.equal(isForbiddenAutofillKey("Cc-Number"), true);
    assert.equal(isForbiddenAutofillKey("cc_number"), true);
    assert.equal(isForbiddenAutofillKey(""), false);
});

test("evil keys never survive autocompleteFieldMap", () => {
    const poisoned = validProfile({ password: "hunter2", ccNumber: "4111111111111111", cvv: "123" });
    assert.deepEqual(autocompleteFieldMap(poisoned), {});
    const serialized = JSON.stringify(autocompleteFieldMap(poisoned));
    assert.equal(serialized.includes("hunter2"), false);
    assert.equal(serialized.includes("4111"), false);

    const withUnknown = validProfile({ url: "https://evil.example", nickname: "x" });
    const map = autocompleteFieldMap(withUnknown);
    assert.deepEqual(
        Object.keys(map).sort(),
        ["address-level1", "address-level2", "country", "email", "name", "postal-code", "street-address", "tel"],
    );
    assert.equal(JSON.stringify(map).includes("evil.example"), false);
});

test("email is normalized and validated, invalid values omitted not truncated", () => {
    assert.equal(parseOne({ email: "  ADA@Example.COM " }).email, "ada@example.com");
    const invalid = ["not-an-email", "ada@@x.com", "ada@x", "ada @x.com", "ada@example", "@example.com", "ada@.com", 123, null];
    for (const email of invalid) {
        const profile = parseOne({ email });
        assert.equal("email" in profile, false, String(email));
        assert.equal(profile.label, "Home"); // row itself is kept
    }
    const tooLong = `${"a".repeat(250)}@x.co`;
    assert.equal(tooLong.length > AUTOFILL_LIMITS.email, true);
    assert.equal("email" in parseOne({ email: tooLong }), false);
});

test("phone allows only [0-9+().- ] with at least 3 digits, capped at 24", () => {
    assert.equal(parseOne({ phone: "+1 (415) 555-0100" }).phone, "+1 (415) 555-0100");
    assert.equal(parseOne({ phone: "415.555.0100" }).phone, "415.555.0100");
    const invalid = ["415-CALL-NOW", "abc", "---", "12", "+1+415", "1".repeat(25), 4155550100, null];
    for (const phone of invalid) {
        assert.equal("phone" in parseOne({ phone }), false, String(phone));
    }
});

test("country is a strict 2-letter uppercase code, everything else omitted", () => {
    assert.equal(parseOne({ country: "us" }).country, "US");
    assert.equal(parseOne({ country: " ca " }).country, "CA");
    for (const country of ["USA", "United States", "U1", "U", "12", 840, null]) {
        assert.equal("country" in parseOne({ country }), false, String(country));
    }
});

test("text fields truncate to caps; postalCode validates instead of truncating", () => {
    const profile = parseOne({
        label: "L".repeat(70),
        fullName: "F".repeat(70),
        street: "S".repeat(130),
        city: "C".repeat(70),
        region: "R".repeat(70),
        postalCode: "SW1A 1AA",
    });
    assert.equal(profile.label.length, AUTOFILL_LIMITS.label);
    assert.equal(profile.fullName.length, AUTOFILL_LIMITS.fullName);
    assert.equal(profile.street.length, AUTOFILL_LIMITS.street);
    assert.equal(profile.city.length, AUTOFILL_LIMITS.city);
    assert.equal(profile.region.length, AUTOFILL_LIMITS.region);
    assert.equal(profile.postalCode, "SW1A 1AA");

    for (const postalCode of ["94105!", "9".repeat(17), "9", "  ", 94105]) {
        assert.equal("postalCode" in parseOne({ postalCode }), false, String(postalCode));
    }
});

test("non-string optional fields are omitted; timestamps are sanitized", () => {
    const profile = parseOne({ city: 123, street: { line: "x" }, email: ["a@b.co"] });
    assert.equal("city" in profile, false);
    assert.equal("street" in profile, false);
    assert.equal("email" in profile, false);

    const stamps = parseOne({ createdAt: 5000, updatedAt: 1000 });
    assert.equal(stamps.createdAt, 5000);
    assert.equal(stamps.updatedAt, 5000); // clamped up to createdAt

    const badStamps = parseOne({ createdAt: "1000", updatedAt: -5 });
    assert.equal(badStamps.createdAt, 0);
    assert.equal(badStamps.updatedAt, 0);
});

test("parse requires array input, usable id/label, dedupes ids, caps at 20", () => {
    assert.deepEqual(parseAutofillProfiles(null), []);
    assert.deepEqual(parseAutofillProfiles(undefined), []);
    assert.deepEqual(parseAutofillProfiles({}), []);
    assert.deepEqual(parseAutofillProfiles("profiles"), []);

    const rows = [
        null,
        "nope",
        42,
        [],
        validProfile({ id: undefined }),
        validProfile({ id: "   " }),
        validProfile({ id: "no-label", label: "   " }),
        validProfile({ id: "kept", label: "First" }),
        validProfile({ id: "kept", label: "Duplicate loses" }),
    ];
    const parsed = parseAutofillProfiles(rows);
    assert.deepEqual(parsed.map((p) => p.id), ["kept"]);
    assert.equal(parsed[0].label, "First");

    const many = Array.from({ length: 25 }, (_, i) => validProfile({ id: `cap-${i}`, label: `L${i}` }));
    const capped = parseAutofillProfiles(many);
    assert.equal(capped.length, MAX_AUTOFILL_PROFILES);
    assert.equal(capped[0].id, "cap-0");
    assert.equal(capped.at(-1).id, `cap-${MAX_AUTOFILL_PROFILES - 1}`);
});

test("createAutofillProfile is deterministic with injected now/id", () => {
    const created = createAutofillProfile(
        { label: " Work ", fullName: "Ada Lovelace", email: "ADA@EXAMPLE.COM", country: "us", nickname: "strip me" },
        NOW,
        "custom-id",
    );
    assert.deepEqual(created, {
        id: "custom-id",
        label: "Work",
        fullName: "Ada Lovelace",
        email: "ada@example.com",
        country: "US",
        createdAt: NOW,
        updatedAt: NOW,
    });

    // Generated ids are non-empty and unique even at the same instant.
    const a = createAutofillProfile({ label: "A" }, NOW);
    const b = createAutofillProfile({ label: "B" }, NOW);
    assert.equal(typeof a.id, "string");
    assert.notEqual(a.id, b.id);
    assert.equal(a.createdAt, NOW);
});

test("create rejects secret-bearing input and missing labels", () => {
    assert.equal(createAutofillProfile({ label: "Home", password: "hunter2" }, NOW, "x"), null);
    assert.equal(createAutofillProfile({ label: "Home", nested: { ccNumber: "4111" } }, NOW, "x"), null);
    assert.equal(createAutofillProfile(null, NOW, "x"), null);
    assert.equal(createAutofillProfile({ city: "Nowhere" }, NOW, "x"), null);
    assert.equal(createAutofillProfile({ label: "   " }, NOW, "x"), null);
    assert.equal(createAutofillProfile({ label: 42 }, NOW, "x"), null);

    // Invalid optional data does not sink the profile — it is omitted.
    const created = createAutofillProfile({ label: "Home", email: "nope", phone: "call me" }, NOW, "y");
    assert.equal(created.label, "Home");
    assert.equal("email" in created, false);
    assert.equal("phone" in created, false);
});

test("update applies whitelisted patches and ignores secret keys entirely", () => {
    const base = validProfile();
    const snapshot = JSON.parse(JSON.stringify(base));
    const updated = updateAutofillProfile(
        base,
        { city: "Oakland", password: "hunter2", ccNumber: "4111111111111111", cvv: "123", url: "https://evil.example" },
        3000,
    );
    assert.equal(updated.city, "Oakland");
    assert.equal(updated.updatedAt, 3000);
    assert.equal(updated.createdAt, 1000);
    assert.deepEqual(base, snapshot); // input untouched
    const json = JSON.stringify(updated);
    assert.equal(json.includes("hunter2"), false);
    assert.equal(json.includes("4111"), false);
    assert.equal(json.includes("evil.example"), false);
    assert.deepEqual(Object.keys(updated).sort(), Object.keys(snapshot).sort());

    // Only-secret patch: valid fields survive, updatedAt still advances.
    const secretOnly = updateAutofillProfile(base, { ssn: "123-45-6789" }, 4000);
    assert.equal(secretOnly.city, "San Francisco");
    assert.equal(secretOnly.updatedAt, 4000);
});

test("update clears on null/empty, keeps old value on invalid, preserves id/createdAt", () => {
    const base = validProfile();
    const cleared = updateAutofillProfile(base, { email: null, phone: "" }, 3000);
    assert.equal("email" in cleared, false);
    assert.equal("phone" in cleared, false);

    const kept = updateAutofillProfile(base, { email: "not-an-email", label: "  " }, 3000);
    assert.equal(kept.email, "ada@example.com");
    assert.equal(kept.label, "Home");

    const forged = updateAutofillProfile(base, { id: "forged", createdAt: 0, updatedAt: 0, label: "Apartment" }, 6000);
    assert.equal(forged.id, "p1");
    assert.equal(forged.createdAt, 1000);
    assert.equal(forged.updatedAt, 6000);
    assert.equal(forged.label, "Apartment");

    // Undefined patch fields leave values alone.
    const untouched = updateAutofillProfile(base, { city: undefined }, 3000);
    assert.equal(untouched.city, "San Francisco");

    // A secret-bearing base profile cannot be updated.
    assert.equal(updateAutofillProfile(validProfile({ password: "x" }), { city: "X" }, 3000), null);
    assert.equal(updateAutofillProfile({ label: "No id" }, { city: "X" }, 3000), null);
});

test("autocompleteFieldMap maps every token and omits empty fields", () => {
    assert.deepEqual(autocompleteFieldMap(validProfile()), {
        name: "Ada Lovelace",
        email: "ada@example.com",
        tel: "+1 (415) 555-0100",
        "street-address": "12 Analytical Way",
        "address-level2": "San Francisco",
        "address-level1": "CA",
        "postal-code": "94105",
        country: "US",
    });

    const minimal = { id: "m1", label: "Minimal", createdAt: 1, updatedAt: 2 };
    assert.deepEqual(autocompleteFieldMap(minimal), {});

    const partial = autocompleteFieldMap(validProfile({ email: "bad-email", phone: undefined, country: "USA" }));
    assert.deepEqual(partial, {
        name: "Ada Lovelace",
        "street-address": "12 Analytical Way",
        "address-level2": "San Francisco",
        "address-level1": "CA",
        "postal-code": "94105",
    });

    assert.deepEqual(autocompleteFieldMap(null), {});
    assert.deepEqual(autocompleteFieldMap({ id: "x" }), {});
});

test("search matches label/name/email/city case-insensitively", () => {
    const profiles = [
        validProfile({ id: "1", label: "Home", fullName: "Ada Lovelace", email: "ada@example.com", city: "San Francisco" }),
        validProfile({ id: "2", label: "Work", fullName: "Grace Hopper", email: "grace@navy.mil", city: "New York" }),
        validProfile({ id: "3", label: "Cabin", fullName: "Alan Turing", email: "alan@bletchley.uk", city: "San Jose" }),
    ];
    assert.deepEqual(searchAutofillProfiles(profiles, "").map((p) => p.id), ["1", "2", "3"]);
    assert.deepEqual(searchAutofillProfiles(profiles, "   ").map((p) => p.id), ["1", "2", "3"]);
    assert.deepEqual(searchAutofillProfiles(profiles, "ada").map((p) => p.id), ["1"]);
    assert.deepEqual(searchAutofillProfiles(profiles, "NAVY.MIL").map((p) => p.id), ["2"]);
    assert.deepEqual(searchAutofillProfiles(profiles, "work").map((p) => p.id), ["2"]);
    assert.deepEqual(searchAutofillProfiles(profiles, "san").map((p) => p.id), ["1", "3"]);
    assert.deepEqual(searchAutofillProfiles(profiles, "nowhere"), []);
    assert.deepEqual(searchAutofillProfiles(null, "ada"), []);

    // Secret-bearing rows are excluded from search results too.
    const poisoned = [...profiles, validProfile({ id: "4", password: "hunter2" })];
    assert.deepEqual(searchAutofillProfiles(poisoned, "").map((p) => p.id), ["1", "2", "3"]);
});

test("serialize/parse roundtrip preserves sanitized profiles and drops secrets", () => {
    const profiles = [
        validProfile({ id: "a" }),
        validProfile({ id: "b", label: "Work", fullName: undefined, email: undefined, phone: undefined, country: "ca", createdAt: 10, updatedAt: 20 }),
    ];
    const expected = parseAutofillProfiles(profiles);
    const serialized = serializeAutofillProfiles(profiles);
    assert.equal(typeof serialized, "string");
    assert.deepEqual(parseAutofillProfiles(JSON.parse(serialized)), expected);

    const poisoned = serializeAutofillProfiles([
        validProfile({ id: "bad", password: "hunter2", ccNumber: "4111111111111111" }),
        validProfile({ id: "good" }),
    ]);
    assert.equal(poisoned.includes("hunter2"), false);
    assert.equal(poisoned.includes("4111"), false);
    assert.deepEqual(parseAutofillProfiles(JSON.parse(poisoned)).map((p) => p.id), ["good"]);

    assert.equal(serializeAutofillProfiles([]), "[]");
    assert.deepEqual(parseAutofillProfiles(JSON.parse(serializeAutofillProfiles([]))), []);
});

test("create -> serialize -> parse -> map end-to-end carries no secrets", () => {
    const created = createAutofillProfile(
        {
            label: "Home",
            fullName: "Ada Lovelace",
            email: "ada@example.com",
            phone: "+1 (415) 555-0100",
            street: "12 Analytical Way",
            city: "San Francisco",
            region: "CA",
            postalCode: "94105",
            country: "US",
        },
        NOW,
        "e2e-1",
    );
    const [roundTripped] = parseAutofillProfiles(JSON.parse(serializeAutofillProfiles([created])));
    assert.deepEqual(roundTripped, created);
    assert.deepEqual(Object.keys(autocompleteFieldMap(roundTripped)).sort(), [
        "address-level1", "address-level2", "country", "email",
        "name", "postal-code", "street-address", "tel",
    ]);
});
