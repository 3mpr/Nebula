import { unzipExtensionPackage, type CrxEntry, type InflateFn } from "./crx";
import { ExtensionError } from "./errors";
import { parseExtensionManifest } from "./manifest";
import { getExtension, saveExtension, setExtensionEnabled } from "./store";
import type { InstalledExtension } from "./types";
import { findManifestFile, findMissingExtensionFiles, readUnpackedFiles } from "./unpackedLoader";

export type { InflateFn };

const EXTENSION_ID_RE = /^[a-p]{32}$/i;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,99}$/;
const DEFAULT_CHROME_VERSION = "131.0.6778.86";
const DEFAULT_MAX_BYTES = 200 * 1024 * 1024;
const INSTALL_MAX_FILES = 10000;
const INSTALL_MAX_TOTAL_BYTES = 256 * 1024 * 1024;

export type ExtensionStoreKind = "chrome" | "edge" | "firefox";

export interface ParsedStoreInput {
    kind: ExtensionStoreKind;
    /** 32-char store id (chrome/edge) or slug-or-addon-id (firefox). */
    id: string;
}

/** Base URL of Google's CRX update endpoint (see {@link buildCrxDownloadUrl}). */
export const GOOGLE_CRX_DOWNLOAD_BASE = "https://clients2.google.com/service/update2/crx";

const EDGE_CRX_DOWNLOAD_BASE = "https://edge.microsoft.com/extensionwebstorebase/v1/crx";

/**
 * Extract a Chrome Web Store extension ID from a bare ID or a Web Store
 * URL. Accepts `chromewebstore.google.com/detail/<slug>/<id>` (or
 * `/detail/<id>`) and legacy `chrome.google.com/webstore/detail/...`
 * URLs, plus an `?id=`/`&id=` query parameter on those hosts; a scheme
 * may be omitted. Returns the lowercased ID, or `null` for anything
 * else. Never throws. (Moved here from `chromeWebStore.ts`, which
 * re-exports it.)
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

function safeDecodeSegment(segment: string): string {
    try {
        return decodeURIComponent(segment);
    } catch {
        return segment;
    }
}

function isSlugShaped(value: string): boolean {
    return SLUG_RE.test(value);
}

/** Bare Firefox add-on id: a `{guid}` or an email-style id containing `@`. */
function isBareFirefoxAddonId(token: string): boolean {
    if (token.length === 0 || token.length > 254) return false;
    if (/[\s/\\]/.test(token)) return false;
    if (/^\{[^}]+\}$/.test(token)) return true;
    return /^[^\s/\\@]+@[^\s/\\@]+$/.test(token);
}

function parseStoreUrl(trimmed: string): ParsedStoreInput | null {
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
    const segments = url.pathname.split("/").filter((segment) => segment !== "");

    if (host === "chromewebstore.google.com" || host === "chrome.google.com") {
        const id = extractChromeExtensionId(trimmed);
        return id === null ? null : { kind: "chrome", id };
    }

    if (host === "microsoftedge.microsoft.com") {
        const detailIndex = segments.findIndex((segment) => segment.toLowerCase() === "detail");
        if (detailIndex === -1) return null;
        const rest = segments.slice(detailIndex + 1);
        // /addons/detail/<slug>/<id>, /addons/detail/<id>, /detail/<slug>/<id>
        if (rest.length < 1 || rest.length > 2) return null;
        const last = safeDecodeSegment(rest[rest.length - 1]);
        if (!EXTENSION_ID_RE.test(last)) return null;
        return { kind: "edge", id: last.toLowerCase() };
    }

    if (host === "addons.mozilla.org") {
        const addonIndex = segments.findIndex(
            (segment, i) =>
                segment.toLowerCase() === "firefox" && segments[i + 1]?.toLowerCase() === "addon"
        );
        if (addonIndex === -1) return null;
        const rawSlug = segments[addonIndex + 2];
        if (rawSlug === undefined) return null;
        const slug = safeDecodeSegment(rawSlug);
        if (!isSlugShaped(slug)) return null;
        return { kind: "firefox", id: slug };
    }

    return null;
}

