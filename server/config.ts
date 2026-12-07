import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { parse, TomlError } from "smol-toml";

interface TomlData {
    services?: {
        space_origin?: string;
    };
    marketplace: {
        enabled: boolean;
        psk: string;
        // Origin that serves the marketplace API (/api/*) and /packages/.
        // Empty = same-origin (SSR deploy). On a STATIC build this is exposed
        // to the client as CATALOG_ORIGIN and fetched through the libcurl proxy.
        origin?: string;
    };
    server: {
        server: {
            port: number;
            wisp: boolean;
            logging: boolean;
        };
    };
    seo: {
        enabled: boolean;
        domain: string;
    };
    db: {
        name: string;
        username: string;
        password: string;
        postgres: boolean;
    };
    postgres: {
        domain: string;
        port: number;
    };
    masqr: {
        enabled: boolean;
        failed: string;
        whitelisted: string[];
        url: string;
    };
}

// Kept independent of file loading so malformed values can be tested without
// importing config.toml or triggering the module's startup-time parsing.
function validateConfig(data: unknown): TomlData {
    const fail: (path: string, requirement: string) => never = (path, requirement) => {
        throw new Error(`Invalid config.toml: "${path}" ${requirement}`);
    };
    const requiredTable = (value: unknown, path: string): Record<string, unknown> => {
        if (value === undefined) {
            fail(path, "is required and must be a TOML table.");
        }
        if (Object.prototype.toString.call(value) !== "[object Object]") {
            fail(path, "must be a TOML table.");
        }
        return value as Record<string, unknown>;
    };
    const stringField = (table: Record<string, unknown>, key: string, path: string): string => {
        const value = table[key];
        if (typeof value !== "string") {
            fail(path, "must be a string.");
        }
        return value;
    };
    const booleanField = (table: Record<string, unknown>, key: string, path: string) => {
        if (typeof table[key] !== "boolean") {
            fail(path, "must be a boolean.");
        }
    };
    const portField = (table: Record<string, unknown>, key: string, path: string) => {
        const value = table[key];
        if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 65535) {
            fail(path, "must be an integer between 1 and 65535.");
        }
    };
    const httpUrlField = (
        value: string,
        path: string,
        options: { allowEmpty?: boolean; originOnly?: boolean } = {}
    ) => {
        if (options.allowEmpty && value === "") return;

        const requirement = options.allowEmpty
            ? "must be empty or an absolute HTTP(S) URL."
            : "must be an absolute HTTP(S) URL.";
        if (!/^https?:\/\/[^/?#\\\s]+/i.test(value) || /[\s\\]/.test(value)) {
            fail(path, requirement);
        }
        let url: URL;
        try {
            url = new URL(value);
        } catch {
            fail(path, requirement);
        }
        if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
            fail(path, requirement);
        }
        if (url.username || url.password) {
            fail(path, "must not contain URL credentials.");
        }
        if (options.originOnly && (url.pathname !== "/" || !/^https?:\/\/[^/?#\\\s]+\/?$/i.test(value))) {
            fail(path, "must be an HTTP(S) origin without a path, query, or fragment (or empty for same-origin).");
        }
    };

    const root = requiredTable(data, "config");
    const services = root.services === undefined ? undefined : requiredTable(root.services, "services");
    if (services && services.space_origin !== undefined) {
        const origin = stringField(services, "space_origin", "services.space_origin");
        httpUrlField(origin, "services.space_origin", { allowEmpty: true });
    }

    const marketplace = requiredTable(root.marketplace, "marketplace");
    booleanField(marketplace, "enabled", "marketplace.enabled");
    stringField(marketplace, "psk", "marketplace.psk");
    if (marketplace.origin !== undefined) {
        const origin = stringField(marketplace, "origin", "marketplace.origin");
        httpUrlField(origin, "marketplace.origin", { allowEmpty: true, originOnly: true });
    }

    const server = requiredTable(root.server, "server");
    const serverConfig = requiredTable(server.server, "server.server");
    portField(serverConfig, "port", "server.server.port");
    booleanField(serverConfig, "wisp", "server.server.wisp");
    booleanField(serverConfig, "logging", "server.server.logging");

    const seo = requiredTable(root.seo, "seo");
    booleanField(seo, "enabled", "seo.enabled");
    const seoDomain = stringField(seo, "domain", "seo.domain");
    httpUrlField(seoDomain, "seo.domain");

    const db = requiredTable(root.db, "db");
    stringField(db, "name", "db.name");
    stringField(db, "username", "db.username");
    stringField(db, "password", "db.password");
    booleanField(db, "postgres", "db.postgres");

    const postgres = requiredTable(root.postgres, "postgres");
    const postgresDomain = stringField(postgres, "domain", "postgres.domain");
    portField(postgres, "port", "postgres.port");
    if (db.postgres && postgresDomain.trim() === "") {
        fail("postgres.domain", "must not be empty when db.postgres is enabled.");
    }

    const masqr = requiredTable(root.masqr, "masqr");
    booleanField(masqr, "enabled", "masqr.enabled");
    stringField(masqr, "failed", "masqr.failed");
    if (!Array.isArray(masqr.whitelisted)) {
        fail("masqr.whitelisted", "must be an array of strings (hostnames or URLs).");
    }
    // The masqr plugin supports bare hostnames as well as full URLs.
    for (let index = 0; index < masqr.whitelisted.length; index++) {
        const path = `masqr.whitelisted[${index}]`;
        const item = masqr.whitelisted[index];
        if (typeof item !== "string") {
            fail(path, "must be a string (hostname or URL).");
        }
    }
    const masqrUrl = stringField(masqr, "url", "masqr.url");
    httpUrlField(masqrUrl, "masqr.url", { allowEmpty: true });

    return root as unknown as TomlData;
}

function parseConfig(source: string): TomlData {
    let data: unknown;
    try {
        data = parse(source);
    } catch (error) {
        // TOML parser messages and codeblocks may include secret-bearing source
        // lines. Only expose numeric coordinates, never the original error.
        const location = error instanceof TomlError
            && Number.isSafeInteger(error.line) && error.line > 0
            && Number.isSafeInteger(error.column) && error.column > 0
            ? ` at line ${error.line}, column ${error.column}`
            : "";
        throw new Error(`Invalid TOML in config.toml${location}; check table headers, quoting, and value syntax.`);
    }
    return validateConfig(data);
}

const configPath = fileURLToPath(new URL("../config.toml", import.meta.url));
let configText: string;
try {
    configText = readFileSync(configPath, "utf8");
} catch {
    throw new Error("Unable to read config.toml; copy config.example.toml to config.toml if missing, and check file permissions.");
}

const parsedDoc = parseConfig(configText);

if (parsedDoc.marketplace.psk === "CHANGEME") {
    console.warn(chalk.yellow.bold('PSK should be changed from "CHANGEME"'));
}
if (parsedDoc.db.password === "password") {
    console.warn(chalk.red.bold("You should change your DB password!!"));
}

export { TomlData, parsedDoc, parseConfig, validateConfig };
