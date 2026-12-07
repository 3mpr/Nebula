import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { parse, TomlError } from "smol-toml";
import ts from "typescript";

// Keep startup's config.toml loading intact. Evaluate just the actual pure
// helpers, not a copy of their implementation or the module's file-loading code.
const source = readFileSync(new URL("../server/config.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
}).outputText;
const start = compiled.indexOf("function validateConfig(");
const end = compiled.indexOf("\nconst configPath =", start);
assert.ok(start >= 0 && end > start, "pure config helpers have identifiable boundaries");
const { validateConfig, parseConfig } = vm.runInNewContext(
    `${compiled.slice(start, end)}\n({ validateConfig, parseConfig });`,
    { URL, parse, TomlError },
    { filename: "config-validation-helpers.js", timeout: 1000 },
);
const example = readFileSync(new URL("../config.example.toml", import.meta.url), "utf8");

const validConfig = () => parse(example);

function setField(config, path, value) {
    const keys = path.split(".");
    const key = keys.pop();
    const parent = keys.reduce((table, name) => table[name], config);
    parent[key] = value;
}

function expectInvalid(config, path, requirement) {
    assert.throws(() => validateConfig(config), (error) => {
        assert.equal(error.name, "Error", "invalid structures do not cause incidental TypeErrors");
        assert.ok(error.message.startsWith(`Invalid config.toml: "${path}" `), error.message);
        if (requirement) assert.match(error.message, requirement);
        return true;
    });
}

test("the example parses and validates without reading config.toml", () => {
    const config = parseConfig(example);
    assert.equal(config.server.server.port, 8080);
    assert.equal(config.postgres.port, 5432);
    assert.equal(config.marketplace.level, 1, "unrecognized keys remain backward compatible");
});

test("validation preserves optional omissions, blank values, and object identity", () => {
    const config = validConfig();
    delete config.services;
    delete config.marketplace.origin;
    config.marketplace.psk = "";
    config.db.username = "";
    config.db.password = "";
    config.masqr.whitelisted = [];
    const before = structuredClone(config);
    assert.equal(validateConfig(config), config);
    // Modern smol-toml returns null-prototype tables; structuredClone normalizes
    // those prototypes, so compare equally cloned snapshots rather than prototypes.
    assert.deepEqual(structuredClone(config), before, "validation does not mutate or inject defaults");

    config.services = {};
    validateConfig(config);
    config.services.space_origin = "";
    config.marketplace.origin = "";
    config.masqr.url = "";
    config.postgres.domain = "";
    validateConfig(config);
});

test("missing and malformed root/section tables produce field-specific errors", () => {
    const badTables = [null, [], "table", 1, true, new Date()];
    for (const value of [undefined, ...badTables]) {
        expectInvalid(value, "config", /TOML table/);
    }
    for (const path of ["marketplace", "server", "server.server", "seo", "db", "postgres", "masqr"]) {
        const missing = validConfig();
        setField(missing, path, undefined);
        expectInvalid(missing, path, /is required/);
        for (const value of badTables) {
            const config = validConfig();
            setField(config, path, value);
            expectInvalid(config, path, /TOML table/);
        }
    }
    for (const value of badTables) {
        const config = validConfig();
        config.services = value;
        expectInvalid(config, "services", /TOML table/);
    }
});

test("both ports accept the inclusive range and reject fractional or nonnumeric values", () => {
    for (const path of ["server.server.port", "postgres.port"]) {
        for (const port of [1, 8080, 65535]) {
            const config = validConfig();
            setField(config, path, port);
            validateConfig(config);
        }
        for (const port of [-1, 0, 65536, 8080.5, NaN, Infinity, -Infinity, "8080", null, undefined, [], {}, 8080n]) {
            const config = validConfig();
            setField(config, path, port);
            expectInvalid(config, path, /integer between 1 and 65535/);
        }
    }
});

test("Wisp and other feature switches require actual booleans", () => {
    const paths = [
        "marketplace.enabled", "server.server.wisp", "server.server.logging",
        "seo.enabled", "db.postgres", "masqr.enabled",
    ];
    for (const path of paths) {
        for (const value of ["true", 1, null, undefined, [], {}]) {
            const config = validConfig();
            setField(config, path, value);
            expectInvalid(config, path, /must be a boolean/);
        }
    }
    const config = validConfig();
    config.server.server.wisp = false;
    validateConfig(config);
});

test("required and optional string fields reject other types", () => {
    const paths = [
        "marketplace.psk", "marketplace.origin", "services.space_origin", "seo.domain",
        "db.name", "db.username", "db.password", "postgres.domain", "masqr.failed", "masqr.url",
    ];
    for (const path of paths) {
        const optional = ["marketplace.origin", "services.space_origin"].includes(path);
        for (const value of [null, false, 123, [], {}, ...(optional ? [] : [undefined])]) {
            const config = validConfig();
            setField(config, path, value);
            expectInvalid(config, path, /must be a string/);
        }
    }
});

