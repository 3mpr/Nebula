import { unzipCrx, type InflateFn } from "./crx";
import { ExtensionError } from "./errors";
import { parseExtensionManifest } from "./manifest";
import { getExtension, saveExtension, setExtensionEnabled } from "./store";
import type { InstalledExtension } from "./types";
import { findManifestFile, findMissingExtensionFiles, readUnpackedFiles } from "./unpackedLoader";

const EXTENSION_ID_RE = /^[a-p]{32}$/i;
const DEFAULT_CHROME_VERSION = "131.0.6778.86";
const DEFAULT_MAX_CRX_BYTES = 200 * 1024 * 1024;
const INSTALL_MAX_FILES = 10000;
const INSTALL_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

/**
 * Extract a Chrome Web Store extension ID from a bare ID or a Web Store
 * URL. Accepts `chromewebstore.google.com/detail/<slug>/<id>` (or
 * `/detail/<id>`) and legacy `chrome.google.com/webstore/detail/...`
 * URLs, plus an `?id=`/`&id=` query parameter on those hosts; a scheme
 * may be omitted. Returns the lowercased ID, or `null` for anything
 * else. Never throws.
 */
export function extractChromeExtensionId(input: unknown): string | null {
    try {
        if (typeof input !== "string") return null;
        const trimmed = input.trim();
        if (trimmed === "") return null;
        if (EXTENSION_ID_RE.test(trimmed)) return trimmed.toLowerCase();

        let candidate = trimmed;
        if (candidate.startsWith("//")) {
            candidate = `https:${candidate}`;
        } else if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
            candidate = `https://${candidate}`;
        }

        let url: URL;
        try {
            url = new URL(candidate);
        } catch {
            return null;
        }
        if (url.protocol !== "http:" && url.protocol !== "https:") return null;

        const host = url.hostname.toLowerCase();
        const isNewStore = host === "chromewebstore.google.com";
        const isLegacyStore = host === "chrome.google.com";
        if (!isNewStore && !isLegacyStore) return null;

        const segments = url.pathname.split("/").filter((segment) => segment !== "");
        let pathId: string | undefined;
        if (isNewStore) {
            // /detail/<slug>/<id> or /detail/<id>
            if (
                segments[0]?.toLowerCase() === "detail" &&
                (segments.length === 2 || segments.length === 3)
            ) {
                pathId = segments[segments.length - 1];
            }
        } else {
            // /webstore/detail/<slug>/<id> or /webstore/detail/<id>
            if (
                segments[0]?.toLowerCase() === "webstore" &&
                segments[1]?.toLowerCase() === "detail" &&
                (segments.length === 3 || segments.length === 4)
            ) {
                pathId = segments[segments.length - 1];
            }
        }
        if (pathId !== undefined && EXTENSION_ID_RE.test(pathId)) {
            return pathId.toLowerCase();
        }

        const queryId = url.searchParams.get("id");
        if (queryId !== null && EXTENSION_ID_RE.test(queryId)) {
            return queryId.toLowerCase();
        }
        return null;
    } catch {
        return null;
    }
}

/** Direct Chrome update-server CRX download URL for an extension ID. */
export function buildCrxDownloadUrl(id: string, chromeVersion?: string): string {
    return `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=${encodeURIComponent(chromeVersion ?? DEFAULT_CHROME_VERSION)}&acceptformat=crx3&x=${encodeURIComponent(`id=${id}&installsource=ondemand&uc`)}`;
}

export interface FetchCrxOptions {
    fetchImpl?: typeof fetch;
    serverBaseUrl?: string | null;
    chromeVersion?: string;
    maxBytes?: number;
}

export interface FetchCrxResult {
    bytes: Uint8Array;
    source: "server" | "direct";
}

function shortReason(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "");
    const cleaned = message.replace(/\s+/g, " ").trim();
    return (cleaned === "" ? "unknown error" : cleaned).slice(0, 100);
}

