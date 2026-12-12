import type { FastifyReply, FastifyRequest } from "fastify";

export const CWS_CRX_MAX_BYTES = 200 * 1024 * 1024;

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const DEFAULT_CHROME_VERSION = "131.0.6778.86";
const USER_AGENT =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const AMO_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{1,99}$/;
const AMO_GUID_PATTERN = /^\{[0-9a-fA-F-]{36}\}$/;
const AMO_EMAIL_FORBIDDEN_PATTERN = /[\s/\\\u0000-\u001f\u007f]/;

export function isValidChromeExtensionId(id: unknown): id is string {
    return typeof id === "string" && EXTENSION_ID_PATTERN.test(id.trim().toLowerCase());
}

export function isValidAmoSlugOrId(value: unknown): boolean {
    if (typeof value !== "string") return false;
    const trimmed = value.trim();
    if (!trimmed) return false;
    if (AMO_SLUG_PATTERN.test(trimmed) || AMO_GUID_PATTERN.test(trimmed)) return true;
    return (
        trimmed.length <= 254 && trimmed.includes("@") && !AMO_EMAIL_FORBIDDEN_PATTERN.test(trimmed)
    );
}

export function buildCwsUpstreamUrl(id: string, chromeVersion = DEFAULT_CHROME_VERSION): string {
    const params = new URLSearchParams();
    params.set("response", "redirect");
    params.set("prodversion", chromeVersion);
    params.set("acceptformat", "crx3");
    params.set("x", `id=${id}&installsource=ondemand&uc`);
    return `https://clients2.google.com/service/update2/crx?${params.toString()}`;
}

export function buildEdgeCwsUpstreamUrl(
    id: string,
    chromeVersion = DEFAULT_CHROME_VERSION,
): string {
    const params = new URLSearchParams();
    params.set("response", "redirect");
    params.set("prodversion", chromeVersion);
    params.set("acceptformat", "crx3");
    params.set("x", `id=${id}&installsource=ondemand&uc`);
    return `https://edge.microsoft.com/extensionwebstorebase/v1/crx?${params.toString()}`;
}

export type CwsFetchResult =
    | { ok: true; bytes: Uint8Array }
    | { ok: false; status: number; error: string };

export interface FetchUpstreamPackageMessages {
    networkError?: string;
    httpError?: string | ((status: number) => string);
    emptyError?: string;
    invalidMagicError?: string;
    tooLargeError?: string;
}

export interface FetchUpstreamPackageOpts {
    maxBytes?: number;
    timeoutMs?: number;
    requiredMagic?: "Cr24" | "PK";
    messages?: FetchUpstreamPackageMessages;
}

function hasRequiredMagic(bytes: Uint8Array, requiredMagic: "Cr24" | "PK"): boolean {
    if (requiredMagic === "PK") {
        // ZIP local-file (50 4B 03 04) and empty-archive (50 4B 05 06) signatures
        // both start with the two-byte "PK" prefix checked here.
        return bytes.byteLength >= 2 && bytes[0] === 0x50 && bytes[1] === 0x4b;
    }
    return (
        bytes.byteLength >= 4 &&
        bytes[0] === 0x43 && // C
        bytes[1] === 0x72 && // r
        bytes[2] === 0x32 && // 2
        bytes[3] === 0x34 // 4
    );
}

/**
 * Try each URL in order until one returns an ok response whose body fits
 * maxBytes and has the required magic. Oversize is terminal (413 returned
 * immediately); HTTP, network, empty, and magic failures fall through to
 * the next URL. If every URL fails, the last HTTP status wins when any
 * attempt reached upstream, otherwise the last failure is reported.
 */