test("masqr whitelist requires an array of strings while preserving bare hostnames", () => {
    const config = validConfig();
    config.masqr.whitelisted = ["localhost", "example.com", "https://example.com/path"];
    validateConfig(config);

    for (const value of [null, {}, "example.com", true, 10, undefined]) {
        config.masqr.whitelisted = value;
        expectInvalid(config, "masqr.whitelisted", /array of strings/);
    }
    for (const value of [null, {}, [], true, 10, undefined]) {
        config.masqr.whitelisted = ["example.com", value];
        expectInvalid(config, "masqr.whitelisted[1]", /must be a string/);
    }
});

test("configured URLs require absolute HTTP(S) URLs, even for disabled features", () => {
    for (const path of ["seo.domain", "services.space_origin", "marketplace.origin", "masqr.url"]) {
        for (const value of [
            "not-a-url", "/relative", "//example.com", "https:example.com", "https:///example.com",
            "ftp://example.com", "ws://example.com", "javascript:alert(1)", "https://",
            "https://example.com:65536", " https://example.com", "https://example.com\n",
            "https://exa\tmple.com", "https://example.com\\path",
        ]) {
            const config = validConfig();
            setField(config, path, value);
            expectInvalid(config, path, /absolute HTTP\(S\) URL/);
        }
        for (const value of ["http://localhost:8080", "https://example.com", "https://[::1]:8443/"]) {
            const config = validConfig();
            setField(config, path, value);
            validateConfig(config);
        }
    }
    const config = validConfig();
    config.seo.domain = "";
    expectInvalid(config, "seo.domain", /absolute HTTP\(S\) URL/);
});

test("marketplace origin excludes paths, queries, and fragments, including normalized or empty ones", () => {
    for (const origin of [
        "https://example.com/api", "https://example.com/./", "https://example.com/api/..",
        "https://example.com/?key=value", "https://example.com?", "https://example.com/#part", "https://example.com#",
    ]) {
        const config = validConfig();
        config.marketplace.origin = origin;
        expectInvalid(config, "marketplace.origin", /without a path, query, or fragment/);
    }
    const config = validConfig();
    config.marketplace.origin = "HTTPS://EXAMPLE.COM:443/";
    config.services.space_origin = "https://example.com/mounted/space/";
    config.masqr.url = "https://example.com/license?key=";
    validateConfig(config);
});

test("Postgres permits an unused blank host, but requires a host when enabled", () => {
    const config = validConfig();
    config.postgres.domain = "";
    validateConfig(config);
    config.db.postgres = true;
    expectInvalid(config, "postgres.domain", /must not be empty when db.postgres is enabled/);
    config.postgres.domain = "   ";
    expectInvalid(config, "postgres.domain", /must not be empty/);
    for (const host of ["localhost", "db.internal", "127.0.0.1", "::1", "/var/run/postgresql"]) {
        config.postgres.domain = host;
        validateConfig(config);
    }
});

test("validation errors never include configured secret values or URL credentials", () => {
    const secret = "do-not-print-this-secret";
    for (const [path, value] of [
        ["marketplace.psk", [secret]], ["db.password", { value: secret }],
        ["seo.domain", `https://user:${secret}@example.com`],
        ["services.space_origin", `https://user:${secret}@example.com`],
        ["marketplace.origin", `https://user:${secret}@example.com`],
        ["masqr.url", `https://user:${secret}@example.com`],
        ["masqr.whitelisted", [secret, { value: secret }]],
    ]) {
        const config = validConfig();
        setField(config, path, value);
        assert.throws(() => validateConfig(config), (error) => {
            assert.match(error.message, /Invalid config.toml/);
            assert.ok(!String(error.stack).includes(secret));
            assert.equal(error.cause, undefined);
            return true;
        });
    }
});

test("TOML syntax diagnostics retain line/column but never leak parser source excerpts", () => {
    const secret = "do-not-print-this-secret";
    for (const toml of [
        `[db]\npassword = "${secret}" trailing-junk`,
        `[marketplace]\npsk = "${secret}`,
        `"${secret}" = !invalid`,
    ]) {
        assert.throws(() => parseConfig(toml), (error) => {
            assert.match(error.message, /^Invalid TOML in config\.toml at line \d+, column \d+;/);
            assert.ok(!String(error.stack).includes(secret));
            assert.equal(error.cause, undefined);
            assert.equal(error.codeblock, undefined);
            return true;
        });
    }
});