async function readCrxResponse(response: Response, maxBytes: number): Promise<Uint8Array> {
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > maxBytes) {
        throw new Error(
            `response too large (${bytes.byteLength} bytes exceeds ${maxBytes} byte limit)`
        );
    }
    if (
        bytes.length < 4 ||
        bytes[0] !== 0x43 /* C */ ||
        bytes[1] !== 0x72 /* r */ ||
        bytes[2] !== 0x32 /* 2 */ ||
        bytes[3] !== 0x34 /* 4 */
    ) {
        throw new Error("response is not a CRX file (bad magic)");
    }
    return bytes;
}

/**
 * Download a CRX for `id`, preferring the same-origin server proxy
 * (`<serverBaseUrl>/api/cws/crx?id=...`) and falling back to Google's
 * update server directly. `serverBaseUrl: null` skips the server;
 * `undefined` means the same-origin default `""` in a browser (where
 * `location` exists) and no server attempt elsewhere.
 */
export async function fetchCrxFromChromeWebStore(
    id: string,
    opts?: FetchCrxOptions
): Promise<FetchCrxResult> {
    const normalizedId = typeof id === "string" ? id.toLowerCase() : "";
    if (!/^[a-p]{32}$/.test(normalizedId)) {
        throw new ExtensionError("invalid-manifest", "Invalid Chrome Web Store extension ID.");
    }
    const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_CRX_BYTES;
    const fetchImpl: typeof fetch | undefined =
        opts?.fetchImpl ?? (typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined);

    let serverReason = "server unavailable";
    const serverBaseUrl = opts?.serverBaseUrl;
    const tryServer =
        serverBaseUrl !== null && (serverBaseUrl !== undefined || typeof location !== "undefined");
    if (tryServer) {
        const base = (serverBaseUrl ?? "").replace(/\/+$/, "");
        try {
            if (!fetchImpl) throw new Error("fetch is not available");
            const response = await fetchImpl(`${base}/api/cws/crx?id=${normalizedId}`);
            if (!response.ok) throw new Error(`server HTTP ${response.status}`);
            const bytes = await readCrxResponse(response, maxBytes);
            return { bytes, source: "server" };
        } catch (error) {
            serverReason = shortReason(error);
        }
    } else if (serverBaseUrl === null) {
        serverReason = "server skipped";
    }

    try {
        if (!fetchImpl) throw new Error("fetch is not available");
        const response = await fetchImpl(buildCrxDownloadUrl(normalizedId, opts?.chromeVersion), {
            redirect: "follow"
        });
        if (!response.ok) throw new Error(`direct HTTP ${response.status}`);
        const bytes = await readCrxResponse(response, maxBytes);
        return { bytes, source: "direct" };
    } catch (error) {
        const directReason = shortReason(error);
        throw new Error(
            `Failed to download extension from Chrome Web Store. Server: ${serverReason}; Direct: ${directReason}`.slice(
                0,
                300
            )
        );
    }
}

export interface ChromeWebStoreStore {
    getExtension(id: string): Promise<InstalledExtension | null>;
    saveExtension(ext: InstalledExtension, files: Map<string, Blob>): Promise<void>;
    setExtensionEnabled?(id: string, enabled: boolean): Promise<unknown>;
}

export interface InstallFromChromeWebStoreDeps {
    fetchImpl?: typeof fetch;
    serverBaseUrl?: string | null;
    chromeVersion?: string;
    maxBytes?: number;
    inflate?: InflateFn;
    now?: () => number;
    store?: ChromeWebStoreStore;
}

export interface InstallFromChromeWebStoreResult {
    id: string;
    name: string;
    version: string;
    updated: boolean;
    fileCount: number;
    warnings: string[];
}

/**
 * Install (or update) an extension from the Chrome Web Store into the
 * local extension store, reusing the unpacked-extension pipeline
 * (`readUnpackedFiles` with raised caps, manifest parse, referenced-file
 * validation). The extension is stored under its Chrome Web Store ID,
 * not an ID derived from the manifest `key`.
 */
