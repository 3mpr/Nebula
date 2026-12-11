// User-Agent override for proxied pages.
//
// Two layers, matching what sites actually observe:
//  1. HTTP layer: a Scramjet fetch.request tap rewrites the User-Agent
//     header on every proxied request (RawHeaders are [name, value] pairs
//     handed to the Bare transport, so this is not a forbidden header).
//  2. JS layer: init.pre/init.post taps define navigator.userAgent (plus
//     appVersion/platform/vendor/userAgentData hints derived from the
//     string) on the frame window before/after Scramjet hooks the realm,
//     so page scripts see the same value the server received.
//
// The override is stored in SettingsVals.proxy.userAgent (free-text in
// sf://settings misc). Blank means "use the browser default" — no taps
// rewrite anything and no navigator properties are touched.

type RawHeader = [string, string];

interface FrameLike {
    element?: { contentWindow?: Window | null } | null;
    hooks?: {
        fetch?: { request?: unknown };
        init?: { pre?: unknown; post?: unknown };
    };
}

interface ControllerLike {
    frames?: FrameLike[];
    createFrame?: (...args: never[]) => FrameLike;
    [key: string]: unknown;
}

const MESSAGE_TYPE = "superfission-user-agent";
const CUSTOM_EVENT = "superfission-user-agent-updated";
const UA_PLUGIN_NAME = "superfission-user-agent";
const PATCH_FLAG = "__superfissionUserAgentPatched";

let currentUserAgent = "";
let attachedController: ControllerLike | null = null;
const hookedFrames = new WeakSet<object>();

export function sanitizeUserAgent(value: unknown): string {
    if (typeof value !== "string") return "";
    return value
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 512);
}

export function getProxyUserAgent(): string {
    return currentUserAgent;
}

export interface UserAgentHints {
    appVersion: string;
    platform: string;
    vendor: string;
    userAgentData: {
        brands: Array<{ brand: string; version: string }>;
        mobile: boolean;
        platform: string;
        getHighEntropyValues: (keys?: string[]) => Promise<Record<string, unknown>>;
        toJSON: () => { brands: Array<{ brand: string; version: string }>; mobile: boolean; platform: string };
    } | undefined;
}

export function userAgentHints(ua: string): UserAgentHints {
    const appVersion = ua.startsWith("Mozilla/") ? ua.slice("Mozilla/".length) : ua;
    let platform = "Linux x86_64";
    if (/Windows NT/.test(ua)) platform = "Win32";
    else if (/Android/.test(ua)) platform = "Linux armv8l";
    else if (/iPhone|iPad|iPod/.test(ua)) platform = /iPad/.test(ua) ? "iPad" : "iPhone";
    else if (/Macintosh|Mac OS X/.test(ua)) platform = "MacIntel";
    else if (/CrOS/.test(ua)) platform = "CrOS x86_64";

    const isFirefox = /Firefox\//.test(ua);
    const isSafariOnly = /Safari\//.test(ua) && !/Chrom(e|ium)\//.test(ua);
    const vendor = isFirefox ? "" : isSafariOnly ? "Apple Computer, Inc." : "Google Inc.";

    let userAgentData: UserAgentHints["userAgentData"];
    const chromeMajor = /Chrom(?:e|ium)\/(\d+)/.exec(ua)?.[1] ?? /Edg\/(\d+)/.exec(ua)?.[1];
    if (chromeMajor) {
        const isEdge = /Edg\//.test(ua);
        const brands = isEdge
            ? [
                { brand: "Chromium", version: chromeMajor },
                { brand: "Microsoft Edge", version: chromeMajor },
                { brand: "Not-A.Brand", version: "99" },
            ]
            : [
                { brand: "Chromium", version: chromeMajor },
                { brand: "Google Chrome", version: chromeMajor },
                { brand: "Not-A.Brand", version: "99" },
            ];
        const mobile = /Mobile|Android.*Mobile|iPhone|iPod/.test(ua);
        const dataPlatform = /Windows NT/.test(ua)
            ? "Windows"
            : /Android/.test(ua)
                ? "Android"
                : /iPhone|iPad|iPod/.test(ua)
                    ? "iOS"
                    : /Macintosh|Mac OS X/.test(ua)
                        ? "macOS"
                        : /CrOS/.test(ua)
                            ? "Chrome OS"
                            : "Linux";
        userAgentData = {
            brands,
            mobile,
            platform: dataPlatform,
            getHighEntropyValues: async (keys?: string[]) => {
                const all: Record<string, unknown> = {
                    brands,
                    mobile,
                    platform: dataPlatform,
                    platformVersion: "",
                    architecture: "",
                    model: "",
                    bitness: "64",
                    uaFullVersion: `${chromeMajor}.0.0.0`,
                    fullVersionList: brands.map((brand) => ({ ...brand, version: `${chromeMajor}.0.0.0` })),
                };
                if (!Array.isArray(keys) || keys.length === 0) return all;
                return Object.fromEntries(keys.filter((key) => key in all).map((key) => [key, all[key]]));
            },
            toJSON: () => ({ brands, mobile, platform: dataPlatform }),
        };
    }

    return { appVersion, platform, vendor, userAgentData };
}

function applyNavigatorOverride(win: Window | null | undefined): void {
    const ua = currentUserAgent;
    if (!ua || !win) return;
    try {
        const nav = win.navigator;
        if (!nav) return;
        const hints = userAgentHints(ua);
        try { Object.defineProperty(nav, "userAgent", { value: ua, configurable: true }); } catch {}
        try { Object.defineProperty(nav, "appVersion", { value: hints.appVersion, configurable: true }); } catch {}
        try { Object.defineProperty(nav, "platform", { value: hints.platform, configurable: true }); } catch {}
        try { Object.defineProperty(nav, "vendor", { value: hints.vendor, configurable: true }); } catch {}
        try { Object.defineProperty(nav, "userAgentData", { value: hints.userAgentData, configurable: true }); } catch {}
    } catch {}
}