/**
 * Classify a user-supplied store link / bare id as a Chrome Web Store,
 * Microsoft Edge Add-ons, or Firefox AMO reference. Never throws.
 *
 * A bare 32-char `[a-p]` token is classified as Chrome: Edge bare IDs
 * are indistinguishable from Chrome ids, so Edge must be identified by
 * URL (documented limitation).
 */
export function parseStoreInput(input: unknown): ParsedStoreInput | null {
    try {
        if (typeof input !== "string") return null;
        const trimmed = input.trim();
        if (trimmed === "") return null;
        if (EXTENSION_ID_RE.test(trimmed)) {
            return { kind: "chrome", id: trimmed.toLowerCase() };
        }

        const fromUrl = parseStoreUrl(trimmed);
        if (fromUrl !== null) return fromUrl;

        if (isBareFirefoxAddonId(trimmed)) return { kind: "firefox", id: trimmed };
        if (isSlugShaped(trimmed)) return { kind: "firefox", id: trimmed };
        return null;
    } catch {
        return null;
    }
}

/** Direct Chrome update-server CRX download URL for an extension ID. */
export function buildCrxDownloadUrl(id: string, chromeVersion?: string): string {
    return `${GOOGLE_CRX_DOWNLOAD_BASE}?response=redirect&prodversion=${encodeURIComponent(chromeVersion ?? DEFAULT_CHROME_VERSION)}&acceptformat=crx3&x=${encodeURIComponent(`id=${id}&installsource=ondemand&uc`)}`;
}

/** Direct Microsoft Edge Add-ons CRX download URL for an extension ID. */
export function buildEdgeCrxDownloadUrl(id: string, chromeVersion?: string): string {
    return `${EDGE_CRX_DOWNLOAD_BASE}?response=redirect&prodversion=${encodeURIComponent(chromeVersion ?? DEFAULT_CHROME_VERSION)}&acceptformat=crx3&x=${encodeURIComponent(`id=${id}&installsource=ondemand&uc`)}`;
}

// ---------------------------------------------------------------------------
// AMO (addons.mozilla.org) resolution
// ---------------------------------------------------------------------------

export interface AmoResolution {
    downloadUrl: string;
    addonId?: string;
    slug?: string;
    version?: string;
}

const AMO_UNRESOLVED_MESSAGE = "Could not resolve that Firefox add-on on AMO";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveFetchImpl(fetchImpl?: typeof fetch): typeof fetch | undefined {
    if (fetchImpl) return fetchImpl;
    return typeof fetch !== "undefined" ? fetch.bind(globalThis) : undefined;
}

function isTrustedAmoDownloadHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return (
        host === "addons.mozilla.org" ||
        host.endsWith(".amazonaws.com") ||
        host.endsWith(".mozilla.org")
    );
}

/**
 * Resolve a Firefox add-on (slug, `{guid}`, or email-style id) to a
 * direct XPI download URL via the AMO API
 * (`GET /api/v5/addons/addon/<slugOrId>/`). When the API cannot supply a
 * usable `file.url` but the input is a slug, falls back to AMO's
 * `latest.xpi` URL for that slug; otherwise throws
 * `Error("Could not resolve that Firefox add-on on AMO")`. An API
 * `file.url` pointing at an untrusted host (or a non-https URL) is
 * rejected outright rather than trusted or silently replaced.
 */