export async function fetchUpstreamPackage(
    urls: string[],
    fetchImpl: typeof fetch = fetch,
    opts?: FetchUpstreamPackageOpts,
): Promise<CwsFetchResult> {
    const maxBytes = opts?.maxBytes ?? CWS_CRX_MAX_BYTES;
    const timeoutMs = opts?.timeoutMs ?? 20000;
    const requiredMagic = opts?.requiredMagic ?? "Cr24";
    const messages = opts?.messages ?? {};
    const networkError = messages.networkError ?? "Could not reach the store";
    const httpErrorFor = (status: number): string => {
        if (typeof messages.httpError === "function") return messages.httpError(status);
        if (typeof messages.httpError === "string") {
            return messages.httpError.includes("{status}")
                ? messages.httpError.replace("{status}", String(status))
                : messages.httpError;
        }
        return `Chrome Web Store returned ${status}`;
    };
    const emptyError = messages.emptyError ?? "Empty response from the store";
    const invalidMagicError =
        messages.invalidMagicError ??
        (requiredMagic === "PK"
            ? "Downloaded package is not a ZIP file"
            : "Downloaded package is not a CRX file");
    const tooLargeError = messages.tooLargeError ?? "Extension package is too large";

    let lastHttpStatus: number | null = null;
    let lastFailure: Extract<CwsFetchResult, { ok: false }> | null = null;

    for (const url of urls) {
        let response: Response;
        try {
            response = await fetchImpl(url, {
                redirect: "follow",
                headers: {
                    "user-agent": USER_AGENT,
                    accept: "application/octet-stream",
                },
                signal: AbortSignal.timeout(timeoutMs),
            });
        } catch {
            lastFailure = { ok: false, status: 502, error: networkError };
            continue;
        }

        if (!response.ok) {
            lastHttpStatus = response.status;
            lastFailure = { ok: false, status: 502, error: httpErrorFor(response.status) };
            continue;
        }

        let bytes = new Uint8Array(0);
        let oversized = false;
        try {
            const reader = response.body?.getReader?.();
            if (reader) {
                const chunks: Uint8Array[] = [];
                let total = 0;
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!value || value.byteLength === 0) continue;
                    total += value.byteLength;
                    if (total > maxBytes) {
                        oversized = true;
                        try {
                            await reader.cancel();
                        } catch {
                            // Cancellation is best-effort; the size result is already decided.
                        }
                        break;
                    }
                    chunks.push(value);
                }
                if (!oversized) {
                    bytes = new Uint8Array(total);
                    let offset = 0;
                    for (const chunk of chunks) {
                        bytes.set(chunk, offset);
                        offset += chunk.byteLength;
                    }
                }
            } else {
                const buffer = await response.arrayBuffer();
                if (buffer.byteLength > maxBytes) {
                    oversized = true;
                } else {
                    bytes = new Uint8Array(buffer);
                }
            }
        } catch {
            lastFailure = { ok: false, status: 502, error: networkError };
            continue;
        }

        if (oversized) {
            return { ok: false, status: 413, error: tooLargeError };
        }

        if (bytes.byteLength === 0) {
            lastFailure = { ok: false, status: 502, error: emptyError };
            continue;
        }

        if (!hasRequiredMagic(bytes, requiredMagic)) {
            lastFailure = { ok: false, status: 502, error: invalidMagicError };
            continue;
        }

        return { ok: true, bytes };
    }

    if (lastHttpStatus !== null) {
        return { ok: false, status: 502, error: httpErrorFor(lastHttpStatus) };
    }
    if (lastFailure) {
        return lastFailure;
    }
    return { ok: false, status: 502, error: networkError };
}

export async function fetchCwsCrx(
    id: unknown,
    fetchImpl: typeof fetch = fetch,
    opts?: { maxBytes?: number; chromeVersion?: string; timeoutMs?: number },
): Promise<CwsFetchResult> {
    if (!isValidChromeExtensionId(id)) {
        return { ok: false, status: 400, error: "Invalid Chrome Web Store extension ID" };
    }

    const normalizedId = id.trim().toLowerCase();
    const maxBytes = opts?.maxBytes ?? CWS_CRX_MAX_BYTES;

    return fetchUpstreamPackage(
        [buildCwsUpstreamUrl(normalizedId, opts?.chromeVersion)],
        fetchImpl,
        {
            maxBytes,
            timeoutMs: opts?.timeoutMs,
            requiredMagic: "Cr24",
            messages: {
                networkError: "Could not reach the Chrome Web Store",
                emptyError: "Empty response from the Chrome Web Store",
            },
        },
    );
}

