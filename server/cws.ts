import type { FastifyReply, FastifyRequest } from "fastify";

export const CWS_CRX_MAX_BYTES = 200 * 1024 * 1024;

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/;
const DEFAULT_CHROME_VERSION = "131.0.6778.86";
const USER_AGENT =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function isValidChromeExtensionId(id: unknown): id is string {
    return typeof id === "string" && EXTENSION_ID_PATTERN.test(id.trim().toLowerCase());
}

export function buildCwsUpstreamUrl(id: string, chromeVersion = DEFAULT_CHROME_VERSION): string {
    const params = new URLSearchParams();
    params.set("response", "redirect");
    params.set("prodversion", chromeVersion);
    params.set("acceptformat", "crx3");
    params.set("x", `id=${id}&installsource=ondemand&uc`);
    return `https://clients2.google.com/service/update2/crx?${params.toString()}`;
}

export type CwsFetchResult =
    | { ok: true; bytes: Uint8Array }
    | { ok: false; status: number; error: string };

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

    let response: Response;
    try {
        response = await fetchImpl(buildCwsUpstreamUrl(normalizedId, opts?.chromeVersion), {
            redirect: "follow",
            headers: {
                "user-agent": USER_AGENT,
                accept: "application/octet-stream",
            },
            signal: AbortSignal.timeout(opts?.timeoutMs ?? 20000),
        });
    } catch {
        return { ok: false, status: 502, error: "Could not reach the Chrome Web Store" };
    }

    if (!response.ok) {
        return { ok: false, status: 502, error: `Chrome Web Store returned ${response.status}` };
    }

    let bytes: Uint8Array;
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
                    try {
                        await reader.cancel();
                    } catch {
                        // Cancellation is best-effort; the size result is already decided.
                    }
                    return { ok: false, status: 413, error: "Extension package is too large" };
                }
                chunks.push(value);
            }
            bytes = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
                bytes.set(chunk, offset);
                offset += chunk.byteLength;
            }
        } else {
            const buffer = await response.arrayBuffer();
            if (buffer.byteLength > maxBytes) {
                return { ok: false, status: 413, error: "Extension package is too large" };
            }
            bytes = new Uint8Array(buffer);
        }
    } catch {
        return { ok: false, status: 502, error: "Could not reach the Chrome Web Store" };
    }

    if (bytes.byteLength === 0) {
        return { ok: false, status: 502, error: "Empty response from the Chrome Web Store" };
    }

    const isCrx =
        bytes.byteLength >= 4 &&
        bytes[0] === 0x43 && // C
        bytes[1] === 0x72 && // r
        bytes[2] === 0x32 && // 2
        bytes[3] === 0x34; // 4
    if (!isCrx) {
        return { ok: false, status: 502, error: "Downloaded package is not a CRX file" };
    }

    return { ok: true, bytes };
}

export function cwsCrxHandler(fetchImpl: typeof fetch = fetch) {
    return async (request: FastifyRequest, reply: FastifyReply) => {
        const query = request.query as { id?: unknown } | undefined;
        const result = await fetchCwsCrx(query?.id, fetchImpl);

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
