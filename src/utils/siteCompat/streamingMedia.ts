/**
 * Streaming-media compatibility policy for proxied tabs.
 *
 * Pure helpers only: no DOM, no network, no storage, no imports from
 * shared Nebula modules. Wiring into the workspace iframe creation
 * (src/utils/browserWorkspace.ts) and the host page headers
 * (server/server.ts) is a separate patch (see the diagnosis report
 * that accompanies this module); nothing here is auto-applied.
 *
 * Verified background (pinned Scramjet 2.1.0 + transports):
 *
 * - The proxied-tab <iframe> is created with no `allow` attribute at
 *   all (browserWorkspace.ts sets only title/referrerPolicy/
 *   allowFullscreen). The proxied document is same-origin with the
 *   host page, so Chromium/Firefox defaults (`encrypted-media`,
 *   `autoplay`, `picture-in-picture` default to `self`) currently
 *   permit EME/MSE in the frame, and the host page sends NO
 *   Permissions-Policy header (@fastify/helmet 13 / helmet 8 has no
 *   permissions-policy middleware; server/server.ts configures only
 *   COOP/COEP/CSP-off). The explicit grants below are therefore
 *   defense-in-depth, not a proven unblock: they pin the delegation
 *   so a future host Permissions-Policy (CDN-injected header, helmet
 *   change), a cross-origin embed, or a browser default change
 *   cannot silently revoke `encrypted-media`/`autoplay` inside
 *   proxied tabs. Effective policy in a frame is the intersection
 *   of the parent document policy and the iframe `allow` delegation,
 *   so both sides are spelled out here.
 * - This module does NOT and cannot fix Widevine license-server
 *   origin allowlists or egress-IP/device checks (see report).
 *
 * Grant scope is `'self'` / `(self)` throughout: the proxied
 * document's real origin is the Superfission host origin, so a
 * provider-origin grant (e.g. `encrypted-media https://www.netflix.com`)
 * would never match any frame this browser creates.
 */

/** Features the streaming iframe `allow` value covers, in output order. */
export const STREAMING_IFRAME_FEATURES = [
    "encrypted-media",
    "autoplay",
    "fullscreen",
    "picture-in-picture",
    "camera",
    "microphone",
    "geolocation"
] as const;

export type StreamingIframeFeature = (typeof STREAMING_IFRAME_FEATURES)[number];

export type StreamingFeatureState = "allow" | "ask" | "block";

/**
 * Features granted `'self'` even with no recorded state. These are
 * the media-playback features (EME, autoplay delegation, fullscreen,
 * picture-in-picture) whose delegation never prompts the user — the
 * browser permission prompt for camera/microphone/geolocation is a
 * separate Permissions API prompt and is unaffected by an allow
 * grant. Camera/microphone/geolocation are only emitted when a
 * state is recorded, mirroring siteCompat/github.ts.
 */
const DEFAULT_SELF_FEATURES: ReadonlySet<string> = new Set([
    "encrypted-media",
    "autoplay",
    "fullscreen",
    "picture-in-picture"
]);

const FEATURE_SET: ReadonlySet<string> = new Set(STREAMING_IFRAME_FEATURES);

function stateOf(
    states: Partial<Record<string, StreamingFeatureState>> | null | undefined,
    feature: string
): StreamingFeatureState | null {
    const value = states?.[feature];
    return value === "allow" || value === "ask" || value === "block" ? value : null;
}

/**
 * Compute the iframe `allow` attribute for a proxied streaming tab
 * from per-feature states (e.g. resolved sitePermissions). `"allow"`
 * and `"ask"` map to `'self'` (the browser prompt behaviour for
 * camera/microphone/geolocation is unchanged); `"block"` maps to
 * `'none'`. With no recorded state, the default-self media features
 * are emitted and camera/microphone/geolocation are omitted. Pure.
 */
export function streamingIframeAllow(
    states?: Partial<Record<string, StreamingFeatureState>> | null
): string {
    const parts: string[] = [];
    for (const feature of STREAMING_IFRAME_FEATURES) {
        const state = stateOf(states, feature);
        if (state === "block") {
            parts.push(`${feature} 'none'`);
        } else if (state === "allow" || state === "ask") {
            parts.push(`${feature} 'self'`);
        } else if (DEFAULT_SELF_FEATURES.has(feature)) {
            parts.push(`${feature} 'self'`);
        }
    }
    return parts.join("; ");
}

/**
 * Ready-to-assign `allow` value for the proxied-tab iframe with no
 * recorded per-site states: the media features pinned to `'self'`.
 * Equivalent to `streamingIframeAllow(null)`.
 */
export const STREAMING_IFRAME_ALLOW: string = streamingIframeAllow(null);

/**
 * Merge an existing iframe `allow` value with the streaming grants:
 * directives for streaming features are replaced by the computed
 * grant (canonical feature order first); all other directives are
 * preserved verbatim (trimmed) in their original order, duplicates
 * of a streaming feature in the old value are dropped, and empty
 * directives are discarded. Non-string input is treated as empty.
 * Pure.
 */
export function mergeIframeAllow(
    existing: unknown,
    states?: Partial<Record<string, StreamingFeatureState>> | null
): string {
    const preserved: string[] = [];
    if (typeof existing === "string") {
        for (const raw of existing.split(";")) {
            const directive = raw.trim();
            if (!directive) continue;
            const feature = directive.split(/\s+/, 1)[0]?.toLowerCase() ?? "";
            if (FEATURE_SET.has(feature)) continue;
            preserved.push(directive);
        }
    }
    const grants = streamingIframeAllow(states);
    return grants ? [grants, ...preserved].join("; ") : preserved.join("; ");
}

/**
 * Build the host-page `Permissions-Policy` header value that keeps
 * the media features above delegable to same-origin proxied frames.
 * Emits only the streaming features: default-self features always,
 * camera/microphone/geolocation only when a state is recorded;
 * `"block"` emits `feature=()` (deny everywhere, including the top
 * document). Unknown features/states are ignored. Pure.
 *
 * Note for the server wiring patch: @fastify/helmet (helmet 8) has
 * no permissionsPolicy option — do not pass one to it; set this
 * value with a Fastify `onRequest` hook / `reply.header(...)`
 * instead (see report patch spec for server/server.ts).
 */
export function buildHostPermissionsPolicy(
    states?: Partial<Record<string, StreamingFeatureState>> | null
): string {
    const parts: string[] = [];
    for (const feature of STREAMING_IFRAME_FEATURES) {
        const state = stateOf(states, feature);
        if (state === "block") {
            parts.push(`${feature}=()`);
        } else if (state === "allow" || state === "ask") {
            parts.push(`${feature}=(self)`);
        } else if (DEFAULT_SELF_FEATURES.has(feature)) {
            parts.push(`${feature}=(self)`);
        }
    }
    return parts.join(", ");
}