export async function resolveAmoDownloadUrl(
    slugOrId: string,
    fetchImpl?: typeof fetch
): Promise<AmoResolution> {
    const input = typeof slugOrId === "string" ? slugOrId.trim() : "";
    const doFetch = resolveFetchImpl(fetchImpl);
    let untrusted = false;

    try {
        if (!doFetch) throw new Error("fetch is not available");
        if (input === "") throw new Error("empty add-on reference");
        const response = await doFetch(
            `https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(input)}/`,
            { headers: { Accept: "application/json" } }
        );
        if (!response.ok) throw new Error(`AMO API HTTP ${response.status}`);

        let json: unknown;
        const anyResponse = response as unknown as {
            json?: unknown;
            text?: unknown;
        };
        if (typeof anyResponse.json === "function") {
            json = await (anyResponse.json as () => Promise<unknown>).call(response);
        } else if (typeof anyResponse.text === "function") {
            const text = await (anyResponse.text as () => Promise<unknown>).call(response);
            json = JSON.parse(String(text ?? ""));
        } else {
            throw new Error("AMO API response has no JSON body");
        }
        if (!isPlainRecord(json)) throw new Error("AMO API response is not an object");

        const currentVersion = isPlainRecord(json.current_version)
            ? json.current_version
            : undefined;
        const file = isPlainRecord(currentVersion?.file) ? currentVersion.file : undefined;
        const fileUrl = file?.url;
        if (typeof fileUrl !== "string" || fileUrl === "") {
            throw new Error("AMO API response has no file.url");
        }

        let parsedUrl: URL;
        try {
            parsedUrl = new URL(fileUrl);
        } catch {
            untrusted = true;
            throw new Error("AMO API file.url is not a valid URL");
        }
        if (parsedUrl.protocol !== "https:" || !isTrustedAmoDownloadHost(parsedUrl.hostname)) {
            untrusted = true;
            throw new Error("AMO API file.url is untrusted");
        }

        const slug =
            typeof json.id === "string" && json.id !== ""
                ? json.id
                : typeof json.id === "number" && Number.isFinite(json.id)
                  ? String(json.id)
                  : isSlugShaped(input)
                    ? input
                    : undefined;
        const guid = typeof json.guid === "string" && json.guid !== "" ? json.guid : undefined;
        const addonId = guid ?? slug;
        const version =
            typeof currentVersion?.version === "string" && currentVersion.version !== ""
                ? currentVersion.version
                : undefined;

        const resolution: AmoResolution = { downloadUrl: fileUrl };
        if (addonId !== undefined) resolution.addonId = addonId;
        if (slug !== undefined) resolution.slug = slug;
        if (version !== undefined) resolution.version = version;
        return resolution;
    } catch {
        if (untrusted) {
            throw new Error(`${AMO_UNRESOLVED_MESSAGE}: untrusted download URL`);
        }
        if (isSlugShaped(input)) {
            return {
                downloadUrl: `https://addons.mozilla.org/firefox/downloads/latest/${encodeURIComponent(input)}/latest.xpi`,
                slug: input
            };
        }
        throw new Error(AMO_UNRESOLVED_MESSAGE);
    }
}

// ---------------------------------------------------------------------------
// Package fetching (server proxy, then direct)
// ---------------------------------------------------------------------------

export interface FetchExtensionPackageOptions {
    fetchImpl?: typeof fetch;
    serverBaseUrl?: string | null;
    chromeVersion?: string;
    maxBytes?: number;
}

export interface FetchExtensionPackageResult {
    bytes: Uint8Array;
    kind: ExtensionStoreKind;
    source: string;
    addonId?: string;
    version?: string;
}

function shortReason(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error ?? "");
    const cleaned = message.replace(/\s+/g, " ").trim();
    return (cleaned === "" ? "unknown error" : cleaned).slice(0, 100);
}

