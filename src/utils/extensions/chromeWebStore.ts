import type { InflateFn } from "./crx";
import { ExtensionError } from "./errors";
import {
    buildCrxDownloadUrl,
    extractChromeExtensionId,
    fetchExtensionPackage,
    installExtensionFromStore
} from "./extensionStores";
import type { InstalledExtension } from "./types";

export { buildCrxDownloadUrl, extractChromeExtensionId };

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

/**
 * Download a CRX for `id`, preferring the same-origin server proxy
 * (`<serverBaseUrl>/api/cws/crx?id=...`) and falling back to Google's
 * update server directly. `serverBaseUrl: null` skips the server;
 * `undefined` means the same-origin default `""` in a browser (where
 * `location` exists) and no server attempt elsewhere. Delegates to
 * `fetchExtensionPackage` with kind `chrome`, preserving the historical
 * signature, error messages, and `Cr24` magic check.
 */
export async function fetchCrxFromChromeWebStore(
    id: string,
    opts?: FetchCrxOptions
): Promise<FetchCrxResult> {
    const normalizedId = typeof id === "string" ? id.toLowerCase() : "";
    if (!/^[a-p]{32}$/.test(normalizedId)) {
        throw new ExtensionError("invalid-manifest", "Invalid Chrome Web Store extension ID.");
    }
    const result = await fetchExtensionPackage(
        { kind: "chrome", id: normalizedId },
        {
            fetchImpl: opts?.fetchImpl,
            serverBaseUrl: opts?.serverBaseUrl,
            chromeVersion: opts?.chromeVersion,
            maxBytes: opts?.maxBytes
        }
    );
    return { bytes: result.bytes, source: result.source === "server" ? "server" : "direct" };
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
 * local extension store. Delegates to `installExtensionFromStore` with
 * kind `chrome`; the historical error message and result shape (no
 * `kind` field) are preserved for backwards compatibility. The
 * extension is stored under its Chrome Web Store ID, not an ID derived
 * from the manifest `key`.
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

    const result = await installExtensionFromStore(id, deps);
    const { kind: _kind, ...rest } = result;
    return rest;
}