export async function fetchEdgeCrx(
    id: unknown,
    fetchImpl: typeof fetch = fetch,
    opts?: { maxBytes?: number; chromeVersion?: string; timeoutMs?: number },
): Promise<CwsFetchResult> {
    if (!isValidChromeExtensionId(id)) {
        return { ok: false, status: 400, error: "Invalid Chrome Web Store extension ID" };
    }

    const normalizedId = id.trim().toLowerCase();

    return fetchUpstreamPackage(
        [
            buildEdgeCwsUpstreamUrl(normalizedId, opts?.chromeVersion),
            buildCwsUpstreamUrl(normalizedId, opts?.chromeVersion),
        ],
        fetchImpl,
        {
            maxBytes: opts?.maxBytes,
            timeoutMs: opts?.timeoutMs,
            requiredMagic: "Cr24",
        },
    );
}

export interface AmoResolution {
    downloadUrl: string;
    addonId?: string;
    slug?: string;
    version?: string;
}

function pickString(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value === "string" && value.length > 0) return value;
    }
    return undefined;
}

function isTrustedAmoDownloadUrl(value: unknown): value is string {
    if (typeof value !== "string" || value.length === 0) return false;
    try {
        const url = new URL(value);
        if (url.protocol !== "https:") return false;
        const hostname = url.hostname.toLowerCase();
        return (
            hostname === "addons.mozilla.org" ||
            hostname.endsWith(".mozilla.org") ||
            hostname.endsWith(".amazonaws.com")
        );
    } catch {
        return false;
    }
}

export async function resolveAmoDownloadUrl(
    slugOrId: string,
    fetchImpl: typeof fetch = fetch,
    opts?: { timeoutMs?: number },
): Promise<AmoResolution> {
    const subject = typeof slugOrId === "string" ? slugOrId.trim() : "";

    try {
        if (!subject) {
            throw new Error("Could not resolve that Firefox add-on on AMO");
        }

        const response = await fetchImpl(
            `https://addons.mozilla.org/api/v5/addons/addon/${encodeURIComponent(subject)}/`,
            {
                headers: {
                    "user-agent": USER_AGENT,
                    accept: "application/json",
                },
                signal: AbortSignal.timeout(opts?.timeoutMs ?? 20000),
            },
        );

        if (!response?.ok) {
            throw new Error("Could not resolve that Firefox add-on on AMO");
        }

        let json: any;
        try {
            json = await response.json();
        } catch {
            throw new Error("Could not resolve that Firefox add-on on AMO");
        }

        if (!json || typeof json !== "object") {
            throw new Error("Could not resolve that Firefox add-on on AMO");
        }

        const fileUrl = json.current_version?.file?.url;
        if (typeof fileUrl !== "string" || fileUrl.length === 0) {
            throw new Error("Could not resolve that Firefox add-on on AMO");
        }
        if (!isTrustedAmoDownloadUrl(fileUrl)) {
            throw new Error("Untrusted AMO download URL");
        }

        const resolution: AmoResolution = { downloadUrl: fileUrl };
        const addonId = pickString(json.guid, json.id);
        if (addonId) resolution.addonId = addonId;
        const slug = pickString(json.slug);
        if (slug) resolution.slug = slug;
        const version = pickString(json.current_version?.version);
        if (version) resolution.version = version;
        return resolution;
    } catch (err) {
        if (AMO_SLUG_PATTERN.test(subject)) {
            return {
                downloadUrl: `https://addons.mozilla.org/firefox/downloads/latest/${encodeURIComponent(subject)}/latest.xpi`,
                slug: subject,
            };
        }
        if (err instanceof Error && err.message === "Untrusted AMO download URL") {
            throw err;
        }
        throw new Error("Could not resolve that Firefox add-on on AMO");
    }
}