async function readPackageResponse(
    response: Response,
    maxBytes: number,
    kind: ExtensionStoreKind
): Promise<Uint8Array> {
    const buffer = await response.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength > maxBytes) {
        throw new Error(
            `response too large (${bytes.byteLength} bytes exceeds ${maxBytes} byte limit)`
        );
    }
    if (kind === "firefox") {
        if (bytes.length < 2 || bytes[0] !== 0x50 /* P */ || bytes[1] !== 0x4b /* K */) {
            throw new Error("response is not a ZIP/XPI file (bad magic)");
        }
    } else if (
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
 * Download an extension package for a parsed store reference, preferring
 * the same-origin server proxy and falling back to the store's direct
 * download endpoint:
 *
 * - chrome: `GET {base}/api/cws/crx?id=<id>`, then Google's update server
 * - edge: `GET {base}/api/cws/crx?source=edge&id=<id>`, then Edge's CRX
 *   endpoint, then Google's update server
 * - firefox: `GET {base}/api/cws/xpi?slug=<id>`, then the AMO-resolved
 *   XPI URL
 *
 * `serverBaseUrl` semantics mirror `fetchCrxFromChromeWebStore`:
 * `undefined` means the same-origin default `""` where `location`
 * exists (and no server attempt elsewhere); `null` skips the server.
 * Any server failure falls through to direct. Responses are size-capped
 * (default 200 MB) and magic-checked (`Cr24` for CRX, `PK` for XPI).
 */
export async function fetchExtensionPackage(
    parsed: ParsedStoreInput,
    opts?: FetchExtensionPackageOptions
): Promise<FetchExtensionPackageResult> {
    const kind = parsed.kind;
    const urlId = kind === "firefox" ? parsed.id : parsed.id.toLowerCase();
    const maxBytes = opts?.maxBytes ?? DEFAULT_MAX_BYTES;
    const fetchImpl = resolveFetchImpl(opts?.fetchImpl);

    let serverReason = "server unavailable";
    const serverBaseUrl = opts?.serverBaseUrl;
    const tryServer =
        serverBaseUrl !== null && (serverBaseUrl !== undefined || typeof location !== "undefined");
    if (tryServer) {
        const base = (serverBaseUrl ?? "").replace(/\/+$/, "");
        try {
            if (!fetchImpl) throw new Error("fetch is not available");
            const serverUrl =
                kind === "chrome"
                    ? `${base}/api/cws/crx?id=${encodeURIComponent(urlId)}`
                    : kind === "edge"
                      ? `${base}/api/cws/crx?source=edge&id=${encodeURIComponent(urlId)}`
                      : `${base}/api/cws/xpi?slug=${encodeURIComponent(parsed.id)}`;
            const response = await fetchImpl(serverUrl);
            if (!response.ok) throw new Error(`server HTTP ${response.status}`);
            const bytes = await readPackageResponse(response, maxBytes, kind);
            return { bytes, kind, source: "server" };
        } catch (error) {
            serverReason = shortReason(error);
        }
    } else if (serverBaseUrl === null) {
        serverReason = "server skipped";
    }

    if (kind === "chrome") {
        try {
            if (!fetchImpl) throw new Error("fetch is not available");
            const response = await fetchImpl(buildCrxDownloadUrl(urlId, opts?.chromeVersion), {
                redirect: "follow"
            });
            if (!response.ok) throw new Error(`direct HTTP ${response.status}`);
            const bytes = await readPackageResponse(response, maxBytes, kind);
            return { bytes, kind, source: "direct" };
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

    if (kind === "edge") {
        let edgeReason: string | undefined;
        try {
            if (!fetchImpl) throw new Error("fetch is not available");
            const response = await fetchImpl(
                buildEdgeCrxDownloadUrl(urlId, opts?.chromeVersion),
                { redirect: "follow" }
            );
            if (!response.ok) throw new Error(`edge HTTP ${response.status}`);
            const bytes = await readPackageResponse(response, maxBytes, kind);
            return { bytes, kind, source: "direct" };
        } catch (error) {
            edgeReason = shortReason(error);
        }
        try {
            if (!fetchImpl) throw new Error("fetch is not available");
            const response = await fetchImpl(
                buildCrxDownloadUrl(urlId, opts?.chromeVersion),
                { redirect: "follow" }
            );
            if (!response.ok) throw new Error(`direct HTTP ${response.status}`);
            const bytes = await readPackageResponse(response, maxBytes, kind);
            return { bytes, kind, source: "direct" };
        } catch (error) {
            const directReason = shortReason(error);
            throw new Error(
                `Failed to download extension from Edge Add-ons. Server: ${serverReason}; Edge: ${edgeReason ?? "unknown error"}; Direct: ${directReason}`.slice(
                    0,
                    300
                )
            );
        }
    }

    // firefox
    try {
        const resolution = await resolveAmoDownloadUrl(parsed.id, fetchImpl);
        if (!fetchImpl) throw new Error("fetch is not available");
        const response = await fetchImpl(resolution.downloadUrl, { redirect: "follow" });
        if (!response.ok) throw new Error(`direct HTTP ${response.status}`);
        const bytes = await readPackageResponse(response, maxBytes, kind);
        const result: FetchExtensionPackageResult = { bytes, kind, source: "direct" };
        if (resolution.addonId !== undefined) result.addonId = resolution.addonId;
        if (resolution.version !== undefined) result.version = resolution.version;
        return result;
    } catch (error) {
        const directReason = shortReason(error);
        throw new Error(
            `Failed to download extension from Firefox Add-ons. Server: ${serverReason}; Direct: ${directReason}`.slice(
                0,
                300
            )
        );
    }
}

// ---------------------------------------------------------------------------
// Firefox manifest normalization + identity
// ---------------------------------------------------------------------------

function findManifestEntry(entries: CrxEntry[]): CrxEntry | undefined {
    let best: CrxEntry | undefined;
    let bestDepth = Number.POSITIVE_INFINITY;
    for (const entry of entries) {
        const segments = entry.name
            .replace(/\\/g, "/")
            .split("/")
            .filter((segment) => segment !== "");
        if (segments.length === 0) continue;
        if (segments[segments.length - 1].toLowerCase() !== "manifest.json") continue;
        const depth = segments.length;
        if (depth < bestDepth) {
            best = entry;
            bestDepth = depth;
        }
    }
    return best;
}

/**
 * Rewrite an MV3-with-`background.scripts` Firefox manifest to MV2 in
 * place (on the entry bytes): Firefox MV3 `background.scripts` run on
 * the MV2 background-page path in Superfission, and `parseExtensionManifest`
 * otherwise rejects MV3 scripts as an unsupported MV2 key. Host patterns
 * move from `host_permissions` into `permissions` (deduped), which is
 * where MV2 expects them. Only applied when the manifest parses as a
 * JSON object; otherwise the main pipeline surfaces the parse error.
 */
function normalizeFirefoxManifestEntry(entries: CrxEntry[]): void {
    try {
        const entry = findManifestEntry(entries);
        if (!entry) return;
        const text = new TextDecoder("utf-8").decode(entry.data);
        let parsedJson: unknown;
        try {
            parsedJson = JSON.parse(text);
        } catch {
            return;
        }
        if (!isPlainRecord(parsedJson)) return;
        const manifest = parsedJson;
        const background = isPlainRecord(manifest.background) ? manifest.background : undefined;
        const scripts = background?.scripts;
        const isMv3WithScripts =
            manifest.manifest_version === 3 &&
            Array.isArray(scripts) &&
            scripts.length > 0 &&
            !(background?.service_worker);
        if (!isMv3WithScripts) return;

        manifest.manifest_version = 2;
        const hostPermissions = Array.isArray(manifest.host_permissions)
            ? manifest.host_permissions.filter(
                  (value): value is string => typeof value === "string"
              )
            : [];
        if (hostPermissions.length > 0) {
            const existingPermissions = Array.isArray(manifest.permissions)
                ? manifest.permissions.filter(
                      (value): value is string => typeof value === "string"
                  )
                : [];
            const seen = new Set<string>();
            const union: string[] = [];
            for (const permission of [...existingPermissions, ...hostPermissions]) {
                if (!seen.has(permission)) {
                    seen.add(permission);
                    union.push(permission);
                }
            }
            manifest.permissions = union;
            delete manifest.host_permissions;
        }
        if (background && "service_worker" in background && !background.service_worker) {
            delete background.service_worker;
        }
        entry.data = new TextEncoder().encode(JSON.stringify(manifest, null, 2));
    } catch {
        // Normalization is best-effort; the main pipeline reports errors.
    }
}

function sanitizeGeckoIdentity(candidate: unknown): string | null {
    if (typeof candidate !== "string") return null;
    const trimmed = candidate.trim();
    if (trimmed === "") return null;
    if (trimmed.length > 128) return null;
    if (trimmed.includes(":")) return null;
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) return null;
    return trimmed;
}

function geckoIdFromSettings(rawSettings: unknown): unknown {
    if (!isPlainRecord(rawSettings)) return undefined;
    const gecko = isPlainRecord(rawSettings.gecko) ? rawSettings.gecko : undefined;
    return gecko?.id;
}

function resolveFirefoxIdentity(
    manifest: { [key: string]: unknown },
    pkg: FetchExtensionPackageResult,
    parsed: ParsedStoreInput
): string {
    const candidates: unknown[] = [
        geckoIdFromSettings(manifest.browser_specific_settings),
        geckoIdFromSettings(manifest.applications),
        pkg.addonId,
        parsed.id
    ];
    for (const candidate of candidates) {
        const sanitized = sanitizeGeckoIdentity(candidate);
        if (sanitized !== null) return sanitized;
    }
    // Spec fallback: pkg addon id, then the parsed reference, whatever
    // its sanitized shape (saveExtension still rejects ids with ":").
    if (typeof pkg.addonId === "string" && pkg.addonId.trim() !== "") return pkg.addonId;
    return parsed.id;
}

// ---------------------------------------------------------------------------
// Install pipeline (shared by all stores)
// ---------------------------------------------------------------------------

export interface ExtensionStoreBackend {
    getExtension(id: string): Promise<InstalledExtension | null>;
    saveExtension(ext: InstalledExtension, files: Map<string, Blob>): Promise<void>;
    setExtensionEnabled?(id: string, enabled: boolean): Promise<unknown>;
}

export interface InstallFromStoreDeps {
    fetchImpl?: typeof fetch;
    serverBaseUrl?: string | null;
    chromeVersion?: string;
    maxBytes?: number;
    inflate?: InflateFn;
    now?: () => number;
    store?: ExtensionStoreBackend;
}

export interface InstallFromStoreResult {
    id: string;
    name: string;
    version: string;
    updated: boolean;
    fileCount: number;
    warnings: string[];
    kind: ExtensionStoreKind;
}

/**
 * Install (or update) an extension from the Chrome Web Store, Microsoft
 * Edge Add-ons, or Firefox AMO into the local extension store, reusing
 * the unpacked-extension pipeline (`readUnpackedFiles` with raised caps,
 * manifest parse, referenced-file validation).
 *
 * Identity: chrome/edge extensions are stored under their 32-char store
 * ID (never a manifest-`key`-derived ID). Firefox extensions are stored
 * under their Gecko add-on ID (`browser_specific_settings.gecko.id`,
 * else `applications.gecko.id`, else the AMO-resolved add-on id, else
 * the parsed slug/id), sanitized for use as a store key.
 */
export async function installExtensionFromStore(
    input: unknown,
    deps?: InstallFromStoreDeps
): Promise<InstallFromStoreResult> {
    const parsed = parseStoreInput(input);
    if (parsed === null) {
        throw new ExtensionError(
            "invalid-manifest",
            "Paste a Chrome Web Store or Edge Add-ons link, a Firefox Add-ons link, or an extension ID."
        );
    }

    const pkg = await fetchExtensionPackage(parsed, {
        fetchImpl: deps?.fetchImpl,
        serverBaseUrl: deps?.serverBaseUrl,
        chromeVersion: deps?.chromeVersion,
        maxBytes: deps?.maxBytes
    });
    const entries = await unzipExtensionPackage(pkg.bytes, { inflate: deps?.inflate });

    if (parsed.kind === "firefox") {
        normalizeFirefoxManifestEntry(entries);
    }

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

    const id =
        parsed.kind === "firefox"
            ? resolveFirefoxIdentity(
                  manifest as unknown as { [key: string]: unknown },
                  pkg,
                  parsed
              )
            : parsed.id;

    const store: ExtensionStoreBackend = deps?.store ?? {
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
        warnings,
        kind: parsed.kind
    };
}
