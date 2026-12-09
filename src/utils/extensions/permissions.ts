import { parseMatchPattern } from "./matchPattern";
import { splitPermissions } from "./mv2/permissions";
import type { InstalledExtension } from "./types";

/**
 * Host access is conferred only by host permissions: the manifest's
 * `host_permissions`, any runtime-granted host patterns
 * (`grantedHostPatterns` on the installed extension), and — for MV2
 * manifests whose `permissions` array still carries host patterns —
 * the host-like entries split out of `permissions`. Content-script
 * `matches` never confer host access.
 *
 * Host access is origin-only: a host pattern grants access to its
 * scheme + host + port regardless of the pattern's path.
 */

const ALL_URLS = "<all_urls>";

const PERMITTED_SCHEMES: ReadonlySet<string> = new Set([
    "http",
    "https",
    "file",
    "ftp",
    "chrome-extension",
    "ws",
    "wss"
]);

const DEFAULT_PORTS: Record<string, string> = {
    http: "80",
    https: "443",
    ftp: "21",
    ws: "80",
    wss: "443"
};

const PERMISSION_LABELS: ReadonlyMap<string, string> = new Map<string, string>([
    ["storage", "Access local storage"],
    ["tabs", "Access browser tabs"],
    ["scripting", "Inject scripts into pages"],
    ["alarms", "Schedule alarms"],
    ["notifications", "Show notifications"],
    ["cookies", "Read cookies"],
    ["webRequest", "Observe network requests"],
    ["webRequestBlocking", "Block network requests"],
    ["declarativeNetRequest", "Modify network requests"],
    ["declarativeNetRequestWithHostAccess", "Modify network requests with host access"],
    ["activeTab", "Act on the current tab"],
    ["sidePanel", "Open a side panel"],
    ["offscreen", "Use offscreen documents"],
    ["contextMenus", "Add context menu items"],
    ["downloads", "Access downloads"],
    ["history", "Access browsing history"],
    ["bookmarks", "Access bookmarks"],
    ["identity", "Access identity information"],
    ["desktopCapture", "Capture the screen"],
    ["nativeMessaging", "Communicate with native applications"],
    ["audioCapture", "Capture audio"],
    ["videoCapture", "Capture video"],
    ["geolocation", "Access your location"],
    ["clipboardRead", "Read the clipboard"],
    ["clipboardWrite", "Write to the clipboard"],
    ["webNavigation", "Observe navigation"]
]);

type ManifestLike = Record<string, any>;

/** The installed extension plus its runtime-granted host patterns. */
type ExtWithGranted = InstalledExtension & {
    grantedHostPatterns?: string[];
};

function isRecord(value: unknown): value is Record<string, any> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves the manifest for an installed extension. Also tolerates a
 * bare manifest being passed directly (a manifest-shaped object with
 * no `manifest` wrapper), which some callers attempt.
 */
function manifestOf(ext: unknown): ManifestLike {
    if (!isRecord(ext)) {
        return {};
    }
    if (isRecord(ext.manifest)) {
        return ext.manifest;
    }
    if (
        "permissions" in ext ||
        "host_permissions" in ext ||
        "optional_permissions" in ext ||
        "optional_host_permissions" in ext ||
        "manifest_version" in ext
    ) {
        return ext;
    }
    return {};
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === "string")
        : [];
}

function grantedHostPatternsOf(ext: unknown): string[] {
    if (!isRecord(ext)) {
        return [];
    }
    const fromExt = stringArray(
        (ext as ExtWithGranted).grantedHostPatterns
    );
    const fromManifest = stringArray(manifestOf(ext).grantedHostPatterns);
    return [...fromExt, ...fromManifest];
}

function isMv2(ext: unknown, manifest: ManifestLike): boolean {
    if (Number(manifest.manifest_version) === 2) {
        return true;
    }
    if (isRecord(ext)) {
        return (
            Number(ext.manifestVersion) === 2 ||
            Number(ext.manifest_version) === 2
        );
    }
    return false;
}

export function hostPatternsFor(ext: InstalledExtension): string[] {
    try {
        if (!isRecord(ext)) {
            return [];
        }
        const manifest = manifestOf(ext);
        const patterns: string[] = [];
        const seen = new Set<string>();
        const push = (pattern: string): void => {
            if (!seen.has(pattern)) {
                seen.add(pattern);
                patterns.push(pattern);
            }
        };
        for (const pattern of stringArray(manifest.host_permissions)) {
            push(pattern);
        }
        for (const pattern of grantedHostPatternsOf(ext)) {
            push(pattern);
        }
        // MV2 fallback: before normalization, host patterns were
        // declared inside `permissions`.
        if (isMv2(ext, manifest)) {
            const { hosts } = splitPermissions(
                stringArray(manifest.permissions)
            );
            for (const pattern of hosts) {
                push(pattern);
            }
        }
        return patterns;
    } catch {
        return [];
    }
}