// Registers a callback on a Scramjet TapInstance hook entry. The pinned
// Scramjet build's Tap.tap simply pushes {callback, plugin, order} into
// hook.tap.callbacks[hook.key]; we replicate that registration (and
// feature-detect the shape) because Tap itself is not part of the
// controller's public exports.
function tapHook(hook: unknown, callback: (context: never, props: never) => void): boolean {
    try {
        const entry = hook as { tap?: { callbacks?: Record<string, unknown[]> }; key?: unknown } | null;
        if (!entry || typeof entry.key !== "string" || !entry.tap || typeof entry.tap !== "object") return false;
        const callbacks = (entry.tap.callbacks ??= {});
        const list = (callbacks[entry.key] ??= []);
        list.push({
            callback,
            plugin: { name: UA_PLUGIN_NAME, tapOrder: {} },
            order: {},
        });
        return true;
    } catch {
        return false;
    }
}

function hookFrame(frame: FrameLike | null | undefined): void {
    if (!frame || typeof frame !== "object" || hookedFrames.has(frame)) return;
    hookedFrames.add(frame);
    tapHook(frame.hooks?.fetch?.request, ((_context: never, props: { init?: { headers?: RawHeader[] } }) => {
        const ua = currentUserAgent;
        if (!ua) return;
        try {
            const init = props?.init;
            if (!init) return;
            const existing = Array.isArray(init.headers) ? init.headers : [];
            init.headers = [
                ...existing.filter(([name]) => typeof name !== "string" || name.toLowerCase() !== "user-agent"),
                ["User-Agent", ua],
            ];
        } catch {}
    }) as never);
    const applyFromContext = (context: { window?: Window }) => {
        if (context?.window) applyNavigatorOverride(context.window);
    };
    tapHook(frame.hooks?.init?.pre, applyFromContext as never);
    tapHook(frame.hooks?.init?.post, applyFromContext as never);
}

function applyToExistingFrames(): void {
    const frames = attachedController?.frames;
    if (!Array.isArray(frames)) return;
    for (const frame of frames) {
        hookFrame(frame);
        try { applyNavigatorOverride(frame?.element?.contentWindow); } catch {}
    }
}

function setCurrentUserAgent(ua: string, broadcast: boolean): void {
    currentUserAgent = ua;
    applyToExistingFrames();
    try {
        window.dispatchEvent(new CustomEvent(CUSTOM_EVENT, { detail: { userAgent: ua } }));
    } catch {}
    if (broadcast) {
        try {
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({ type: MESSAGE_TYPE, userAgent: ua }, window.location.origin);
            }
        } catch {}
    }
}

async function loadStoredUserAgent(): Promise<string> {
    try {
        const [{ defaultStore }, { SettingsVals }] = await Promise.all([
            import("./storage"),
            import("./values"),
        ]);
        const stored = await defaultStore.getVal(SettingsVals.proxy.userAgent);
        return sanitizeUserAgent(stored ?? "");
    } catch {
        return "";
    }
}

export async function saveProxyUserAgent(value: string): Promise<string | null> {
    const cleaned = sanitizeUserAgent(value);
    if (cleaned && cleaned.length < 10) {
        throw new Error("That does not look like a user-agent string. Paste a full browser user-agent, or clear the field to use your browser default.");
    }
    const [{ defaultStore }, { SettingsVals }] = await Promise.all([
        import("./storage"),
        import("./values"),
    ]);
    // Apply live first: a storage failure (private mode, quota) must not
    // stop the override from taking effect for this session. The error is
    // rethrown afterwards so the settings UI can report it honestly.
    setCurrentUserAgent(cleaned, true);
    if (cleaned) await defaultStore.setVal(SettingsVals.proxy.userAgent, cleaned);
    else await defaultStore.removeVal(SettingsVals.proxy.userAgent);
    return cleaned || null;
}

export async function installProxyUserAgent(controller: unknown): Promise<void> {
    try {
        if (!controller || typeof controller !== "object") return;
        const ctrl = controller as ControllerLike;
        attachedController = ctrl;

        const stored = await loadStoredUserAgent();
        if (stored) currentUserAgent = stored;

        // Patch createFrame so every future proxied frame gets the hooks.
        if (!ctrl[PATCH_FLAG] && typeof ctrl.createFrame === "function") {
            const original = ctrl.createFrame.bind(ctrl) as (...args: unknown[]) => FrameLike;
            ctrl[PATCH_FLAG] = true;
            ctrl.createFrame = ((...args: unknown[]) => {
                const frame = original(...(args as never[]));
                try { hookFrame(frame); } catch {}
                return frame;
            }) as never;
        }

        // Frames that already exist: tap their fetch hook for future
        // requests and apply the navigator override right away.
        applyToExistingFrames();

        // Live updates from the settings page (a nested first-party frame
        // in the misc settings route) arrive by postMessage.
        try {
            window.addEventListener("message", (event) => {
                try {
                    if (event.origin !== window.location.origin) return;
                    const data = event.data as { type?: unknown; userAgent?: unknown } | null;
                    if (!data || data.type !== MESSAGE_TYPE || typeof data.userAgent !== "string") return;
                    setCurrentUserAgent(sanitizeUserAgent(data.userAgent), false);
                } catch {}
            });
        } catch {}
    } catch {
        // The override is optional; never break Loader init.
    }
}
