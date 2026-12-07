import type { FastifyStaticOptions } from "@fastify/static";
import { relative, sep } from "node:path";

// Astro/Vite's default emitted names end in an eight-character base64url hash.
// Do not infer immutability from an extension, query string, or /_astro/ alone:
// public runtime/config/font files and HTML must remain deploy-revalidation-safe.
const hashedAstroAsset = /^_astro\/(?:[^/]+\/)*[^/]+\.[A-Za-z0-9_-]{8}\.(?:js|mjs|css|avif|gif|ico|jpe?g|png|svg|webp|woff2?|ttf|otf|eot|wasm)$/;

export function clientStaticOptions(root: string): FastifyStaticOptions {
    return {
        root,
        // Supply our own policy without removing ETag/Last-Modified validators.
        cacheControl: false,
        // No preCompressed lookup until the build emits fresh sidecars; otherwise
        // every compressed request does extra missing-file lookups before fallback.
        setHeaders(reply, filePath) {
            // Classify the file actually served (including index resolution), not
            // the raw URL, so a missing chunk/error cannot gain immutable caching.
            const assetPath = relative(root, filePath).split(sep).join("/");
            const cacheableStatus = reply.statusCode === 200 || reply.statusCode === 206 || reply.statusCode === 304;
            if (!reply.hasHeader("cache-control")) {
                reply.header("cache-control", cacheableStatus && hashedAstroAsset.test(assetPath)
                    ? "public, max-age=31536000, immutable"
                    : "public, max-age=0, must-revalidate");
            }

            // @fastify/compress adds Vary only when it compresses. Identity/HEAD/
            // 304 responses need the same cache key, preserving any existing Vary.
            const vary = reply.getHeader("vary");
            const fields = (Array.isArray(vary) ? vary.join(",") : String(vary ?? ""))
                .split(",").map((field) => field.trim()).filter(Boolean);
            if (!fields.some((field) => field === "*" || field.toLowerCase() === "accept-encoding")) {
                reply.header("vary", [...fields, "accept-encoding"].join(", "));
            }
        }
    };
}