function splitParsedHostAndPort(
    rawHost: string
): { hostPart: string; port: string | null } | null {
    const validPort = (raw: string): string | null =>
        raw === "*" || /^\d+$/.test(raw) ? raw : null;
    if (rawHost.startsWith("[")) {
        const close = rawHost.indexOf("]");
        if (close === -1) {
            return null;
        }
        const hostPart = rawHost.slice(0, close + 1);
        const rest = rawHost.slice(close + 1);
        if (rest === "") {
            return { hostPart, port: null };
        }
        if (!rest.startsWith(":")) {
            return null;
        }
        const port = validPort(rest.slice(1));
        return port === null ? null : { hostPart, port };
    }
    const colon = rawHost.indexOf(":");
    if (colon === -1) {
        return { hostPart: rawHost, port: null };
    }
    if (rawHost.indexOf(":", colon + 1) !== -1) {
        return null;
    }
    const port = validPort(rawHost.slice(colon + 1));
    return port === null
        ? null
        : { hostPart: rawHost.slice(0, colon), port };
}

function normalizeUrlHostname(hostname: string): string {
    let host = hostname.toLowerCase();
    while (host.endsWith(".")) {
        host = host.slice(0, -1);
    }
    return host;
}

/**
 * Tests whether `url` shares an origin (scheme + host + port) granted
 * by the match pattern `pattern`, ignoring the pattern's path.
 * Implemented on top of parseMatchPattern by comparing the parsed
 * scheme/host/port fields. Invalid patterns and URLs do not match;
 * never throws.
 */
export function matchesOriginOnly(pattern: string, url: string): boolean {
    try {
        if (
            typeof pattern !== "string" ||
            typeof url !== "string" ||
            pattern.length === 0 ||
            url.length === 0
        ) {
            return false;
        }
        let parsedUrl: URL;
        try {
            parsedUrl = new URL(url);
        } catch {
            return false;
        }
        const urlScheme = parsedUrl.protocol.slice(0, -1).toLowerCase();
        if (!urlScheme) {
            return false;
        }
        if (pattern === ALL_URLS) {
            return PERMITTED_SCHEMES.has(urlScheme);
        }
        const parsed = parseMatchPattern(pattern);
        if (parsed === null) {
            return false;
        }
        if (parsed.scheme === "*") {
            if (urlScheme !== "http" && urlScheme !== "https") {
                return false;
            }
        } else if (parsed.scheme !== urlScheme) {
            return false;
        }
        // The file scheme has no host origin; host/port are ignored.
        if (parsed.scheme === "file") {
            return true;
        }
        const split = splitParsedHostAndPort(parsed.host);
        if (split === null) {
            return false;
        }
        const { hostPart, port } = split;
        if (port !== null && port !== "*") {
            const effectivePort =
                parsedUrl.port || DEFAULT_PORTS[urlScheme] || "";
            if (effectivePort !== port) {
                return false;
            }
        }
        const urlHost = normalizeUrlHostname(parsedUrl.hostname);
        if (hostPart === "*" || hostPart === ALL_URLS) {
            return urlHost.length > 0;
        }
        if (hostPart.startsWith("*.")) {
            const suffix = hostPart.slice(2);
            return urlHost === suffix || urlHost.endsWith(`.${suffix}`);
        }
        return urlHost === hostPart;
    } catch {
        return false;
    }
}

export function permissionLabels(ext: InstalledExtension): string[] {
    try {
        if (!isRecord(ext)) {
            return [];
        }
        const manifest = manifestOf(ext);
        const mv2 = isMv2(ext, manifest);

        let apiPermissions = stringArray(manifest.permissions);
        let optionalApi = stringArray(manifest.optional_permissions);
        let optionalHostsFromPermissions: string[] = [];
        if (mv2) {
            const split = splitPermissions(apiPermissions);
            apiPermissions = split.api;
            const splitOptional = splitPermissions(optionalApi);
            optionalApi = splitOptional.api;
            optionalHostsFromPermissions = splitOptional.hosts;
        }
        const optionalHostPatterns = [
            ...optionalHostsFromPermissions,
            ...stringArray(manifest.optional_host_permissions)
        ];

        const labels: string[] = [];
        const seenKeys = new Set<string>();
        const seenLabels = new Set<string>();
        const push = (key: string, label: string): void => {
            if (seenKeys.has(key) || seenLabels.has(label)) {
                return;
            }
            seenKeys.add(key);
            seenLabels.add(label);
            labels.push(label);
        };

        for (const permission of apiPermissions) {
            push(
                `api:${permission}`,
                PERMISSION_LABELS.get(permission) ?? permission
            );
        }
        for (const pattern of hostPatternsFor(ext)) {
            push(`host:${pattern}`, pattern);
        }
        for (const permission of optionalApi) {
            push(
                `api:${permission}`,
                `${PERMISSION_LABELS.get(permission) ?? permission} (optional)`
            );
        }
        for (const pattern of optionalHostPatterns) {
            push(`host:${pattern}`, `${pattern} (optional)`);
        }
        return labels;
    } catch {
        return [];
    }
}

export function extensionHostAccess(ext: InstalledExtension, url: string): boolean {
    try {
        return hostPatternsFor(ext).some((pattern) =>
            matchesOriginOnly(pattern, url)
        );
    } catch {
        return false;
    }
}