export async function installExtensionFromChromeWebStore(
    input: unknown,
    deps?: InstallFromChromeWebStoreDeps
): Promise<InstallFromChromeWebStoreResult> {
    const id = extractChromeExtensionId(input);
    if (id === null) {
        throw new ExtensionError(
            "invalid-manifest",
            "Paste a Chrome Web Store link or a 32-character extension ID."
        );
    }

    const { bytes } = await fetchCrxFromChromeWebStore(id, {
        fetchImpl: deps?.fetchImpl,
        serverBaseUrl: deps?.serverBaseUrl,
        chromeVersion: deps?.chromeVersion,
        maxBytes: deps?.maxBytes
    });
    const entries = await unzipCrx(bytes, { inflate: deps?.inflate });

    if (typeof File === "undefined") {
        throw new ExtensionError(
            "unsupported-api",
            "The File API is not available in this environment, so the CRX cannot be installed."
        );
    }
    const files: File[] = entries.map((entry) => {
        const segments = entry.name.split("/").filter((segment) => segment !== "");
        const basename = segments[segments.length - 1] ?? entry.name;
        const file = new File([entry.data as unknown as BlobPart], basename);
        Object.defineProperty(file, "webkitRelativePath", {
            value: entry.name,
            configurable: true
        });
        return file;
    });

    const map = await readUnpackedFiles(files, {
        source: "files",
        maxFiles: INSTALL_MAX_FILES,
        maxTotalBytes: INSTALL_MAX_TOTAL_BYTES
    });
    const manifestText = await findManifestFile(map);
    const manifest = parseExtensionManifest(manifestText);

    // Referenced-file validation mirroring the extensions page: missing
    // code/page files are fatal; icons and web-accessible resources (and
    // any other non-code references) are warnings only.
    const missing = findMissingExtensionFiles(map, manifest);
    const isFatalMissing = (entry: { field: string; path: string }): boolean => {
        const field = entry.field.toLowerCase();
        if (/icon|web_accessible_resources/.test(field)) return false;
        return /background|service_?worker|content_?scripts|default_popup|popup|options/.test(
            field
        );
    };
    const fatalMissing = missing.find(isFatalMissing);
    if (fatalMissing) {
        throw new ExtensionError(
            "missing-file",
            `Missing required file "${fatalMissing.path}" referenced by "${fatalMissing.field}".`,
            { field: fatalMissing.field }
        );
    }
    const warnings = missing
        .filter((entry) => !isFatalMissing(entry))
        .map((entry) => `Missing optional file "${entry.path}" referenced by "${entry.field}".`);

    const store: ChromeWebStoreStore = deps?.store ?? {
        getExtension,
        saveExtension,
        setExtensionEnabled
    };
    const existing =
        typeof store.getExtension === "function"
            ? await store.getExtension(id).catch(() => null)
            : null;

    const now = deps?.now ?? Date.now;
    const nowValue = now();
    const record: InstalledExtension = {
        id,
        name: manifest.name || id,
        version: manifest.version || "0.0.0",
        description: manifest.description || "",
        manifest,
        manifestVersion: manifest.manifest_version === 2 ? 2 : 3,
        enabled: existing?.enabled ?? true,
        createdAt: existing?.createdAt ?? nowValue,
        updatedAt: nowValue,
        ...(existing?.grantedPermissions
            ? { grantedPermissions: existing.grantedPermissions }
            : {}),
        ...(existing?.grantedHostPatterns
            ? { grantedHostPatterns: existing.grantedHostPatterns }
            : {})
    };

    await store.saveExtension(record, map);
    if (typeof store.setExtensionEnabled === "function") {
        await store.setExtensionEnabled(id, record.enabled);
    }

    return {
        id,
        name: record.name,
        version: record.version,
        updated: !!existing,
        fileCount: map.size,
        warnings
    };
}