export async function fetchFirefoxXpi(
    slugOrId: unknown,
    fetchImpl: typeof fetch = fetch,
    opts?: { maxBytes?: number; timeoutMs?: number },
): Promise<CwsFetchResult & { addonId?: string; version?: string; slug?: string }> {
    if (!isValidAmoSlugOrId(slugOrId)) {
        return { ok: false, status: 400, error: "Invalid Firefox add-on slug or ID" };
    }

    const subject = (slugOrId as string).trim();

    let resolution: AmoResolution;
    try {
        resolution = await resolveAmoDownloadUrl(subject, fetchImpl, {
            timeoutMs: opts?.timeoutMs,
        });
    } catch {
        return { ok: false, status: 502, error: "Could not resolve that Firefox add-on on AMO" };
    }

    const result = await fetchUpstreamPackage([resolution.downloadUrl], fetchImpl, {
        maxBytes: opts?.maxBytes,
        timeoutMs: opts?.timeoutMs,
        requiredMagic: "PK",
        messages: {
            httpError: (status: number) => `Mozilla Add-ons returned ${status}`,
            invalidMagicError: "Downloaded package is not a ZIP file",
        },
    });

    if (!result.ok) {
        return result;
    }

    const success: CwsFetchResult & { addonId?: string; version?: string; slug?: string } = {
        ok: true,
        bytes: (result as Extract<CwsFetchResult, { ok: true }>).bytes,
    };
    if (resolution.addonId) success.addonId = resolution.addonId;
    if (resolution.version) success.version = resolution.version;
    if (resolution.slug) success.slug = resolution.slug;
    return success;
}

function sanitizeAmoHeaderValue(value: string | undefined): string | undefined {
    if (typeof value !== "string" || value.length === 0) return undefined;
    const sliced = value.slice(0, 128);
    if (sliced.length === 0 || !/^[^\r\n]*$/.test(sliced)) return undefined;
    return sliced;
}

export function cwsCrxHandler(fetchImpl: typeof fetch = fetch) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
        const query = request.query as { id?: unknown; source?: unknown } | undefined;
        const result =
            query?.source === "edge"
                ? await fetchEdgeCrx(query?.id, fetchImpl)
                : await fetchCwsCrx(query?.id, fetchImpl);

        if (result.ok) {
            let r = reply.code(200) ?? reply;
            r = r.header("content-type", "application/octet-stream") ?? r;
            r = r.header("cache-control", "no-store") ?? r;
            r = r.header("content-length", String(result.bytes.byteLength)) ?? r;
            return r.send(Buffer.from(result.bytes));
        } else {
            // The project tsconfig is non-strict, where else-branch narrowing of
            // this discriminated union does not apply; name the failure case.
            const failure = result as Extract<CwsFetchResult, { ok: false }>;
            let r = reply.code(failure.status) ?? reply;
            r = r.header("cache-control", "no-store") ?? r;
            return r.send({ error: failure.error });
        }
    };
}

export function amoXpiHandler(fetchImpl: typeof fetch = fetch) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
        const query = request.query as { slug?: unknown } | undefined;
        const result = await fetchFirefoxXpi(query?.slug, fetchImpl);

        if (result.ok) {
            let r = reply.code(200) ?? reply;
            r = r.header("content-type", "application/octet-stream") ?? r;
            r = r.header("cache-control", "no-store") ?? r;
            r = r.header("content-length", String(result.bytes.byteLength)) ?? r;
            const addonId = sanitizeAmoHeaderValue(result.addonId);
            if (addonId) {
                r = r.header("x-amox-addon-id", addonId) ?? r;
            }
            const version = sanitizeAmoHeaderValue(result.version);
            if (version) {
                r = r.header("x-amox-version", version) ?? r;
            }
            return r.send(Buffer.from(result.bytes));
        } else {
            const failure = result as Extract<CwsFetchResult, { ok: false }>;
            let r = reply.code(failure.status) ?? reply;
            r = r.header("cache-control", "no-store") ?? r;
            return r.send({ error: failure.error });
        }
    };
}
