import type { ExtensionManifest, InstalledExtension, StorageAreaName } from "./types";
import {
    getExtensionFile,
    getExtensionFileText,
    listExtensionFiles,
    listExtensions
} from "./store";
import * as storeModule from "./store";
import { clearStorage, getStorage, removeStorage, setStorage } from "./storageAreas";
import * as storageAreasModule from "./storageAreas";
import { matchPattern } from "./matchPattern";
import * as permissionsModule from "./permissions";
import * as localesModule from "./locales";
import * as alarmsModule from "./alarms";
import * as contentShimModule from "./contentShim";
import { startBackgroundWorker } from "./backgroundWorker";
import { startBackgroundPage } from "./mv2/backgroundPage";
import { contentScriptUrlMatches } from "./mv2/matchGlobs";
import { PortRegistry } from "./mv2/ports";
import {
    EXT_MESSAGE_NS,
    extMessageResponse,
    isExtMessage,
    makeExtMessage,
    type ExtMessage
} from "./messaging";

export interface ExtensionHostCallbacks {
    queryTabs(info: any): Promise<any[]>;
    createTab(props: any): Promise<any>;
    updateTab(id: number, props: any): Promise<any>;
    removeTab(id: number): Promise<void | boolean>;
    openPopup(extId: string): void;
    executeInTab?(tabId: number, code: string, frameId?: number): Promise<unknown>;
    insertCssInTab?(tabId: number, cssTexts: string[], frameId?: number, origin?: string): Promise<void>;
    removeCssInTab?(tabId: number, cssTexts: string[], frameId?: number): Promise<void>;
    sendMessageToTab?(tabId: number, message: any, frameId?: number, extId?: string): Promise<any>;
    connectToTab?(tabId: number, name?: string, frameId?: number): Promise<any>;
    onError?(extId: string, message: string): void;
    openOptionsPage?(extId: string): void;
    confirmPermissions?(
        extId: string,
        permissions: string[],
        hostPatterns: string[]
    ): Promise<boolean>;
    uiLocale?: string;
}

type AnyRecord = Record<string, any>;

interface NormalizedExtension {
    id: string;
    record: InstalledExtension;
    manifest: ExtensionManifest;
    manifestVersion: number;
    backgroundScripts: string[];
    enabled: boolean;
}

interface PortSide {
    side: "client" | "server";
    extId: string;
    peerId: string;
    name: string;
    // Content-shim-local port id from the port-connect payload; content
    // port-message payloads carry it as `localPortId` (their `portId` field
    // holds the peer/destination id), so it resolves the source port.
    localPortId?: string;
}

interface ActionTabOverride {
    title?: string;
    popup?: string;
    badgeText?: string;
    badgeColor?: string;
    badgeTextColor?: string;
    iconPath?: any;
}

interface ExtActionState {
    title?: string;
    popup?: string;
    badgeText?: string;
    badgeColor?: string;
    badgeTextColor?: string;
    iconPath?: any;
    enabled: boolean;
    enabledTabs: Set<number>;
    disabledTabs: Set<number>;
    shownTabs: Set<number>;
    perTab: Map<number, ActionTabOverride>;
}

interface RegisteredExtFrame {
    extId: string;
    win: any;
    kind: "tab" | "popup" | "options";
    tabId?: number;
    post?: (msg: any) => void;
}

export interface ExtMessageSenderHint {
    tabId?: number;
    url?: string;
    frameId?: number;
    tab?: any;
    id?: string;
}

export interface HandleExtMessageOptions {
    fallbackExtId?: string;
    senderHint?: ExtMessageSenderHint;
    fromRegisteredFrame?: boolean;
    fromContentScript?: boolean;
    tabId?: number;
    url?: string;
    frameId?: number;
}

interface InternalMessageOptions {
    senderHint?: any;
    fromContentScript?: boolean;
    fromRegisteredFrame?: boolean;
}

const MAX_RESOURCE_BYTES = 20 * 1024 * 1024;
const WORKER_START_TIMEOUT_MS = 20000;
const RUNTIME_MESSAGE_TIMEOUT_MS = 10000;

function isHostPatternValue(value: string): boolean {
    const trimmed = String(value ?? "").trim();
    return trimmed.includes("://") || trimmed === "<all_urls>";
}

function dedupeStrings(values: Iterable<string>): string[] {
    return [...new Set([...values].map((value) => String(value)).filter((value) => value.length > 0))];
}

/** Envelope fields that should never be forwarded as payload data. */
const ENVELOPE_KEYS = new Set([
    "kind",
    "type",
    "messageType",
    "action",
    "method",
    "op",
    "operation",
    "extId",
    "extensionId",
    "area",
    "storageArea",
    "keys",
    "key",
    "items",
    "payload",
    "data",
    "params",
    "request",
    "requestId",
    "sender",
    "tabId",
    "source"
]);

const STORAGE_AREAS = new Set<StorageAreaName>(["local", "sync", "session"]);

function asRecord(value: any): AnyRecord {
    return value && typeof value === "object" ? (value as AnyRecord) : {};
}

function firstString(...values: any[]): string {
    for (const value of values) {
        if (typeof value === "string" && value.length > 0) return value;
        if (typeof value === "number" && Number.isFinite(value)) return String(value);
    }
    return "";
}

function toStringArray(value: any): string[] {
    if (Array.isArray(value)) return value.map((entry) => String(entry));
    if (typeof value === "string" && value.length > 0) return [value];
    return [];
}

function stripEnvelope(obj: AnyRecord): AnyRecord {
    const out: AnyRecord = {};
    for (const key of Object.keys(obj)) {
        if (!ENVELOPE_KEYS.has(key)) out[key] = obj[key];
    }
    return out;
}

function errorText(error: any): string {
    try {
        return error instanceof Error ? error.message : String(error);
    } catch {
        return "Unknown error";
    }
}

function normalizeExtension(record: any): NormalizedExtension | null {
    if (!record || typeof record !== "object") return null;
    const rawId =
        record.id ??
        record.extensionId ??
        record.extId ??
        record.manifest?.id ??
        record.manifest?.extensionId;
    if (rawId === undefined || rawId === null || String(rawId).length === 0) return null;
    const manifestCandidate = record.manifest ?? record.data?.manifest ?? record;
    const manifest = (
        manifestCandidate && typeof manifestCandidate === "object" ? manifestCandidate : {}
    ) as ExtensionManifest;
    const enabledRaw = record.enabled ?? record.isEnabled ?? manifest.enabled;
    const manifestVersionRaw =
        (manifest as AnyRecord).manifest_version ?? record.manifestVersion ?? 3;
    const manifestVersion = Number(manifestVersionRaw) === 2 ? 2 : 3;
    const backgroundScripts =
        manifestVersion === 2
            ? toStringArray(asRecord((manifest as AnyRecord).background).scripts)
            : [];
    return {
        id: String(rawId),
        record: record as InstalledExtension,
        manifest,
        manifestVersion,
        backgroundScripts,
        enabled: enabledRaw === undefined ? true : !(enabledRaw === false || enabledRaw === "false")
    };
}

function stopWorkerHandle(handle: any): void {
    if (!handle) return;
    const attempts: Array<() => void> = [];
    if (typeof handle === "function") attempts.push(() => handle());
    for (const name of ["terminate", "dispose", "stop", "destroy", "close"]) {
        if (typeof handle[name] === "function") attempts.push(() => handle[name]());
    }
    for (const attempt of attempts) {
        try {
            attempt();
        } catch {
            // Termination is best-effort; a broken worker must not block shutdown.
        }
    }
}

/**
 * Coordinates enabled MV3 extensions: runs their background service workers,
 * injects content scripts into frames, and routes messages coming from
 * content scripts / background workers to storage, tabs, the action popup,
 * or another worker.
 */
export class ExtensionHost {
    private readonly callbacks: ExtensionHostCallbacks;
    private readonly workers = new Map<string, any>();
    private readonly extensions = new Map<string, NormalizedExtension>();
    // Content-script runtime.sendMessage requests awaiting a worker response,
    // keyed by the envelope id posted to the worker.
    private readonly pendingRuntime = new Map<
        string,
        { ok: (value?: any) => void; err: (error: any) => void; timer: any; extId?: string }
    >();
    private disposed = false;
    private alarmScheduler: any = null;
    private readonly workerStarts = new Map<string, Promise<any>>();
    private readonly workerGenerations = new Map<string, number>();
    private readonly resourcesCache = new Map<
        string,
        { key: string; resources: Record<string, string>; urls: string[] }
    >();
    private readonly actionStates = new Map<string, ExtActionState>();
    private readonly registeredScripts = new Map<string, Map<string, AnyRecord>>();
    private readonly sessionAccessLevels = new Map<string, string>();
    private readonly extFrames = new Map<any, RegisteredExtFrame>();
    private readonly appliedPromises = new WeakMap<Document, Promise<void>>();
    private readonly injectedRuleKeys = new WeakMap<Document, Set<string>>();
    private readonly warnedMissingByDoc = new WeakMap<Document, Set<string>>();
    private localesModulePromise: Promise<any> | null = null;
    // Extensions whose content scripts were injected into each document;
    // used to validate message senders (see handleExtMessage).
    private readonly appliedExtsByDoc = new WeakMap<Document, Set<string>>();
    // MV2 long-lived ports: the registry owns pair creation/lookup; portSides
    // mirrors which end (content "client" / background "server") each port id
    // belongs to so messages can be delivered in the right direction.
    private readonly portRegistry: any = (() => {
        try {
            return new (PortRegistry as any)();
        } catch {
            return null;
        }
    })();
    private readonly portSides = new Map<string, PortSide>();

    constructor(callbacks: ExtensionHostCallbacks) {
        this.callbacks = callbacks;
    }

    async start(): Promise<void> {
        this.disposed = false;
        const extensions = await this.loadExtensions();
        // Start the scheduler only after the registry is populated: its
        // immediate tick must be able to resolve extensions and wake
        // workers via ensureWorker.
        this.startAlarmScheduler();
        const enabled = extensions.filter((extension) => extension.enabled);
        await Promise.allSettled(
            enabled.map((extension) => this.startWorkerWithTimeout(extension))
        );
    }

    private startAlarmScheduler(): void {
        try {
            if (this.alarmScheduler && typeof this.alarmScheduler.stop === "function") {
                this.alarmScheduler.stop();
            }
        } catch {
            // ignore
        }
        this.alarmScheduler = null;
        const SchedulerCtor: any = (alarmsModule as any).AlarmScheduler;
        if (typeof SchedulerCtor !== "function") return;
        try {
            this.alarmScheduler = new SchedulerCtor((extId: string, alarm: any) => {
                void this.deliverAlarm(extId, alarm);
            });
            if (typeof this.alarmScheduler.start === "function") this.alarmScheduler.start();
        } catch (error) {
            console.error(`[extensions] Failed to start alarm scheduler: ${errorText(error)}`);
            this.alarmScheduler = null;
        }
    }

    private async startWorkerWithTimeout(extension: NormalizedExtension): Promise<any> {
        let timer: any = null;
        const timeout = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(
                () => reject(new Error(`timed out after ${WORKER_START_TIMEOUT_MS}ms`)),
                WORKER_START_TIMEOUT_MS
            );
        });
        try {
            return await Promise.race([this.startWorkerFor(extension), timeout]);
        } catch (error) {
            const message = `Failed to start background worker for ${extension.id}: ${errorText(error)}`;
            console.error(`[extensions] ${message}`);
            this.recordExtensionError(extension.id, message);
            // Invalidate any late-completing start so its handle cannot be
            // installed after the timeout has already been reported.
            this.stopWorker(extension.id);
            return null;
        } finally {
            try {
                if (timer) clearTimeout(timer);
            } catch {
                // ignore
            }
        }
    }

    async reload(extId: string): Promise<void> {
        if (this.disposed || !extId) return;
        // Keep the old extensions map in place until the fresh list has
        // loaded (loadExtensions swaps atomically), so sender gates never
        // observe a half-empty registry during the startup window.
        const extensions = await this.loadExtensions();
        const extension =
            extensions.find((entry) => entry.id === extId) ?? this.extensions.get(extId);
        this.revokeResources(extId);
        this.stopWorker(extId);
        if (!extension || !extension.enabled) {
            this.extensions.delete(extId);
            this.actionStates.delete(extId);
            this.registeredScripts.delete(extId);
            this.sessionAccessLevels.delete(extId);
            void this.clearAlarmsForExt(extId);
            return;
        }
        this.extensions.set(extId, extension);
        try {
            await this.startWorkerFor(extension, true);
        } catch (error) {
            console.error(
                `[extensions] Failed to restart background worker for ${extId}: ${errorText(error)}`
            );
        }
    }

    /** Stop a worker, purge its alarms/state, and drop it from the registry. */
    async clearExtension(extId: string): Promise<void> {
        if (!extId) return;
        this.stopWorker(extId);
        this.revokeResources(extId);
        this.actionStates.delete(extId);
        this.registeredScripts.delete(extId);
        this.sessionAccessLevels.delete(extId);
        for (const [win, frame] of Array.from(this.extFrames.entries())) {
            if (frame.extId === extId) this.extFrames.delete(win);
        }
        this.extensions.delete(extId);
        await this.clearAlarmsForExt(extId);
    }

    async applyContentScripts(tab: {
        url: string;
        frameWindow?: Window | null;
        frameDocument?: Document | null;
        subFrames?: Array<any>;
        documents?: Array<any>;
    }): Promise<void> {
        const frames = this.collectContentFrames(tab);
        if (frames.length === 0) return;
        const topDoc = frames[0].doc as Document;
        const inflight = this.appliedPromises.get(topDoc);
        if (inflight) return inflight;
        const run = this.applyContentScriptsInternal(frames);
        this.appliedPromises.set(topDoc, run);
        try {
            await run;
        } finally {
            if (this.appliedPromises.get(topDoc) === run) {
                this.appliedPromises.delete(topDoc);
            }
        }
    }

    private collectContentFrames(tab: any): Array<{
        doc: Document;
        url: string;
        window: any;
        isTop: boolean;
    }> {
        const frames: Array<{ doc: Document; url: string; window: any; isTop: boolean }> = [];
        const seen = new Set<any>();
        const pushFrame = (docCandidate: any, winCandidate: any, urlCandidate: any, isTop: boolean) => {
            let doc: Document | null = null;
            try {
                doc = docCandidate ?? winCandidate?.document ?? null;
            } catch {
                doc = null;
            }
            if (!doc || seen.has(doc)) return;
            let url = firstString(urlCandidate);
            if (!url) {
                try {
                    url = firstString(doc.location?.href);
                } catch {
                    url = "";
                }
            }
            if (!url && winCandidate) {
                try {
                    url = firstString(winCandidate.location?.href);
                } catch {
                    url = "";
                }
            }
            seen.add(doc);
            frames.push({ doc, url, window: winCandidate ?? null, isTop });
        };

        let topDoc: any = null;
        try {
            topDoc = tab?.frameDocument ?? tab?.frameWindow?.document ?? null;
        } catch {
            topDoc = null;
        }
        pushFrame(topDoc, tab?.frameWindow ?? null, tab?.url, true);

        const extras: any[] = [
            ...(Array.isArray(tab?.subFrames) ? tab.subFrames : []),
            ...(Array.isArray(tab?.documents) ? tab.documents : [])
        ];
        for (const extra of extras) {
            if (!extra || typeof extra !== "object") continue;
            pushFrame(
                extra.document ?? extra.doc ?? extra.frameDocument ?? null,
                extra.window ?? extra.frameWindow ?? null,
                extra.url,
                Boolean(extra.isTop)
            );
        }
        // The top frame must stay first even if a documents list put it later.
        frames.sort((a, b) => Number(b.isTop) - Number(a.isTop));
        return frames;
    }

    private async applyContentScriptsInternal(
        frames: Array<{ doc: Document; url: string; window: any; isTop: boolean }>
    ): Promise<void> {
        if (this.extensions.size === 0) {
            await this.loadExtensions();
        }
        const topUrl = frames.find((frame) => frame.isTop)?.url ?? frames[0]?.url ?? "";
        for (const extension of this.extensions.values()) {
            if (!extension.enabled) continue;
            for (const frame of frames) {
                try {
                    await this.applyExtensionContentScripts(extension, frame, topUrl);
                } catch (error) {
                    console.error(
                        `[extensions] Failed to apply content scripts for ${extension.id}: ${errorText(error)}`
                    );
                }
            }
        }
    }

    async handleExtMessage(
        msg: any,
        reply: (r: any) => void,
        sourceDocument?: Document | null,
        opts?: HandleExtMessageOptions | ExtMessageSenderHint
    ): Promise<void> {
        const optsRecord = asRecord(opts as any);
        const directHint =
            optsRecord.tabId !== undefined ||
            optsRecord.url !== undefined ||
            optsRecord.frameId !== undefined
                ? (opts as ExtMessageSenderHint)
                : undefined;
        const senderHint: ExtMessageSenderHint | undefined =
            (optsRecord.senderHint as ExtMessageSenderHint | undefined) ?? directHint;
        const fallbackExtId = firstString(
            optsRecord.fallbackExtId,
            optsRecord.extId,
            senderHint?.id
        );
        const fromRegisteredFrame = Boolean(optsRecord.fromRegisteredFrame);
        const skipDocCheck = fromRegisteredFrame || Boolean(fallbackExtId);
        const fromContentScript =
            typeof optsRecord.fromContentScript === "boolean"
                ? Boolean(optsRecord.fromContentScript)
                : Boolean(sourceDocument) && !skipDocCheck;

        if (sourceDocument && !skipDocCheck) {
            const extId =
                typeof msg?.extId === "string" ? msg.extId : fallbackExtId || firstString(msg?.payload?.extId);
            const applied = this.appliedExtsByDoc.get(sourceDocument);
            if (!extId || !applied?.has(extId)) {
                try {
                    reply({
                        ns: EXT_MESSAGE_NS,
                        extId: extId || "unknown",
                        kind: typeof msg?.kind === "string" ? msg.kind : "runtime-message",
                        id: makeExtMessage(extId || "unknown", "runtime-message").id,
                        responseFor: typeof msg?.id === "string" ? msg.id : undefined,
                        ok: false,
                        error: "extension not applied to this document",
                    });
                } catch {
                    // reply channel may already be closed
                }
                return;
            }
        }
        await this.handleExtMessageInternal(
            msg,
            reply,
            fallbackExtId || undefined,
            senderHint,
            { senderHint, fromContentScript, fromRegisteredFrame }
        );
    }

    /**
     * Register a frame (tab/popup/options window) that extension code inside
     * it may message through. The registered extId is authoritative for
     * messages the workspace bridge forwards with `fromRegisteredFrame`.
     */
    registerExtFrame(
        extId: string,
        win: any,
        kind?: "tab" | "popup" | "options" | { kind?: string; tabId?: number },
        tabId?: number
    ): void {
        if (!extId || !win) return;
        let frameKind: "tab" | "popup" | "options" = "tab";
        let resolvedTabId = tabId;
        if (kind && typeof kind === "object") {
            frameKind =
                kind.kind === "popup" || kind.kind === "options" ? kind.kind : "tab";
            if (resolvedTabId === undefined) resolvedTabId = kind.tabId;
        } else if (kind === "popup" || kind === "options" || kind === "tab") {
            frameKind = kind;
        }
        const post =
            typeof win.post === "function" && typeof win.postMessage !== "function"
                ? (message: any) => win.post(message)
                : undefined;
        this.extFrames.set(win, {
            extId,
            win,
            kind: frameKind,
            ...(resolvedTabId !== undefined ? { tabId: resolvedTabId } : {}),
            ...(post ? { post } : {})
        });
    }

    /** Alias kept for bridge callers that register `{ post }` frame objects. */
    registerFrame(
        extId: string,
        frame: any,
        opts?: { kind?: "tab" | "popup" | "options"; tabId?: number }
    ): void {
        this.registerExtFrame(extId, frame, opts?.kind ?? "tab", opts?.tabId);
    }

    unregisterExtFrame(win: any): boolean {
        if (!win) return false;
        return this.extFrames.delete(win);
    }

    dispose(): void {
        this.disposed = true;
        for (const pending of this.pendingRuntime.values()) {
            try {
                if (pending.timer) clearTimeout(pending.timer);
            } catch {
                // ignore
            }
            try {
                pending.err(new Error("Extension host disposed"));
            } catch {
                // ignore
            }
        }
        this.pendingRuntime.clear();
        try {
            const registry: any = this.portRegistry;
            if (registry && typeof registry.clearExtension === "function") {
                for (const extId of Array.from(this.extensions.keys())) {
                    try {
                        registry.clearExtension(extId);
                    } catch {
                        // ignore
                    }
                }
            }
            for (const method of ["disconnectAll", "closeAll", "clear", "dispose"]) {
                if (registry && typeof registry[method] === "function") {
                    try {
                        registry[method]();
                    } catch {
                        // ignore
                    }
                    break;
                }
            }
        } catch {
            // ignore
        }
        this.portSides.clear();
        try {
            if (this.alarmScheduler && typeof this.alarmScheduler.stop === "function") {
                this.alarmScheduler.stop();
            }
        } catch {
            // ignore
        }
        this.alarmScheduler = null;
        for (const extId of Array.from(this.workers.keys())) {
            this.stopWorker(extId);
        }
        this.workers.clear();
        this.workerStarts.clear();
        for (const extId of Array.from(this.resourcesCache.keys())) {
            this.revokeResources(extId);
        }
        this.resourcesCache.clear();
        this.extFrames.clear();
        this.actionStates.clear();
        this.registeredScripts.clear();
        this.sessionAccessLevels.clear();
        for (const extId of Array.from(this.extensions.keys())) {
            this.workerGenerations.set(
                extId,
                (this.workerGenerations.get(extId) ?? 0) + 1
            );
        }
        this.extensions.clear();
    }

    // ---------------------------------------------------------------------------
    // Extension store / workers
    // ---------------------------------------------------------------------------

    private async loadExtensions(): Promise<NormalizedExtension[]> {
        let records: any;
        try {
            records = await (listExtensions as any)();
        } catch (error) {
            console.error(`[extensions] Failed to list extensions: ${errorText(error)}`);
            return Array.from(this.extensions.values());
        }
        const list: any[] = Array.isArray(records)
            ? records
            : Array.isArray(records?.extensions)
              ? records.extensions
              : Array.isArray(records?.items)
                ? records.items
                : [];
        // Build the replacement map first, then swap synchronously so no
        // await boundary ever exposes an empty registry.
        const next = new Map<string, NormalizedExtension>();
        for (const record of list) {
            const normalized = normalizeExtension(record);
            if (normalized) next.set(normalized.id, normalized);
        }
        this.extensions.clear();
        for (const [id, normalized] of next.entries()) {
            this.extensions.set(id, normalized);
        }
        return Array.from(this.extensions.values());
    }

    private bumpWorkerGeneration(extId: string): number {
        const next = (this.workerGenerations.get(extId) ?? 0) + 1;
        this.workerGenerations.set(extId, next);
        return next;
    }

    private workerGenerationCurrent(extId: string, generation: number): boolean {
        return !this.disposed && (this.workerGenerations.get(extId) ?? 0) === generation;
    }

    private stopWorker(extIdVar: string): void {
        const extId = extIdVar;
        this.bumpWorkerGeneration(extId);
        const handle = this.workers.get(extId);
        if (handle !== undefined) {
            this.workers.delete(extId);
            stopWorkerHandle(handle);
        }
        this.clearPortsForExt(extId);
    }

    private evictWorker(extId: string, handle?: any): void {
        const current = this.workers.get(extId);
        if (handle !== undefined && current !== handle) return;
        this.bumpWorkerGeneration(extId);
        if (current !== undefined) this.workers.delete(extId);
        this.clearPortsForExt(extId);
        for (const [id, pending] of Array.from(this.pendingRuntime.entries())) {
            if (pending.extId !== extId) continue;
            this.pendingRuntime.delete(id);
            try {
                if (pending.timer) clearTimeout(pending.timer);
            } catch {
                // ignore
            }
            try {
                pending.err(new Error("Receiving end does not exist."));
            } catch {
                // ignore
            }
        }
    }

    private attachWorkerDeathWatcher(extId: string, handle: any): void {
        if (!handle || (typeof handle !== "object" && typeof handle !== "function")) return;
        const onDead = (message?: any): void => {
            this.evictWorker(extId, handle);
            if (message !== undefined && message !== null && message !== "") {
                this.recordExtensionError(
                    extId,
                    typeof message === "string" ? message : errorText(message)
                );
            }
        };
        // Landed handles expose `onDead` as a callback property (invoked
        // with the death reason), not a registrar. Chain-wrap it rather
        // than calling it, so any starter-wired handler still runs.
        try {
            const previous = (handle as any).onDead;
            (handle as any).onDead = (message?: any) => {
                try {
                    if (typeof previous === "function") previous(message);
                } catch {
                    // ignore
                }
                onDead(message);
            };
        } catch {
            // read-only handles simply rely on post failures / starter onError
        }
    }

    private recordExtensionError(extId: string, message: string): void {
        if (!extId) return;
        try {
            const fn: any = (storeModule as any).recordExtensionError;
            if (typeof fn === "function") {
                const result = fn(extId, message);
                if (result && typeof result.catch === "function") result.catch(() => {});
            }
        } catch {
            // best effort persistence
        }
        try {
            this.callbacks.onError?.(extId, message);
        } catch {
            // ignore callback failures
        }
    }

    private clearExtensionError(extId: string): void {
        if (!extId) return;
        try {
            const fn: any = (storeModule as any).clearExtensionError;
            if (typeof fn === "function") {
                const result = fn(extId);
                if (result && typeof result.catch === "function") result.catch(() => {});
            }
        } catch {
            // best effort
        }
    }

    private setExtensionLifecycle(extId: string, version: string): void {
        if (!extId) return;
        try {
            const fn: any = (storeModule as any).setExtensionLifecycle;
            if (typeof fn === "function") {
                const result = fn(extId, version);
                if (result && typeof result.catch === "function") result.catch(() => {});
            }
        } catch {
            // best effort
        }
    }

    private persistGrantedPermissions(extId: string, perms: string[], hosts: string[]): void {
        const ext = this.extensions.get(extId);
        if (ext) {
            (ext.record as any).grantedPermissions = [...perms];
            (ext.record as any).grantedHostPatterns = [...hosts];
        }
        try {
            const fn: any = (storeModule as any).setGrantedPermissions;
            if (typeof fn === "function") {
                const result = fn(extId, [...perms], [...hosts]);
                if (result && typeof result.catch === "function") result.catch(() => {});
            }
        } catch {
            // best effort
        }
    }

    private uiLocale(): string {
        const raw = firstString((this.callbacks as any)?.uiLocale) || "en";
        return raw === "jp" ? "ja" : raw;
    }

    private async loadI18nCatalogs(extension: NormalizedExtension): Promise<any> {
        try {
            let loadFn: any =
                (localesModule as any).loadExtensionCatalogs ??
                (localesModule as any).default?.loadExtensionCatalogs;
            let mod: any = localesModule as any;
            if (typeof loadFn !== "function") {
                if (!this.localesModulePromise) {
                    this.localesModulePromise = (async () => {
                        try {
                            const spec: any = "./i18n";
                            return await import(/* @vite-ignore */ spec);
                        } catch {
                            return null;
                        }
                    })();
                }
                mod = await this.localesModulePromise;
                loadFn = mod?.loadExtensionCatalogs ?? mod?.default?.loadExtensionCatalogs;
            }
            if (typeof loadFn !== "function") return undefined;
            const extId = extension.id;
            const storeReader: any = mod?.readTextFromStore ?? mod?.default?.readTextFromStore;
            const readTextFromStore = async (a: any, b?: any): Promise<string | null> => {
                const path = typeof b === "string" ? b : a;
                if (typeof storeReader === "function") {
                    try {
                        const viaStore = await storeReader(extId, path);
                        if (typeof viaStore === "string" || viaStore === null) {
                            if (typeof viaStore === "string") return viaStore;
                        }
                    } catch {
                        // fall through to the direct store read
                    }
                }
                try {
                    return await getExtensionFileText(extId, String(path ?? ""));
                } catch {
                    return null;
                }
            };
            const defaultLocale = (extension.manifest as AnyRecord).default_locale;
            return await (loadFn as any)(
                readTextFromStore,
                typeof defaultLocale === "string" ? defaultLocale : undefined,
                this.uiLocale()
            );
        } catch {
            return undefined;
        }
    }

    private async getResourcesFor(
        extension: NormalizedExtension
    ): Promise<Record<string, string>> {
        const updatedAt = (extension.record as any)?.updatedAt;
        const key = `${extension.id}:${updatedAt ?? ""}`;
        const cached = this.resourcesCache.get(extension.id);
        if (cached && cached.key === key) return cached.resources;
        if (cached) this.revokeResources(extension.id);

        const resources: Record<string, string> = {};
        const urls: string[] = [];
        let total = 0;
        let files: string[] = [];
        try {
            const listed: any =
                typeof listExtensionFiles === "function"
                    ? await (listExtensionFiles as any)(extension.id)
                    : [];
            files = Array.isArray(listed) ? listed.map((value: any) => String(value)) : [];
        } catch {
            files = [];
        }
        const createUrl: any =
            typeof (globalThis as any).URL?.createObjectURL === "function"
                ? (globalThis as any).URL.createObjectURL.bind((globalThis as any).URL)
                : null;
        for (const path of files) {
            try {
                if (typeof getExtensionFile !== "function") break;
                const blob: any = await (getExtensionFile as any)(extension.id, path);
                if (!blob) continue;
                const size = typeof blob.size === "number" ? blob.size : 0;
                if (total + size > MAX_RESOURCE_BYTES) continue;
                if (!createUrl) continue;
                const url = createUrl(blob);
                if (typeof url !== "string" || !url) continue;
                resources[path] = url;
                urls.push(url);
                total += size;
            } catch {
                // skip unreadable/unaddressable files
            }
        }
        this.resourcesCache.set(extension.id, { key, resources, urls });
        return resources;
    }

    private revokeResources(extId: string): void {
        const cached = this.resourcesCache.get(extId);
        if (!cached) return;
        this.resourcesCache.delete(extId);
        const revoke: any =
            typeof (globalThis as any).URL?.revokeObjectURL === "function"
                ? (globalThis as any).URL.revokeObjectURL.bind((globalThis as any).URL)
                : null;
        if (!revoke) return;
        for (const url of cached.urls) {
            try {
                revoke(url);
            } catch {
                // best effort
            }
        }
    }

    private hasBackground(extension: NormalizedExtension): boolean {
        if (extension.manifestVersion === 2) {
            return extension.backgroundScripts.length > 0 || Boolean(firstString(asRecord(extension.manifest.background).page));
        }
        const background = asRecord(extension.manifest.background);
        return Boolean(
            firstString(
                background.service_worker,
                background.serviceWorker,
                (extension.manifest as AnyRecord).service_worker,
                (extension.manifest as AnyRecord).serviceWorker,
                (extension.manifest as AnyRecord).serviceWorkerPath
            )
        );
    }

    async ensureWorker(extId: string): Promise<any> {
        if (this.disposed || !extId) return null;
        const existing = this.workers.get(extId);
        if (existing) return existing;
        const inflight = this.workerStarts.get(extId);
        if (inflight) {
            try {
                return await inflight;
            } catch {
                return this.workers.get(extId) ?? null;
            }
        }
        const extension = this.extensions.get(extId);
        if (!extension?.enabled || !this.hasBackground(extension)) return null;
        return this.startWorkerFor(extension);
    }

    private async deliverAlarm(extId: string, alarm: any): Promise<void> {
        const alarmName = typeof alarm?.name === "string" ? alarm.name : "";
        try {
            let handle = this.workers.get(extId);
            if (!handle) handle = await this.ensureWorker(extId);
            if (!handle) {
                const message = `Failed to deliver alarm "${alarmName}": no background worker`;
                console.warn(`[extensions] ${message} for ${extId}`);
                this.recordExtensionError(extId, message);
                return;
            }
            const delivered = this.postToBackgroundHandle(handle, {
                ns: EXT_MESSAGE_NS,
                extId,
                kind: "alarm-event",
                payload: { alarm }
            });
            if (!delivered) {
                const message = `Failed to deliver alarm "${alarmName}": background worker rejected the message`;
                console.warn(`[extensions] ${message} for ${extId}`);
                this.recordExtensionError(extId, message);
            }
        } catch (error) {
            const message = `Failed to deliver alarm "${alarmName}": ${errorText(error)}`;
            console.warn(`[extensions] ${message} for ${extId}`);
            this.recordExtensionError(extId, message);
        }
    }

    private async clearAlarmsForExt(extId: string): Promise<void> {
        if (!extId) return;
        const mod: any = alarmsModule as any;
        try {
            const clearFor: any = mod.clearAlarmsFor ?? mod.clearAllAlarms ?? mod.clearAll;
            if (typeof clearFor === "function") {
                await clearFor(extId);
                return;
            }
            const getAll: any = mod.getAllAlarms ?? mod.getAll;
            const clearOne: any = mod.clearAlarm ?? mod.clear;
            if (typeof getAll === "function" && typeof clearOne === "function") {
                const alarms = await getAll(extId);
                const list = Array.isArray(alarms) ? alarms : [];
                for (const alarm of list) {
                    try {
                        await clearOne(extId, typeof alarm?.name === "string" ? alarm.name : "");
                    } catch {
                        // ignore individual failures
                    }
                }
            }
        } catch {
            // best effort purge
        }
    }

    private async fireRuntimeLifecycle(
        extension: NormalizedExtension,
        handle: any
    ): Promise<void> {
        const version = firstString(
            (extension.manifest as AnyRecord).version,
            (extension.record as any)?.version
        );
        const previous = (extension.record as any)?.lifecycleVersion;
        let name: "installed" | "startup";
        let details: AnyRecord | undefined;
        if (previous === undefined || previous === null || String(previous) === "") {
            name = "installed";
            details = { reason: "install" };
        } else if (String(previous) !== version) {
            name = "installed";
            details = { reason: "update", previousVersion: String(previous) };
        } else {
            name = "startup";
            details = undefined;
        }
        const payload: AnyRecord = { name };
        if (details !== undefined) payload.details = details;
        try {
            this.postToBackgroundHandle(handle, {
                ns: EXT_MESSAGE_NS,
                extId: extension.id,
                kind: "runtime-event",
                payload
            });
        } catch {
            // delivery is best-effort; lifecycle bookkeeping still advances
        }
        this.setExtensionLifecycle(extension.id, version);
        (extension.record as any).lifecycleVersion = version;
        this.clearExtensionError(extension.id);
    }

    private clearPortsForExt(extId: string): void {
        if (this.portSides.size === 0) return;
        let cleared = false;
        try {
            if (typeof this.portRegistry?.clearExtension === "function") {
                this.portRegistry.clearExtension(extId);
                cleared = true;
            }
        } catch {
            cleared = false;
        }
        for (const [portId, side] of Array.from(this.portSides.entries())) {
            if (side.extId !== extId) continue;
            if (!cleared) this.tryRegistryDisconnect(portId);
            this.portSides.delete(portId);
            this.portSides.delete(side.peerId);
        }
    }

    private tryRegistryDisconnect(portId: string): void {
        const registry: any = this.portRegistry;
        if (!registry || !portId) return;
        for (const method of ["disconnect", "close", "remove", "destroy"]) {
            if (typeof registry[method] === "function") {
                try {
                    registry[method](portId);
                } catch {
                    // ignore
                }
                return;
            }
        }
    }

    private async startWorkerFor(
        extension: NormalizedExtension,
        force = false
    ): Promise<any> {
        if (this.disposed) return null;
        if (!force) {
            const inflight = this.workerStarts.get(extension.id);
            if (inflight) return inflight;
        }
        const promise = this.startWorkerForInternal(extension);
        this.workerStarts.set(extension.id, promise);
        try {
            return await promise;
        } finally {
            if (this.workerStarts.get(extension.id) === promise) {
                this.workerStarts.delete(extension.id);
            }
        }
    }

    private async startWorkerForInternal(extension: NormalizedExtension): Promise<any> {
        if (this.disposed) return null;
        this.stopWorker(extension.id);
        const generation = this.workerGenerations.get(extension.id) ?? 0;

        const manifest = extension.manifest;
        const background = asRecord(manifest.background);
        const serviceWorkerPath = firstString(
            background.service_worker,
            background.serviceWorker,
            manifest.service_worker,
            manifest.serviceWorker,
            manifest.serviceWorkerPath
        );
        const backgroundPage = firstString(background.page);
        const isMv2Background =
            extension.manifestVersion === 2 &&
            (extension.backgroundScripts.length > 0 || Boolean(backgroundPage));
        if (!serviceWorkerPath && !isMv2Background) return null;

        const resources = await this.getResourcesFor(extension);
        const i18n = await this.loadI18nCatalogs(extension);
        const workerType = firstString(background.type) || undefined;
        let handleRef: any = null;
        const onError = (message: any): void => {
            const text = typeof message === "string" ? message : errorText(message);
            this.recordExtensionError(extension.id, text);
            if (handleRef && this.workers.get(extension.id) === handleRef) {
                this.evictWorker(extension.id, handleRef);
            }
        };

        let source: string | null = null;
        if (!isMv2Background && serviceWorkerPath) {
            try {
                source = await getExtensionFileText(extension.id, serviceWorkerPath);
            } catch {
                source = null;
            }
        }

        // Arity-tolerant: starters call this as readFile(path) or
        // readFile(extId, path).
        const readFile = async (a: string, b?: string): Promise<string | null> => {
            try {
                return await getExtensionFileText(extension.id, b ?? a);
            } catch {
                return null;
            }
        };

        // Router handed to the worker: worker-emitted envelopes use the same
        // shape as content-script messages, plus the owning extension id and
        // (in chrome-style workers) a sender argument before the reply fn.
        const onMessage = (msg: any, a?: any, b?: any) => {
            // (extId, msg, reply) runtime-style wiring.
            if (typeof msg === "string" && msg === extension.id && typeof b === "function") {
                return this.handleExtMessageInternal(a, b, extension.id, undefined);
            }
            const replyFn: any =
                typeof b === "function" ? b : typeof a === "function" ? a : undefined;
            const senderHint = typeof b === "function" ? a : undefined;
            return this.handleExtMessageInternal(msg, replyFn, extension.id, senderHint);
        };

        if (isMv2Background) {
            // MV2: persistent background page (iframe) instead of a Worker.
            // The handle mirrors the worker handle ({ postMessage, terminate,
            // onMessage }), so it lives in the same workers map and
            // dispose/reload terminate it uniformly.
            const extLike: AnyRecord = {
                id: extension.id,
                extId: extension.id,
                extensionId: extension.id,
                extension: extension.record,
                record: extension.record,
                manifest,
                manifestVersion: extension.manifestVersion,
                backgroundScripts: extension.backgroundScripts,
                scripts: extension.backgroundScripts,
                backgroundPage,
                background: { scripts: extension.backgroundScripts, page: backgroundPage },
                getFileText: readFile,
                getExtensionFileText: readFile,
                getFile: readFile,
                readFile,
                i18n,
                catalogs: i18n,
                resources,
                onError,
                onMessage,
                onmessage: onMessage
            };
            const runtime: AnyRecord = {
                onMessage: (a: any, b?: any, c?: any) => {
                    if (typeof c === "function") {
                        return this.handleExtMessageInternal(
                            b,
                            c,
                            extension.id,
                            typeof a === "string" ? { extId: a } : a
                        );
                    }
                    if (typeof b === "function") {
                        return this.handleExtMessageInternal(a, b, extension.id, undefined);
                    }
                    return this.handleExtMessageInternal(a, undefined, extension.id, undefined);
                }
            };
            runtime.onmessage = runtime.onMessage;
            let pageHandle: any;
            let pageError: any = null;
            try {
                pageHandle = await (startBackgroundPage as any)(extLike, runtime, {
                    manifest,
                    i18n,
                    catalogs: i18n,
                    resources,
                    onError
                });
            } catch (error) {
                pageError = error;
            }
            if (pageHandle && typeof pageHandle.then === "function") {
                pageHandle = await pageHandle;
            }
            if (!pageHandle) {
                const message = pageError
                    ? `startBackgroundPage failed for ${extension.id}: ${errorText(pageError)}`
                    : `Failed to start MV2 background page for ${extension.id}`;
                console.error(`[extensions] ${message}`);
                this.recordExtensionError(extension.id, message);
                this.workers.delete(extension.id);
                return null;
            }
            handleRef = pageHandle;
            if (!this.workerGenerationCurrent(extension.id, generation)) {
                stopWorkerHandle(pageHandle);
                return null;
            }
            this.workers.set(extension.id, pageHandle);
            this.attachWorkerDeathWatcher(extension.id, pageHandle);
            await this.fireRuntimeLifecycle(extension, pageHandle);
            return pageHandle;
        }

        const options: AnyRecord = {
            extId: extension.id,
            extensionId: extension.id,
            id: extension.id,
            extension: extension.record,
            record: extension.record,
            manifest,
            i18n,
            catalogs: i18n,
            resources,
            type: workerType,
            workerType,
            backgroundType: workerType,
            serviceWorker: serviceWorkerPath,
            serviceWorkerPath,
            source,
            code: source,
            getFileText: readFile,
            getExtensionFileText: readFile,
            getFile: readFile,
            readFile,
            onError,
            onDead: onError,
            onMessage,
            onmessage: onMessage
        };

        const starter: any = startBackgroundWorker as any;
        let handle: any = null;
        let starterError: any = null;
        try {
            // Pinned contract: startBackgroundWorker(extId, opts) resolves
            // the handle only after the worker signals __loaded and rejects
            // pre-load errors.
            handle = await starter(extension.id, options);
        } catch (error) {
            starterError = error;
        }
        if (!handle && !starterError) {
            // Legacy options-object starters return null for the
            // (extId, opts) form; retry once in the options form so older
            // workers keep working during the transition.
            try {
                handle = await starter(options);
            } catch (error) {
                starterError = error;
            }
        }
        if (!handle) {
            const message = starterError
                ? `startBackgroundWorker failed for ${extension.id}: ${errorText(starterError)}`
                : `Failed to start background worker for ${extension.id}: ${serviceWorkerPath}`;
            console.error(`[extensions] ${message}`);
            this.recordExtensionError(extension.id, message);
            this.workers.delete(extension.id);
            return null;
        }
        handleRef = handle;
        if (!this.workerGenerationCurrent(extension.id, generation)) {
            stopWorkerHandle(handle);
            return null;
        }
        this.workers.set(extension.id, handle);
        // The landed starter copies opts.onDead onto the handle and invokes
        // it on death; only attach our watcher when it did not wire ours.
        if ((handle as any).onDead !== onError) {
            this.attachWorkerDeathWatcher(extension.id, handle);
        }
        await this.fireRuntimeLifecycle(extension, handle);
        return handle;
    }

    // ---------------------------------------------------------------------------
    // Content scripts
    // ---------------------------------------------------------------------------

    private matchesPattern(pattern: string, url: string): boolean {
        try {
            return matchPattern(pattern, url);
        } catch {
            return false;
        }
    }

    private contentScriptRuleMatches(rule: AnyRecord, url: string): boolean {
        // MV2 rules pass when a `matches` pattern or an `include_globs` glob
        // matches and no `exclude_matches` / `exclude_globs` entry does; the
        // helper in ./mv2/matchGlobs owns that evaluation.
        const spec = {
            matches: toStringArray(rule.matches),
            exclude_matches: toStringArray(rule.exclude_matches ?? rule.excludeMatches),
            include_globs: toStringArray(rule.include_globs ?? rule.includeGlobs),
            exclude_globs: toStringArray(rule.exclude_globs ?? rule.excludeGlobs)
        };
        try {
            return contentScriptUrlMatches(spec, url) === true;
        } catch {
            return false;
        }
    }

    private async shimSourceFor(extension: NormalizedExtension): Promise<string> {
        const mod: any = contentShimModule as any;
        const factory: any = mod.contentShimSource ?? mod.contentScriptShimSource;
        const manifest = extension.manifest;
        let i18n: any;
        let resources: Record<string, string> = {};
        try {
            i18n = await this.loadI18nCatalogs(extension);
        } catch {
            i18n = undefined;
        }
        try {
            resources = await this.getResourcesFor(extension);
        } catch {
            resources = {};
        }
        if (typeof factory === "function") {
            try {
                const out = await (factory as any)(extension.id, {
                    manifest,
                    i18n,
                    resources,
                    privileged: false
                });
                if (typeof out === "string" && out.length > 0) return out;
            } catch {
                // fall through to the legacy one-argument form
            }
            try {
                const legacy = await (factory as any)(extension.id);
                if (typeof legacy === "string") return legacy;
            } catch {
                return "";
            }
        }
        return "";
    }

    private mergedContentRules(extension: NormalizedExtension): AnyRecord[] {
        const manifest = extension.manifest as AnyRecord;
        const manifestRules: any[] = Array.isArray(manifest.content_scripts)
            ? manifest.content_scripts
            : Array.isArray(manifest.contentScripts)
              ? manifest.contentScripts
              : [];
        const merged: AnyRecord[] = manifestRules.map((rule) => asRecord(rule));
        const registered = this.registeredScripts.get(extension.id);
        if (registered) {
            for (const script of registered.values()) {
                merged.push({
                    id: script.id,
                    matches: toStringArray(script.matches),
                    exclude_matches: toStringArray(
                        script.exclude_matches ?? script.excludeMatches
                    ),
                    js: toStringArray(script.js),
                    css: toStringArray(script.css),
                    run_at: script.run_at ?? script.runAt,
                    all_frames: script.all_frames ?? script.allFrames,
                    match_about_blank: script.match_about_blank ?? script.matchAboutBlank,
                    world: script.world,
                    frameIds: script.frameIds
                });
            }
        }
        // Dedupe by id, keeping the last (registered) definition.
        const deduped: AnyRecord[] = [];
        const indexById = new Map<string, number>();
        for (const rule of merged) {
            const id = typeof rule.id === "string" && rule.id ? rule.id : "";
            if (id && indexById.has(id)) {
                deduped[indexById.get(id)!] = rule;
            } else {
                if (id) indexById.set(id, deduped.length);
                deduped.push(rule);
            }
        }
        return deduped;
    }

    private frameRuleMatches(
        extension: NormalizedExtension,
        rule: AnyRecord,
        url: string,
        parentUrl: string,
        isTop: boolean
    ): boolean {
        if (!isTop && !(rule.all_frames ?? rule.allFrames)) return false;
        const blankish =
            url === "about:blank" ||
            url === "about:srcdoc" ||
            url.startsWith("about:blank#") ||
            url.startsWith("about:srcdoc#");
        let matchUrl = url;
        if (blankish) {
            if (!(rule.match_about_blank ?? rule.matchAboutBlank)) return false;
            matchUrl = parentUrl || url;
        }
        if (extension.manifestVersion === 2) {
            return this.contentScriptRuleMatches(rule, matchUrl);
        }
        const matches = toStringArray(rule.matches);
        if (matches.length === 0) return false;
        if (!matches.some((pattern) => this.matchesPattern(pattern, matchUrl))) return false;
        const excludeMatches = toStringArray(rule.exclude_matches ?? rule.excludeMatches);
        if (excludeMatches.some((pattern) => this.matchesPattern(pattern, matchUrl))) {
            return false;
        }
        return true;
    }

    private rulePhaseRank(rule: AnyRecord): number {
        const runAt = String(rule.run_at ?? rule.runAt ?? "document_idle").toLowerCase();
        if (runAt === "document_start") return 0;
        if (runAt === "document_end") return 1;
        return 2;
    }

    private warnMissingContentFile(doc: Document, extId: string, path: string): void {
        let warned = this.warnedMissingByDoc.get(doc);
        if (!warned) {
            warned = new Set<string>();
            this.warnedMissingByDoc.set(doc, warned);
        }
        const key = `${extId}:${path}`;
        if (warned.has(key)) return;
        warned.add(key);
        console.warn(
            `[extensions] Content script file not found: chrome-extension://${extId}/${path}`
        );
    }

    private escapeSelectorValue(doc: Document, value: string): string {
        try {
            const view: any = (doc as any).defaultView;
            if (view?.CSS && typeof view.CSS.escape === "function") {
                return view.CSS.escape(value);
            }
        } catch {
            // fall through to manual escaping
        }
        return value.replace(/["\\]/g, "\\$&");
    }

    private hasInjected(doc: Document, selector: string): boolean {
        try {
            return Boolean(doc.querySelector(selector));
        } catch {
            return false;
        }
    }

    private appendScript(
        doc: Document,
        parent: Element | null,
        text: string,
        markers: Record<string, string>
    ): boolean {
        if (!parent || !text) return false;
        try {
            const el = doc.createElement("script");
            el.textContent = text;
            for (const [name, value] of Object.entries(markers)) {
                try {
                    el.dataset[name] = value;
                } catch {
                    // dataset may be unavailable on exotic documents
                }
            }
            parent.appendChild(el);
            return true;
        } catch {
            return false;
        }
    }

    private appendStyle(
        doc: Document,
        parent: Element | null,
        text: string,
        markers: Record<string, string>
    ): boolean {
        if (!parent || !text) return false;
        try {
            const el = doc.createElement("style");
            el.textContent = text;
            for (const [name, value] of Object.entries(markers)) {
                try {
                    el.dataset[name] = value;
                } catch {
                    // ignore
                }
            }
            parent.appendChild(el);
            return true;
        } catch {
            return false;
        }
    }

    private async applyExtensionContentScripts(
        extension: NormalizedExtension,
        frame: { doc: Document; url: string; window?: any; isTop?: boolean },
        parentUrl: string
    ): Promise<void> {
        const doc = frame.doc;
        const url = firstString(frame.url);
        if (!doc || !url) return;
        const rules = this.mergedContentRules(extension);
        if (rules.length === 0) return;

        let head: Element | null = null;
        let body: Element | null = null;
        let root: Element | null = null;
        try {
            head = doc.head;
        } catch {
            head = null;
        }
        try {
            body = doc.body;
        } catch {
            body = null;
        }
        try {
            root = doc.documentElement;
        } catch {
            root = null;
        }
        const styleParent = head ?? body ?? root;

        const extSelector = this.escapeSelectorValue(doc, extension.id);

        const matchingRules = rules.filter((candidate) =>
            this.frameRuleMatches(
                extension,
                candidate,
                url,
                parentUrl,
                Boolean(frame.isTop)
            )
        );
        // Phase order: document_start, then document_end, then document_idle
        // (stable within a phase). Idle rules are injected last, in the same
        // synchronous pass, so DOM order always reflects phase order.
        const orderedRules = matchingRules
            .map((rule, index) => ({ rule, index }))
            .sort(
                (a, b) =>
                    this.rulePhaseRank(a.rule) - this.rulePhaseRank(b.rule) ||
                    a.index - b.index
            )
            .map((entry) => entry.rule);

        let applied = this.appliedExtsByDoc.get(doc);
        if (!applied) {
            applied = new Set<string>();
            this.appliedExtsByDoc.set(doc, applied);
        }
        let injectedKeys = this.injectedRuleKeys.get(doc);
        if (!injectedKeys) {
            injectedKeys = new Set<string>();
            this.injectedRuleKeys.set(doc, injectedKeys);
        }

        for (const rule of orderedRules) {
            const runAt = String(rule.run_at ?? rule.runAt ?? "document_idle").toLowerCase();
            // document_start goes to <head> as soon as possible (v1);
            // document_end / document_idle go to the end of <body>.
            const targetParent =
                runAt === "document_start" ? (head ?? root ?? body) : (body ?? root ?? head);
            if (!targetParent) continue;

            const isMain = String(rule.world ?? "").toUpperCase() === "MAIN";
            const jsPaths = toStringArray(rule.js);
            const cssPaths = toStringArray(rule.css);
            const ruleKey = `${extension.id}|${isMain ? "MAIN" : "ISOLATED"}|${runAt}|${JSON.stringify(jsPaths)}|${JSON.stringify(cssPaths)}`;
            if (injectedKeys.has(ruleKey)) continue;

            // 1. ISOLATED rules run behind the chrome.* shim, appended once
            // per extension per document before its first rule. The ext is
            // only marked applied after the shim append succeeds. MAIN rules
            // run raw in the page realm: no shim prelude, no wrapper.
            let shimReady = false;
            if (!isMain) {
                try {
                    const shimSelector = `script[data-nebula-ext-shim="1"][data-nebula-ext-id="${extSelector}"]`;
                    if (this.hasInjected(doc, shimSelector)) {
                        shimReady = true;
                    } else {
                        shimReady = this.appendScript(
                            doc,
                            targetParent,
                            await this.shimSourceFor(extension),
                            {
                                nebulaExtShim: "1",
                                nebulaExtId: extension.id
                            }
                        );
                    }
                } catch {
                    shimReady = false;
                }
                if (shimReady) applied.add(extension.id);
            }

            // 2. CSS as <style> elements in <head>.
            for (const cssPath of toStringArray(rule.css)) {
                try {
                    const fileSelector = this.escapeSelectorValue(doc, cssPath);
                    if (
                        this.hasInjected(
                            doc,
                            `style[data-nebula-ext-file="${fileSelector}"][data-nebula-ext-id="${extSelector}"]`
                        )
                    ) {
                        continue;
                    }
                    const text = await getExtensionFileText(extension.id, cssPath);
                    if (text) {
                        this.appendStyle(doc, styleParent, text, {
                            nebulaExtFile: cssPath,
                            nebulaExtId: extension.id
                        });
                    } else {
                        this.warnMissingContentFile(doc, extension.id, cssPath);
                    }
                } catch {
                    // skip unreadable css file
                }
            }

            // 3. JS files at the run_at target.
            if (!isMain) {
                if (jsPaths.length > 0 && shimReady) {
                    const texts: string[] = [];
                    const loadedPaths: string[] = [];
                    for (const jsPath of jsPaths) {
                        let text: string | null = null;
                        try {
                            text = await getExtensionFileText(extension.id, jsPath);
                        } catch {
                            text = null;
                        }
                        if (typeof text === "string" && text.length > 0) {
                            texts.push(text);
                            loadedPaths.push(jsPath);
                        } else {
                            this.warnMissingContentFile(doc, extension.id, jsPath);
                        }
                    }
                    if (texts.length > 0) {
                        const joined = texts
                            .map(
                                (text, index) =>
                                    `(${text})\n//# sourceURL=chrome-extension://${extension.id}/${loadedPaths[index]}`
                            )
                            .join(";\n");
                        const wrapped = `(()=>{const chrome=window.__sfExtChrome?.[${JSON.stringify(extension.id)}];${joined}})()`;
                        if (
                            this.appendScript(doc, targetParent, wrapped, {
                                nebulaExtId: extension.id
                            })
                        ) {
                            injectedKeys.add(ruleKey);
                        }
                    }
                } else if (jsPaths.length === 0) {
                    injectedKeys.add(ruleKey);
                }
            } else {
                // MAIN world: files appended raw, one script per file.
                let appendedAny = false;
                for (const jsPath of jsPaths) {
                    try {
                        const fileSelector = this.escapeSelectorValue(doc, jsPath);
                        if (
                            this.hasInjected(
                                doc,
                                `script[data-nebula-ext-file="${fileSelector}"][data-nebula-ext-id="${extSelector}"]`
                            )
                        ) {
                            appendedAny = true;
                            continue;
                        }
                        const text = await getExtensionFileText(extension.id, jsPath);
                        if (text) {
                            if (
                                this.appendScript(doc, targetParent, text, {
                                    nebulaExtFile: jsPath,
                                    nebulaExtId: extension.id
                                })
                            ) {
                                appendedAny = true;
                            }
                        } else {
                            this.warnMissingContentFile(doc, extension.id, jsPath);
                        }
                    } catch {
                        // skip unreadable js file
                    }
                }
                if (appendedAny) {
                    applied.add(extension.id);
                    injectedKeys.add(ruleKey);
                } else if (jsPaths.length === 0) {
                    injectedKeys.add(ruleKey);
                }
            }
        }
    }

    // ---------------------------------------------------------------------------
    // Message routing
    // ---------------------------------------------------------------------------

    private buildSender(extId: string, hint: any): AnyRecord {
        const h = asRecord(hint);
        const tabRecord = asRecord(h.tab);
        const tabIdRaw = h.tabId ?? tabRecord.id ?? h.tabID;
        const tabId =
            tabIdRaw === undefined || tabIdRaw === null ? undefined : Number(tabIdRaw);
        const url = firstString(h.url, tabRecord.url) || undefined;
        const frameId = typeof h.frameId === "number" && Number.isFinite(h.frameId) ? h.frameId : 0;
        const sender: AnyRecord = {
            id: extId,
            url,
            frameId
        };
        if (tabId !== undefined && Number.isFinite(tabId)) {
            sender.tab = {
                ...tabRecord,
                id: tabId,
                ...(url ? { url } : {})
            };
        }
        return sender;
    }

    private async handleExtMessageInternal(
        msg: any,
        replyInput: any,
        fallbackExtId?: string,
        senderHint?: any,
        internalOpts?: InternalMessageOptions
    ): Promise<void> {
        if (this.disposed) return;

        const extMessage: ExtMessage | null = isExtMessage(msg) ? msg : null;
        let replied = false;
        const sendReply = (value: any): void => {
            if (replied) return;
            replied = true;
            if (typeof replyInput !== "function") return;
            try {
                replyInput(value);
            } catch {
                // reply channel may already be closed
            }
        };
        // Shim-style requests (content/background shims) use the shared
        // namespace but kinds outside the ExtMessage set (e.g. "storage-get",
        // "runtime-send-message"); they correlate replies by echoing `id`.
        const rawRecord = asRecord(msg);
        const shimStyle =
            !extMessage &&
            rawRecord.ns === EXT_MESSAGE_NS &&
            typeof rawRecord.id === "string" &&
            rawRecord.id.length > 0;
        const replyOk = (value?: any): void => {
            if (extMessage) {
                // Keep responseFor correlation, and echo the request id in
                // id/requestId so id-correlated shim listeners also settle.
                sendReply({
                    ...extMessageResponse(extMessage, true, value),
                    id: extMessage.id,
                    requestId: extMessage.id
                });
            } else if (shimStyle) {
                sendReply({
                    ns: EXT_MESSAGE_NS,
                    extId: firstString(rawRecord.extId, fallbackExtId),
                    kind: "reply",
                    id: rawRecord.id,
                    requestId: rawRecord.id,
                    responseFor: rawRecord.id,
                    ok: true,
                    payload: value,
                    result: value
                });
            } else {
                sendReply(value);
            }
        };
        const replyErr = (error: any): void => {
            const text = errorText(error);
            if (extMessage) {
                sendReply({
                    ...extMessageResponse(extMessage, false, error),
                    id: extMessage.id,
                    requestId: extMessage.id
                });
            } else if (shimStyle) {
                sendReply({
                    ns: EXT_MESSAGE_NS,
                    extId: firstString(rawRecord.extId, fallbackExtId),
                    kind: "reply",
                    id: rawRecord.id,
                    requestId: rawRecord.id,
                    responseFor: rawRecord.id,
                    ok: false,
                    error: text,
                    payload: { error: text }
                });
            } else {
                sendReply({ error: text });
            }
        };
        // Adapter for the route helpers below: a single-key { error } value is
        // a failure; anything else is a success payload. For protocol
        // messages this produces an ExtResponse correlated via responseFor.
        const reply = (value: any): void => {
            if (
                value &&
                typeof value === "object" &&
                typeof value.error === "string" &&
                Object.keys(value).length === 1
            ) {
                replyErr(value.error);
            } else {
                replyOk(value);
            }
        };

        try {
            const m: AnyRecord = asRecord(msg);

            const payloadRaw: any = m.payload ?? m.data ?? m.params ?? m.request ?? m.details;
            const payload: AnyRecord = asRecord(payloadRaw);
            const sender: AnyRecord = asRecord(m.sender ?? payload.sender ?? senderHint);

            // Authoritative identity (worker closure / validated frame
            // source) always wins over payload-supplied ids.
            const extId = firstString(
                fallbackExtId,
                m.extId,
                m.extensionId,
                payload.extId,
                payload.extensionId,
                sender.extId,
                sender.extensionId,
                sender.id
            );

            // Bridge-supplied sender hints (tab frames) are authoritative and
            // win over any sender object carried inside the message itself.
            const effectiveHint = internalOpts?.senderHint ?? senderHint;
            const builtSender = effectiveHint ? this.buildSender(extId, effectiveHint) : undefined;
            const routeSender: AnyRecord = builtSender ?? sender;

            const subRaw = firstString(
                m.action,
                m.method,
                m.op,
                m.operation,
                payload.action,
                payload.method,
                payload.op,
                payload.operation,
                typeof payloadRaw === "string" ? payloadRaw : undefined
            );

            // Resolve the routing kind from kind/type, falling back to a
            // domain prefix on the sub-action (e.g. "storage.get").
            let kind = this.resolveKind(
                firstString(m.kind, m.type, m.messageType, payload.kind, payload.type),
                subRaw
            );

            if (!kind) {
                // A worker-originated message with no recognizable kind but a known
                // owner is treated as a runtime message payload for that worker.
                if (fallbackExtId) kind = "runtime-message";
                else {
                    reply({ error: "Unknown extension message kind" });
                    return;
                }
            }

            // Worker replies to a runtime message we delivered: settle the
            // original content-script request instead of re-delivering.
            const rawKind = String(m.kind ?? m.type ?? "").toLowerCase();
            if (rawKind === "runtime-message-result") {
                const resultId = firstString(m.id, m.requestId, payload.id, payload.requestId);
                const pending = resultId ? this.pendingRuntime.get(resultId) : undefined;
                if (pending) {
                    this.pendingRuntime.delete(resultId);
                    try {
                        if (pending.timer) clearTimeout(pending.timer);
                    } catch {
                        // ignore
                    }
                    const response: any =
                        payload.response ?? payload.result ?? m.response ?? payloadRaw;
                    pending.ok(response);
                }
                return;
            }

            // Sub-action from an explicit op/action/method, else from a
            // kind-encoded suffix such as "storage-get" -> "get".
            let subAction = subRaw ? String(subRaw).split(".").pop()!.toLowerCase() : "";
            if (!subAction && rawKind.includes("-")) {
                subAction = rawKind.split("-").pop()!.toLowerCase();
            }
            if (rawKind === "ready") subAction = "";

            switch (kind) {
                case "ready":
                    replyOk({ ok: true });
                    return;
                case "storage":
                    await this.routeStorage(extId, subAction, m, payload, reply, internalOpts);
                    return;
                case "tabs":
                    await this.routeTabs(extId, subAction, m, payload, payloadRaw, reply);
                    return;
                case "action":
                    await this.routeAction(extId, subAction, payload, payloadRaw, reply);
                    return;
                case "scripting":
                    await this.routeScripting(extId, subAction, m, payload, payloadRaw, reply);
                    return;
                case "alarms":
                    await this.routeAlarms(extId, subAction, m, payload, reply);
                    return;
                case "permissions":
                    await this.routePermissions(extId, subAction, payload, payloadRaw, reply);
                    return;
                case "open-options-page": {
                    const targetExtId = extId || firstString(payload.extId, payload.extensionId);
                    try {
                        if (targetExtId) this.callbacks.openOptionsPage?.(targetExtId);
                        reply({ ok: true });
                    } catch (error) {
                        reply({ error: errorText(error) });
                    }
                    return;
                }
                case "port-connect":
                    this.routePortConnect(extId, m, payloadRaw, payload, routeSender, replyOk, reply);
                    return;
                case "port-message":
                    this.routePortMessage(extId, m, payloadRaw, payload, replyOk, reply);
                    return;
                case "port-disconnect":
                    this.routePortDisconnect(extId, m, payload, replyOk);
                    return;
                case "runtime-message":
                    await this.routeRuntimeMessage(
                        extId,
                        m,
                        payloadRaw,
                        payload,
                        routeSender,
                        reply,
                        replyOk,
                        replyErr
                    );
                    return;
                default:
                    reply({ error: `Unknown extension message kind: ${kind}` });
                    return;
            }
        } catch (error) {
            reply({ error: errorText(error) });
        }
    }

    private resolveKind(kindRaw: string, subRaw: string): string {
        const candidates = [kindRaw, subRaw];
        for (const candidate of candidates) {
            const normalized = String(candidate || "")
                .toLowerCase()
                .replace(/^chrome\./, "");
            if (!normalized) continue;
            const compact = normalized.replace(/[-_]/g, "");
            const dashed = normalized.replace(/_/g, "-");
            if (compact === "portconnect" || dashed === "port-connect") return "port-connect";
            if (compact === "portmessage" || dashed === "port-message") return "port-message";
            if (compact === "portdisconnect" || dashed === "port-disconnect") {
                return "port-disconnect";
            }
            if (normalized === "ready") return "ready";
            if (
                dashed === "open-options-page" ||
                compact === "openoptionspage" ||
                normalized.includes("openoptions")
            ) {
                return "open-options-page";
            }
            if (normalized.includes("alarm")) return "alarms";
            if (normalized.includes("permission")) return "permissions";
            if (normalized.includes("storage")) return "storage";
            if (normalized.includes("tabs") || normalized === "tab") return "tabs";
            // MV2 chrome.browserAction.* / chrome.pageAction.* route exactly
            // like MV3 chrome.action.*.
            if (
                normalized.startsWith("browseraction") ||
                normalized.startsWith("pageaction") ||
                normalized.includes("action")
            ) {
                return "action";
            }
            if (normalized.includes("scripting")) return "scripting";
            if (normalized.includes("runtime")) return "runtime-message";
        }
        return "";
    }

    private requiredApiPermissions(ext: NormalizedExtension): string[] {
        return toStringArray(ext.manifest.permissions).filter(
            (perm) => !isHostPatternValue(perm)
        );
    }

    private grantedPermissionsList(ext: NormalizedExtension): string[] {
        const record: AnyRecord = ext.record as AnyRecord;
        return dedupeStrings([
            ...toStringArray(record.grantedPermissions ?? record.granted_permissions),
            ...toStringArray((ext.manifest as AnyRecord).grantedPermissions)
        ]);
    }

    private grantedHostPatternsList(ext: NormalizedExtension): string[] {
        const record: AnyRecord = ext.record as AnyRecord;
        return dedupeStrings([
            ...toStringArray(record.grantedHostPatterns ?? record.granted_host_patterns),
            ...toStringArray((ext.manifest as AnyRecord).grantedHostPatterns)
        ]);
    }

    private declaredOptionalPermissions(ext: NormalizedExtension): {
        permissions: string[];
        hostPatterns: string[];
    } {
        const manifest: AnyRecord = ext.manifest as AnyRecord;
        const optional = toStringArray(manifest.optional_permissions);
        const permissions = optional.filter((perm) => !isHostPatternValue(perm));
        const hostPatterns = dedupeStrings([
            ...optional.filter((perm) => isHostPatternValue(perm)),
            ...toStringArray(manifest.optional_host_permissions)
        ]);
        return { permissions, hostPatterns };
    }

    private hasApiPermission(ext: NormalizedExtension, permission: string): boolean {
        return (
            this.requiredApiPermissions(ext).includes(permission) ||
            this.grantedPermissionsList(ext).includes(permission)
        );
    }

    private effectiveHostPatterns(ext: NormalizedExtension): string[] {
        const manifest: AnyRecord = ext.manifest as AnyRecord;
        const computed = new Set<string>([
            ...toStringArray(manifest.host_permissions),
            ...this.grantedHostPatternsList(ext),
            // MV2 declared host patterns inside `permissions`.
            ...toStringArray(manifest.permissions).filter((value) =>
                isHostPatternValue(value)
            )
        ]);
        // Union anything the permissions module's landed hostPatternsFor
        // reports (e.g. granted patterns stored under another field), but
        // never re-admit patterns that occur only as content-script matches:
        // those no longer count as host access.
        try {
            const hostPatternsForFn: any =
                (permissionsModule as any).hostPatternsFor ??
                (permissionsModule as any).default?.hostPatternsFor;
            if (typeof hostPatternsForFn === "function") {
                const contentMatches = new Set<string>();
                for (const rule of this.mergedContentRules(ext)) {
                    for (const pattern of toStringArray(rule.matches)) {
                        contentMatches.add(pattern);
                    }
                }
                const landed: any = hostPatternsForFn(ext.record);
                if (Array.isArray(landed)) {
                    for (const pattern of landed.map((value: any) => String(value))) {
                        if (computed.has(pattern)) continue;
                        if (contentMatches.has(pattern)) continue;
                        computed.add(pattern);
                    }
                }
            }
        } catch {
            // fall back to the computed set alone
        }
        return [...computed];
    }

    private effectiveHostAccess(ext: NormalizedExtension, url: string): boolean {
        if (!url) return false;
        if (
            this.effectiveHostPatterns(ext).some((pattern) =>
                this.matchesPattern(pattern, url)
            )
        ) {
            return true;
        }
        // Landed permissions module: origin-only matching over
        // host_permissions + granted host patterns (no content-script
        // matches), which is broader than full match-pattern matching.
        try {
            const accessFn: any =
                (permissionsModule as any).extensionHostAccess ??
                (permissionsModule as any).default?.extensionHostAccess;
            if (typeof accessFn === "function") {
                return accessFn(ext.record, url) === true;
            }
        } catch {
            // fall through
        }
        return false;
    }

    private postToExtFrame(frame: RegisteredExtFrame, envelope: any): void {
        try {
            if (typeof frame.post === "function") {
                frame.post(envelope);
                return;
            }
            const win: any = frame.win;
            if (win && typeof win.postMessage === "function") {
                try {
                    win.postMessage(envelope, "*");
                } catch {
                    win.postMessage(envelope);
                }
            }
        } catch {
            // best effort frame delivery
        }
    }

    private emitStorageEvent(
        extId: string,
        area: StorageAreaName,
        changes: Record<string, any>
    ): void {
        if (!changes || Object.keys(changes).length === 0) return;
        const envelope = {
            ns: EXT_MESSAGE_NS,
            extId,
            kind: "storage-event",
            payload: { area, changes }
        };
        const handle = this.workers.get(extId);
        if (handle) this.postToBackgroundHandle(handle, envelope);
        for (const frame of this.extFrames.values()) {
            if (frame.extId === extId) this.postToExtFrame(frame, envelope);
        }
    }

    private async routeStorage(
        extId: string,
        subAction: string,
        m: AnyRecord,
        payload: AnyRecord,
        reply: (r: any) => void,
        internalOpts?: InternalMessageOptions
    ): Promise<void> {
        if (!extId) {
            reply({ error: "Missing extension id for storage operation" });
            return;
        }
        const extRecord = this.extensions.get(extId);
        if (!extRecord?.enabled) {
            reply({ error: "Extension is not installed or not enabled" });
            return;
        }
        if (!this.hasApiPermission(extRecord, "storage")) {
            reply({ error: "unsupported-api: chrome.storage requires the 'storage' permission" });
            return;
        }
        if (subAction === "setaccesslevel") {
            const level = firstString(
                payload.accessLevel,
                payload.level,
                payload.value,
                payload.access_level
            );
            if (level) this.sessionAccessLevels.set(extId, level);
            reply({ ok: true });
            return;
        }
        const areaRaw = m.area ?? payload.area ?? payload.storageArea;
        const areaName = String(areaRaw ?? "local").toLowerCase();
        if (areaRaw !== undefined && !STORAGE_AREAS.has(areaName as StorageAreaName)) {
            reply({ error: `Unknown storage area: ${String(areaRaw)}` });
            return;
        }
        const area = areaName as StorageAreaName;
        if (
            area === "session" &&
            internalOpts?.fromContentScript &&
            (this.sessionAccessLevels.get(extId) ?? "").toUpperCase() !==
                "TRUSTED_AND_UNTRUSTED"
        ) {
            reply({
                error:
                    "unsupported-api: chrome.storage.session requires the TRUSTED_AND_UNTRUSTED access level for content scripts"
            });
            return;
        }
        const stripped = stripEnvelope(payload);

        try {
            switch (subAction) {
                case "get": {
                    let keys: any = m.keys ?? payload.keys ?? m.key ?? payload.key;
                    if (keys === undefined) {
                        keys = Object.keys(stripped).length > 0 ? stripped : null;
                    }
                    const result = await getStorage(extId, area, keys);
                    reply(result ?? {});
                    return;
                }
                case "set": {
                    const items: any =
                        m.items ?? payload.items ?? payload.value ?? payload.values ?? stripped;
                    const itemsRecord = asRecord(items);
                    let before: AnyRecord = {};
                    try {
                        before = asRecord(
                            await getStorage(extId, area, Object.keys(itemsRecord))
                        );
                    } catch {
                        before = {};
                    }
                    const result = await setStorage(extId, area, items);
                    const changes: Record<string, any> = {};
                    for (const [key, newValue] of Object.entries(itemsRecord)) {
                        if (Object.prototype.hasOwnProperty.call(before, key)) {
                            let unchanged = false;
                            try {
                                unchanged =
                                    JSON.stringify(before[key]) === JSON.stringify(newValue);
                            } catch {
                                unchanged = false;
                            }
                            if (!unchanged) {
                                changes[key] = { oldValue: before[key], newValue };
                            }
                        } else {
                            changes[key] = { newValue };
                        }
                    }
                    this.emitStorageEvent(extId, area, changes);
                    reply(result ?? { ok: true });
                    return;
                }
                case "remove":
                case "delete": {
                    const keys: any =
                        m.keys ?? payload.keys ?? m.key ?? payload.key ?? payload.ids ?? m.ids;
                    const keyList: string[] =
                        typeof keys === "string"
                            ? [keys]
                            : Array.isArray(keys)
                              ? keys.map((value: any) => String(value))
                              : [];
                    let before: AnyRecord = {};
                    if (keyList.length > 0) {
                        try {
                            before = asRecord(await getStorage(extId, area, keyList));
                        } catch {
                            before = {};
                        }
                    }
                    const result = await removeStorage(extId, area, keys);
                    const changes: Record<string, any> = {};
                    for (const key of keyList) {
                        if (Object.prototype.hasOwnProperty.call(before, key)) {
                            changes[key] = { oldValue: before[key] };
                        }
                    }
                    this.emitStorageEvent(extId, area, changes);
                    reply(result ?? { ok: true });
                    return;
                }
                case "clear": {
                    let before: AnyRecord = {};
                    try {
                        before = asRecord(await getStorage(extId, area, null));
                    } catch {
                        before = {};
                    }
                    const result = await clearStorage(extId, area);
                    const changes: Record<string, any> = {};
                    for (const key of Object.keys(before)) {
                        changes[key] = { oldValue: before[key] };
                    }
                    this.emitStorageEvent(extId, area, changes);
                    reply(result ?? { ok: true });
                    return;
                }
                case "getbytesinuse": {
                    const mod: any = storageAreasModule as any;
                    const bytesFn: any =
                        mod.getBytesInUse ?? mod.bytesInUse ?? mod.getStorageBytesInUse;
                    if (typeof bytesFn === "function") {
                        const keys: any =
                            m.keys ?? payload.keys ?? m.key ?? payload.key ?? null;
                        const result = await bytesFn(extId, area, keys);
                        reply(typeof result === "number" ? result : Number(result ?? 0));
                    } else {
                        reply(0);
                    }
                    return;
                }
                default:
                    reply({ error: `Unknown storage operation: ${subAction || "(none)"}` });
                    return;
            }
        } catch (error) {
            reply({ error: errorText(error) });
        }
    }

    private tabVisibleTo(extId: string, tab: any): boolean {
        const ext = this.extensions.get(extId);
        if (!ext?.enabled || !tab || typeof tab !== "object") return false;
        if (this.hasApiPermission(ext, "tabs")) return true;
        if (this.hasApiPermission(ext, "activeTab") && tab.active) return true;
        return this.effectiveHostAccess(ext, String(tab.url ?? ""));
    }

    private stripTab(extId: string, tab: any): any {
        if (!tab || typeof tab !== "object") return tab;
        if (this.tabVisibleTo(extId, tab)) return tab;
        return { ...tab, url: "", title: "" };
    }

    private async routeTabs(
        extId: string,
        subAction: string,
        m: AnyRecord,
        payload: AnyRecord,
        payloadRaw: any,
        reply: (r: any) => void
    ): Promise<void> {
        if (!extId || !this.extensions.get(extId)?.enabled) {
            reply({ error: "Extension is not installed or not enabled" });
            return;
        }
        const stripped = stripEnvelope(payload);
        const tabId = (value: any): number => {
            const numeric = Number(value);
            return Number.isFinite(numeric) ? numeric : NaN;
        };

        try {
            switch (subAction) {
                case "query": {
                    const info: any =
                        payload.queryInfo ??
                        payload.query ??
                        payload.info ??
                        (Object.keys(stripped).length > 0 ? stripped : {});
                    const result = await this.callbacks.queryTabs(info ?? {});
                    reply((Array.isArray(result) ? result : []).map((tab) => this.stripTab(extId, tab)));
                    return;
                }
                case "create": {
                    const props: any =
                        payload.props ??
                        payload.createProperties ??
                        payload.properties ??
                        payload.tab ??
                        (Object.keys(stripped).length > 0 ? stripped : payloadRaw);
                    const result = await this.callbacks.createTab(props ?? {});
                    if (!result) {
                        reply({ error: "Maximum tabs reached" });
                        return;
                    }
                    reply(this.stripTab(extId, result));
                    return;
                }
                case "update": {
                    const id = tabId(m.tabId ?? payload.tabId ?? payload.id ?? m.id);
                    if (!Number.isFinite(id)) {
                        reply({ error: "Missing tab id for tabs.update" });
                        return;
                    }
                    const props: any =
                        payload.props ??
                        payload.updateProperties ??
                        payload.properties ??
                        payload.tab ??
                        stripped;
                    const result = await this.callbacks.updateTab(id, props ?? {});
                    if (!result) {
                        reply({ error: `No tab with id: ${id}` });
                        return;
                    }
                    reply(this.stripTab(extId, result));
                    return;
                }
                case "remove":
                case "delete":
                case "close": {
                    const idsRaw: any =
                        payload.tabIds ??
                        payload.ids ??
                        payload.tabId ??
                        payload.id ??
                        m.tabId ??
                        m.tabIds ??
                        m.ids ??
                        payloadRaw;
                    const ids: number[] = (Array.isArray(idsRaw) ? idsRaw : [idsRaw])
                        .map((value: any) => tabId(value))
                        .filter((value: number) => Number.isFinite(value));
                    if (ids.length === 0) {
                        reply({ error: "Missing tab id for tabs.remove" });
                        return;
                    }
                    let missingId: number | null = null;
                    for (const id of ids) {
                        const removed = await this.callbacks.removeTab(id);
                        if (removed === false && missingId === null) missingId = id;
                    }
                    if (missingId !== null) {
                        reply({ error: `No tab with id: ${missingId}` });
                        return;
                    }
                    reply({ ok: true });
                    return;
                }
                case "get": {
                    const id = tabId(m.tabId ?? payload.tabId ?? payload.id ?? m.id);
                    if (!Number.isFinite(id)) {
                        reply({ error: "Missing tab id for tabs.get" });
                        return;
                    }
                    const result = await this.callbacks.queryTabs({ id } as any);
                    const found = Array.isArray(result) ? (result[0] ?? null) : (result ?? null);
                    if (!found) {
                        reply({ error: `No tab with id: ${id}` });
                        return;
                    }
                    reply(this.stripTab(extId, found));
                    return;
                }
                case "sendmessage": {
                    const id = tabId(m.tabId ?? payload.tabId ?? payload.id);
                    if (!Number.isFinite(id)) {
                        reply({ error: "Missing tab id for tabs.sendMessage" });
                        return;
                    }
                    const sendToTab: any = (this.callbacks as any).sendMessageToTab;
                    if (typeof sendToTab !== "function") {
                        reply({ error: "unsupported-api: chrome.tabs.sendMessage" });
                        return;
                    }
                    const frameIdRaw =
                        asRecord(payload.options).frameId ?? payload.frameId ?? m.frameId;
                    const frameId =
                        frameIdRaw === undefined || frameIdRaw === null
                            ? undefined
                            : Number(frameIdRaw);
                    const messageStripped = { ...stripped };
                    delete (messageStripped as AnyRecord).options;
                    delete (messageStripped as AnyRecord).frameId;
                    delete (messageStripped as AnyRecord).message;
                    delete (messageStripped as AnyRecord).msg;
                    const message: any =
                        payload.message ??
                        payload.msg ??
                        (typeof payloadRaw === "string" ||
                        typeof payloadRaw === "number" ||
                        typeof payloadRaw === "boolean"
                            ? payloadRaw
                            : Object.keys(messageStripped).length > 0
                              ? messageStripped
                              : payloadRaw);
                    const result = await sendToTab(id, message, frameId, extId);
                    reply(result);
                    return;
                }
                case "connect": {
                    reply({ error: "unsupported-api: chrome.tabs.connect" });
                    return;
                }
                default:
                    reply({ error: `Unknown tabs operation: ${subAction || "(none)"}` });
                    return;
            }
        } catch (error) {
            reply({ error: errorText(error) });
        }
    }

    /** Fan a tabs lifecycle event out to every live background context. */
    broadcastTabsEvent(payload: {
        name: string;
        tabId?: number;
        changeInfo?: any;
        tab?: any;
        activeInfo?: any;
        removeInfo?: any;
    }): void {
        if (!payload || typeof payload.name !== "string") return;
        for (const extId of Array.from(this.workers.keys())) {
            const ext = this.extensions.get(extId);
            if (ext && !ext.enabled) continue;
            const handle = this.workers.get(extId);
            if (!handle) continue;
            const outPayload: AnyRecord = { ...payload };
            if (payload.tab && typeof payload.tab === "object") {
                outPayload.tab = this.stripTab(extId, payload.tab);
            }
            this.postToBackgroundHandle(handle, {
                ns: EXT_MESSAGE_NS,
                extId,
                kind: "tabs-event",
                payload: outPayload
            });
        }
    }

    private ensureActionState(extId: string): ExtActionState {
        let state = this.actionStates.get(extId);
        if (!state) {
            state = {
                enabled: true,
                enabledTabs: new Set<number>(),
                disabledTabs: new Set<number>(),
                shownTabs: new Set<number>(),
                perTab: new Map<number, ActionTabOverride>()
            };
            this.actionStates.set(extId, state);
        }
        return state;
    }

    private actionManifest(extId: string): AnyRecord {
        const ext = this.extensions.get(extId);
        if (!ext) return {};
        const manifest: AnyRecord = ext.manifest as AnyRecord;
        return asRecord(manifest.action ?? manifest.browser_action ?? manifest.page_action);
    }

    private actionField(
        extId: string,
        tabId: number | undefined,
        field: "title" | "popup" | "badgeText" | "badgeColor" | "badgeTextColor" | "iconPath"
    ): any {
        const state = this.ensureActionState(extId);
        if (tabId !== undefined) {
            const override = state.perTab.get(tabId);
            if (override && override[field] !== undefined) return override[field];
        }
        if (state[field] !== undefined) return state[field];
        const manifestAction = this.actionManifest(extId);
        if (field === "title") return manifestAction.default_title;
        if (field === "popup") return manifestAction.default_popup;
        return undefined;
    }

    private setActionField(
        extId: string,
        tabId: number | undefined,
        field: "title" | "popup" | "badgeText" | "badgeColor" | "badgeTextColor" | "iconPath",
        value: any
    ): void {
        const state = this.ensureActionState(extId);
        if (tabId !== undefined) {
            let override = state.perTab.get(tabId);
            if (!override) {
                override = {};
                state.perTab.set(tabId, override);
            }
            override[field] = value;
        } else {
            state[field] = value;
        }
    }

    private actionEnabledFor(extId: string, tabId?: number): boolean {
        const state = this.ensureActionState(extId);
        if (tabId !== undefined) {
            if (state.disabledTabs.has(tabId)) return false;
            if (state.enabledTabs.has(tabId)) return true;
        }
        return state.enabled;
    }

    /** Snapshot of an extension's action state (manifest-seeded defaults). */
    actionStateFor(extId: string, tabId?: number): AnyRecord {
        const state = this.ensureActionState(extId);
        void state;
        return {
            title: this.actionField(extId, tabId, "title") ?? "",
            popup: this.actionField(extId, tabId, "popup") ?? "",
            badgeText: this.actionField(extId, tabId, "badgeText") ?? "",
            badgeColor: this.actionField(extId, tabId, "badgeColor"),
            badgeTextColor: this.actionField(extId, tabId, "badgeTextColor"),
            iconPath: this.actionField(extId, tabId, "iconPath"),
            enabled: this.actionEnabledFor(extId, tabId)
        };
    }

    /** Effective popup page for an extension/tab, or null when none applies. */
    extensionActionPopupFor(extId: string, tabId?: number): string | null {
        if (!extId) return null;
        const override = this.actionField(extId, tabId, "popup");
        if (override === undefined || override === null || override === "") return null;
        return String(override);
    }

    /** Deliver an action.onClicked event, waking the background if needed. */
    async dispatchActionClicked(extId: string, tabInfo?: any): Promise<boolean> {
        if (!extId || this.disposed) return false;
        const ext = this.extensions.get(extId);
        if (ext && !ext.enabled) return false;
        let handle = this.workers.get(extId);
        if (!handle) handle = await this.ensureWorker(extId);
        if (!handle) return false;
        const tab =
            tabInfo && typeof tabInfo === "object" ? this.stripTab(extId, tabInfo) : tabInfo;
        return this.postToBackgroundHandle(handle, {
            ns: EXT_MESSAGE_NS,
            extId,
            kind: "action-event",
            payload: { name: "clicked", tab }
        });
    }

    private async routeAction(
        extId: string,
        subAction: string,
        payload: AnyRecord,
        payloadRaw: any,
        reply: (r: any) => void
    ): Promise<void> {
        const targetExtId = extId || firstString(payload.extId, payload.extensionId);
        const known = targetExtId ? this.extensions.get(targetExtId) : undefined;
        if (known && !known.enabled) {
            reply({ error: "Extension is not installed or not enabled" });
            return;
        }
        const details: AnyRecord = asRecord(
            payload.details ?? payload.options ?? payload.params ?? payload
        );
        const tabIdRaw = details.tabId ?? payload.tabId;
        const tabId =
            tabIdRaw === undefined || tabIdRaw === null
                ? undefined
                : Number(tabIdRaw);
        const op = String(subAction || "").toLowerCase();
        const ok = (): void => reply({ ok: true });

        try {
            switch (op) {
                case "openpopup": {
                    if (targetExtId) this.callbacks.openPopup(targetExtId);
                    ok();
                    return;
                }
                case "setbadgetext":
                    this.setActionField(
                        targetExtId,
                        tabId,
                        "badgeText",
                        details.text === undefined || details.text === null
                            ? ""
                            : String(details.text)
                    );
                    ok();
                    return;
                case "getbadgetext":
                    reply(this.actionField(targetExtId, tabId, "badgeText") ?? "");
                    return;
                case "setbadgebackgroundcolor":
                    this.setActionField(targetExtId, tabId, "badgeColor", details.color);
                    ok();
                    return;
                case "getbadgebackgroundcolor":
                    reply(this.actionField(targetExtId, tabId, "badgeColor"));
                    return;
                case "setbadgetextcolor":
                    this.setActionField(targetExtId, tabId, "badgeTextColor", details.color);
                    ok();
                    return;
                case "getbadgetextcolor":
                    reply(this.actionField(targetExtId, tabId, "badgeTextColor"));
                    return;
                case "settitle":
                    this.setActionField(
                        targetExtId,
                        tabId,
                        "title",
                        details.title === undefined || details.title === null
                            ? ""
                            : String(details.title)
                    );
                    ok();
                    return;
                case "gettitle":
                    reply(this.actionField(targetExtId, tabId, "title") ?? "");
                    return;
                case "setpopup":
                    this.setActionField(
                        targetExtId,
                        tabId,
                        "popup",
                        details.popup === undefined || details.popup === null
                            ? ""
                            : String(details.popup)
                    );
                    ok();
                    return;
                case "getpopup":
                    reply(this.actionField(targetExtId, tabId, "popup") ?? "");
                    return;
                case "seticon": {
                    let iconValue: any;
                    if (typeof details.path === "string" && details.path) {
                        iconValue = details.path;
                        try {
                            // Best-effort existence check; the override path
                            // is stored regardless so getState stays stable.
                            await getExtensionFileText(targetExtId, details.path);
                        } catch {
                            // ignore unreadable icon paths
                        }
                    } else if (details.path && typeof details.path === "object") {
                        const keys = Object.keys(details.path).sort();
                        iconValue = keys.length > 0 ? String(details.path[keys[keys.length - 1]]) : "";
                    } else if (details.imageData) {
                        iconValue = "__imageData__";
                    } else {
                        iconValue = undefined;
                    }
                    if (iconValue !== undefined) {
                        this.setActionField(targetExtId, tabId, "iconPath", iconValue);
                    }
                    ok();
                    return;
                }
                case "enable": {
                    const state = this.ensureActionState(targetExtId);
                    if (tabId !== undefined && Number.isFinite(tabId)) {
                        state.enabledTabs.add(tabId);
                        state.disabledTabs.delete(tabId);
                    } else {
                        state.enabled = true;
                        state.disabledTabs.clear();
                    }
                    ok();
                    return;
                }
                case "disable": {
                    const state = this.ensureActionState(targetExtId);
                    if (tabId !== undefined && Number.isFinite(tabId)) {
                        state.disabledTabs.add(tabId);
                        state.enabledTabs.delete(tabId);
                    } else {
                        state.enabled = false;
                        state.enabledTabs.clear();
                    }
                    ok();
                    return;
                }
                case "isenabled":
                    reply(this.actionEnabledFor(targetExtId, tabId));
                    return;
                case "show": {
                    const state = this.ensureActionState(targetExtId);
                    if (tabId !== undefined && Number.isFinite(tabId)) {
                        state.shownTabs.add(tabId);
                    }
                    ok();
                    return;
                }
                case "hide": {
                    const state = this.ensureActionState(targetExtId);
                    if (tabId !== undefined && Number.isFinite(tabId)) {
                        state.shownTabs.delete(tabId);
                    }
                    ok();
                    return;
                }
                case "getusersettings":
                    reply({ isOnToolbar: true });
                    return;
                default:
                    reply({ error: `Unknown action operation: ${op || "(none)"}` });
                    return;
            }
        } catch (error) {
            reply({ error: errorText(error) });
        }
    }

    private async routeAlarms(
        extId: string,
        subAction: string,
        m: AnyRecord,
        payload: AnyRecord,
        reply: (r: any) => void
    ): Promise<void> {
        const ext = extId ? this.extensions.get(extId) : undefined;
        if (!extId || !ext?.enabled) {
            reply({ error: "Extension is not installed or not enabled" });
            return;
        }
        if (!this.hasApiPermission(ext, "alarms")) {
            reply({ error: "unsupported-api: chrome.alarms requires the 'alarms' permission" });
            return;
        }
        const mod: any = alarmsModule as any;
        const createFn: any = mod.createAlarm ?? mod.create;
        const getFn: any = mod.getAlarm ?? mod.get;
        const getAllFn: any = mod.getAllAlarms ?? mod.getAll;
        const clearFn: any = mod.clearAlarm ?? mod.clear;
        const clearAllFn: any = mod.clearAllAlarms ?? mod.clearAll ?? mod.clearAlarmsFor;
        const nameRaw = payload.name ?? m.name;
        const name = nameRaw === null || nameRaw === undefined ? "" : String(nameRaw);
        const op = String(subAction || "").toLowerCase();

        try {
            switch (op) {
                case "create": {
                    const info: AnyRecord = asRecord(
                        payload.alarmInfo ?? payload.info ?? payload.createInfo ?? payload.details
                    );
                    const alarmInfo: AnyRecord = {};
                    if (typeof info.when === "number") alarmInfo.when = info.when;
                    if (typeof info.delayInMinutes === "number") {
                        alarmInfo.delayInMinutes = info.delayInMinutes;
                    }
                    if (typeof info.periodInMinutes === "number") {
                        alarmInfo.periodInMinutes = info.periodInMinutes;
                    }
                    if (typeof createFn !== "function") {
                        reply({ error: "unsupported-api: chrome.alarms.create" });
                        return;
                    }
                    await createFn(extId, name, alarmInfo);
                    reply({ ok: true });
                    return;
                }
                case "get": {
                    if (typeof getFn !== "function") {
                        reply({ error: "unsupported-api: chrome.alarms.get" });
                        return;
                    }
                    const alarm = await getFn(extId, name);
                    reply(alarm ?? null);
                    return;
                }
                case "getall": {
                    if (typeof getAllFn !== "function") {
                        reply({ error: "unsupported-api: chrome.alarms.getAll" });
                        return;
                    }
                    const alarms = await getAllFn(extId);
                    reply(Array.isArray(alarms) ? alarms : []);
                    return;
                }
                case "clear": {
                    if (typeof clearFn !== "function") {
                        reply({ error: "unsupported-api: chrome.alarms.clear" });
                        return;
                    }
                    const cleared = await clearFn(extId, name);
                    reply(Boolean(cleared));
                    return;
                }
                case "clearall": {
                    if (typeof clearAllFn !== "function") {
                        reply({ error: "unsupported-api: chrome.alarms.clearAll" });
                        return;
                    }
                    await clearAllFn(extId);
                    reply({ ok: true });
                    return;
                }
                default:
                    reply({ error: `Unknown alarms operation: ${op || "(none)"}` });
                    return;
            }
        } catch (error) {
            reply({ error: errorText(error) });
        }
    }

    private extractPermissionRequest(
        payload: AnyRecord,
        payloadRaw: any
    ): { permissions: string[]; hostPatterns: string[] } {
        let permissions: string[] = [];
        let hostPatterns: string[] = [];
        const details = asRecord(
            payload.details ?? payload.options ?? payload.request ?? payload.permissionsInfo
        );
        const permsContainer: any =
            payload.permissions && typeof payload.permissions === "object" && !Array.isArray(payload.permissions)
                ? payload.permissions
                : details;
        const permsRaw: any =
            (Array.isArray(payload.permissions) ? payload.permissions : undefined) ??
            permsContainer.permissions ??
            payload.permission ??
            details.permission ??
            (Array.isArray(payloadRaw) ? payloadRaw : undefined);
        const hostsRaw: any =
            payload.origins ??
            payload.hostPatterns ??
            payload.hosts ??
            permsContainer.origins ??
            permsContainer.hostPatterns ??
            details.origins ??
            details.hostPatterns;
        permissions = toStringArray(permsRaw);
        hostPatterns = toStringArray(hostsRaw);
        // Bare string payloads and single-value fields may mix API names and
        // host patterns; split them so validation is uniform.
        const mixed = [...permissions, ...hostPatterns];
        permissions = mixed.filter((value) => !isHostPatternValue(value));
        hostPatterns = mixed.filter((value) => isHostPatternValue(value));
        return { permissions: dedupeStrings(permissions), hostPatterns: dedupeStrings(hostPatterns) };
    }

    private async routePermissions(
        extId: string,
        subAction: string,
        payload: AnyRecord,
        payloadRaw: any,
        reply: (r: any) => void
    ): Promise<void> {
        const ext = extId ? this.extensions.get(extId) : undefined;
        if (!extId || !ext?.enabled) {
            reply({ error: "Extension is not installed or not enabled" });
            return;
        }
        const op = String(subAction || "").toLowerCase();

        try {
            switch (op) {
                case "contains": {
                    const requested = this.extractPermissionRequest(payload, payloadRaw);
                    const grantedHosts = this.effectiveHostPatterns(ext);
                    const permsOk = requested.permissions.every((perm) =>
                        this.hasApiPermission(ext, perm)
                    );
                    const hostsOk = requested.hostPatterns.every((host) =>
                        grantedHosts.includes(host)
                    );
                    reply(Boolean(permsOk && hostsOk));
                    return;
                }
                case "request": {
                    const requested = this.extractPermissionRequest(payload, payloadRaw);
                    const optional = this.declaredOptionalPermissions(ext);
                    const effectiveHosts = this.effectiveHostPatterns(ext);
                    const invalidPerms = requested.permissions.filter(
                        (perm) =>
                            !optional.permissions.includes(perm) &&
                            !this.hasApiPermission(ext, perm)
                    );
                    const invalidHosts = requested.hostPatterns.filter(
                        (host) =>
                            !optional.hostPatterns.includes(host) &&
                            !effectiveHosts.includes(host)
                    );
                    if (invalidPerms.length > 0 || invalidHosts.length > 0) {
                        reply(false);
                        return;
                    }
                    const confirm: any = (this.callbacks as any).confirmPermissions;
                    if (typeof confirm !== "function") {
                        reply(false);
                        return;
                    }
                    let approved = false;
                    try {
                        approved = Boolean(
                            await confirm(extId, requested.permissions, requested.hostPatterns)
                        );
                    } catch {
                        approved = false;
                    }
                    if (!approved) {
                        reply(false);
                        return;
                    }
                    const newPerms = dedupeStrings([
                        ...this.grantedPermissionsList(ext),
                        ...requested.permissions
                    ]);
                    const newHosts = dedupeStrings([
                        ...this.grantedHostPatternsList(ext),
                        ...requested.hostPatterns
                    ]);
                    this.persistGrantedPermissions(extId, newPerms, newHosts);
                    reply(true);
                    return;
                }
                case "remove": {
                    const requested = this.extractPermissionRequest(payload, payloadRaw);
                    const granted = new Set(this.grantedPermissionsList(ext));
                    for (const perm of requested.permissions) granted.delete(perm);
                    const grantedHosts = new Set(this.grantedHostPatternsList(ext));
                    for (const host of requested.hostPatterns) grantedHosts.delete(host);
                    this.persistGrantedPermissions(
                        extId,
                        [...granted],
                        [...grantedHosts]
                    );
                    reply(true);
                    return;
                }
                case "getall": {
                    reply({
                        permissions: dedupeStrings([
                            ...this.requiredApiPermissions(ext),
                            ...this.grantedPermissionsList(ext)
                        ]),
                        origins: this.effectiveHostPatterns(ext)
                    });
                    return;
                }
                case "onadded":
                case "onremoved":
                    // Events are delivered by the shim's local event objects.
                    reply({ ok: true });
                    return;
                default:
                    reply({ error: `Unknown permissions operation: ${op || "(none)"}` });
                    return;
            }
        } catch (error) {
            reply({ error: errorText(error) });
        }
    }

    private async routeScripting(
        extId: string,
        subAction: string,
        m: AnyRecord,
        payload: AnyRecord,
        payloadRaw: any,
        reply: (r: any) => void
    ): Promise<void> {
        const op = (
            subAction ||
            String(payload.op ?? payload.action ?? payload.method ?? "")
                .split(".")
                .pop() ||
            ""
        ).toLowerCase();
        const options: AnyRecord = asRecord(payload.options ?? payload.details ?? m.options ?? payload);
        const tabIdRaw =
            options.tabId ??
            asRecord(options.target).tabId ??
            payload.tabId ??
            asRecord(payload.target).tabId ??
            m.tabId;
        const tabId = Number(tabIdRaw);

        const targetRecord: AnyRecord = asRecord(options.target ?? payload.target);
        const frameIdsRaw: any =
            targetRecord.frameIds ?? options.frameIds ?? payload.frameIds;
        const allFrames = Boolean(
            options.allFrames ?? targetRecord.allFrames ?? payload.allFrames
        );
        const singleFrameRaw: any =
            targetRecord.frameId ?? options.frameId ?? payload.frameId;
        const frameIds: Array<number | undefined> =
            Array.isArray(frameIdsRaw) && frameIdsRaw.length > 0
                ? frameIdsRaw.map((value: any) => {
                      const numeric = Number(value);
                      return Number.isFinite(numeric) ? numeric : undefined;
                  })
                : allFrames
                  ? [undefined]
                  : [
                        singleFrameRaw === undefined || singleFrameRaw === null
                            ? undefined
                            : Number(singleFrameRaw)
                    ];
        const frameLabel = (frameId: number | undefined): number =>
            frameId === undefined || !Number.isFinite(frameId) ? 0 : frameId;

        const resolveTab = async (label: string): Promise<void> => {
            if (!Number.isFinite(tabId)) throw new Error(`Missing tabId for ${label}`);
            const tabs = await this.callbacks.queryTabs({ id: tabId } as any);
            if (!Array.isArray(tabs) || tabs.length === 0) {
                throw new Error(`No tab with id: ${tabId}`);
            }
        };

        // The 'scripting' permission is required first; an activeTab grant
        // only substitutes for host-permission access to the active tab.
        const authorizeTab = async (label: string): Promise<boolean> => {
            const extRecord = this.extensions.get(extId);
            if (!extRecord?.enabled) return false;
            if (!this.hasApiPermission(extRecord, "scripting")) return false;
            await resolveTab(label);
            const tabs = await this.callbacks.queryTabs({ id: tabId } as any);
            const tab = Array.isArray(tabs) ? tabs[0] : undefined;
            if (!tab) return false;
            if (this.hasApiPermission(extRecord, "activeTab") && tab.active) return true;
            return this.effectiveHostAccess(extRecord, String(tab.url ?? ""));
        };

        const permissionError =
            "unsupported-api: chrome.scripting requires the 'scripting' permission and host access to this tab";

        const readCssTexts = async (): Promise<string[] | null> => {
            const files = toStringArray(
                options.files ?? payload.files ?? options.file ?? payload.file
            );
            if (files.length > 0) {
                const texts: string[] = [];
                for (const file of files) {
                    let text: string | null = null;
                    try {
                        text = await getExtensionFileText(extId, file);
                    } catch {
                        text = null;
                    }
                    if (typeof text !== "string") return null;
                    texts.push(text);
                }
                return texts;
            }
            const inline = options.css ?? options.code ?? payload.css ?? payload.code;
            if (typeof inline === "string" && inline.length > 0) return [inline];
            return [];
        };

        try {
            switch (op) {
                case "executescript": {
                    if (typeof this.callbacks.executeInTab !== "function") {
                        reply({ error: "unsupported-api: chrome.scripting.executeScript" });
                        return;
                    }
                    if (!(await authorizeTab("scripting.executeScript"))) {
                        reply({ error: permissionError });
                        return;
                    }
                    const funcValue: any = options.func ?? payload.func;
                    const funcSourceRaw: any =
                        options.funcSource ??
                        payload.funcSource ??
                        (typeof funcValue === "string"
                            ? funcValue
                            : typeof funcValue === "function"
                              ? String(funcValue)
                              : undefined);
                    const hasFunc =
                        typeof funcSourceRaw === "string" && funcSourceRaw.trim().length > 0;
                    const codeValue: any =
                        typeof options.code === "string" && options.code.length > 0
                            ? options.code
                            : typeof payload.code === "string" && payload.code.length > 0
                              ? payload.code
                              : undefined;
                    const hasCode = typeof codeValue === "string";
                    const filesList = toStringArray(
                        options.files ?? payload.files ?? options.file ?? payload.file
                    );
                    const hasFiles = filesList.length > 0;
                    const modeCount = [hasFunc, hasCode, hasFiles].filter(Boolean).length;
                    if (modeCount !== 1) {
                        reply({
                            error:
                                "Exactly one of 'func', 'code', or 'files' must be specified for scripting.executeScript"
                        });
                        return;
                    }

                    let fileTexts: string[] = [];
                    if (hasFiles) {
                        for (const file of filesList) {
                            let text: string | null = null;
                            try {
                                text = await getExtensionFileText(extId, file);
                            } catch {
                                text = null;
                            }
                            if (typeof text !== "string") {
                                reply({ error: `Could not load file: ${file}` });
                                return;
                            }
                            fileTexts.push(text);
                        }
                    }

                    const execute = this.callbacks.executeInTab.bind(this.callbacks);
                    const results: Array<{ frameId: number; result: any }> = [];
                    for (const frameId of frameIds) {
                        if (hasFunc) {
                            const argsValue: any = options.args ?? payload.args ?? [];
                            let argsJson: string;
                            try {
                                argsJson =
                                    JSON.stringify(Array.isArray(argsValue) ? argsValue : [argsValue]) ??
                                    "[]";
                            } catch {
                                argsJson = "[]";
                            }
                            argsJson = argsJson
                                .replace(/</g, "\\u003c")
                                .replace(/>/g, "\\u003e")
                                .replace(/&/g, "\\u0026")
                                .replace(/\u2028/g, "\\u2028")
                                .replace(/\u2029/g, "\\u2029");
                            const wrapper = `(async()=>{try{return {ok:true,value:await (${funcSourceRaw})(...${argsJson})}}catch(e){return {ok:false,error:String(e)}}})()`;
                            const raw = await execute(tabId, wrapper, frameId);
                            if (
                                raw &&
                                typeof raw === "object" &&
                                "ok" in (raw as AnyRecord)
                            ) {
                                const wrapped: AnyRecord = raw as AnyRecord;
                                if (wrapped.ok === false) {
                                    reply({
                                        error: String(wrapped.error ?? "Script execution failed")
                                    });
                                    return;
                                }
                                results.push({
                                    frameId: frameLabel(frameId),
                                    result: wrapped.value
                                });
                            } else {
                                results.push({ frameId: frameLabel(frameId), result: raw });
                            }
                        } else if (hasFiles) {
                            let last: any = undefined;
                            for (const text of fileTexts) {
                                last = await execute(tabId, text, frameId);
                            }
                            results.push({ frameId: frameLabel(frameId), result: last });
                        } else {
                            const raw = await execute(tabId, codeValue, frameId);
                            results.push({ frameId: frameLabel(frameId), result: raw });
                        }
                    }
                    reply(results);
                    return;
                }
                case "insertcss": {
                    if (typeof this.callbacks.insertCssInTab !== "function") {
                        reply({ error: "unsupported-api: chrome.scripting.insertCSS" });
                        return;
                    }
                    if (!(await authorizeTab("scripting.insertCSS"))) {
                        reply({ error: permissionError });
                        return;
                    }
                    const texts = await readCssTexts();
                    if (texts === null) {
                        reply({ error: "Could not load CSS file for scripting.insertCSS" });
                        return;
                    }
                    if (texts.length === 0) {
                        reply({ error: "Missing CSS or files for scripting.insertCSS" });
                        return;
                    }
                    const origin =
                        typeof options.origin === "string" ? options.origin : undefined;
                    for (const frameId of frameIds) {
                        await this.callbacks.insertCssInTab(tabId, texts, frameId, origin);
                    }
                    reply({ ok: true });
                    return;
                }
                case "removecss": {
                    const removeCss: any = (this.callbacks as any).removeCssInTab;
                    if (typeof removeCss !== "function") {
                        reply({ error: "unsupported-api: chrome.scripting.removeCSS" });
                        return;
                    }
                    if (!(await authorizeTab("scripting.removeCSS"))) {
                        reply({ error: permissionError });
                        return;
                    }
                    const texts = await readCssTexts();
                    if (texts === null) {
                        reply({ error: "Could not load CSS file for scripting.removeCSS" });
                        return;
                    }
                    if (texts.length === 0) {
                        reply({ error: "Missing CSS or files for scripting.removeCSS" });
                        return;
                    }
                    for (const frameId of frameIds) {
                        await removeCss(tabId, texts, frameId);
                    }
                    reply({ ok: true });
                    return;
                }
                case "registercontentscripts":
                case "updatecontentscripts": {
                    const extRecord = this.extensions.get(extId);
                    if (!extRecord?.enabled) {
                        reply({ error: "Extension is not installed or not enabled" });
                        return;
                    }
                    const scriptsRaw: any =
                        options.scripts ??
                        payload.scripts ??
                        (Array.isArray(payloadRaw) ? payloadRaw : undefined) ??
                        (Array.isArray(options as any) ? options : []);
                    const scriptsList: AnyRecord[] = (
                        Array.isArray(scriptsRaw) ? scriptsRaw : []
                    ).map((entry: any) => asRecord(entry));
                    for (const script of scriptsList) {
                        if (typeof script.id !== "string" || script.id.length === 0) {
                            reply({
                                error: "Content script id is required for scripting.registerContentScripts"
                            });
                            return;
                        }
                    }
                    let registry = this.registeredScripts.get(extId);
                    if (!registry) {
                        registry = new Map<string, AnyRecord>();
                        this.registeredScripts.set(extId, registry);
                    }
                    if (op === "registercontentscripts") {
                        for (const script of scriptsList) {
                            if (registry.has(String(script.id))) {
                                reply({
                                    error: `Duplicate content script id: ${String(script.id)}`
                                });
                                return;
                            }
                        }
                    }
                    for (const script of scriptsList) {
                        registry.set(String(script.id), { ...script });
                    }
                    reply({ ok: true });
                    return;
                }
                case "unregistercontentscripts": {
                    const registry = this.registeredScripts.get(extId);
                    const idsRaw: any =
                        options.ids ?? payload.ids ?? options.id ?? payload.id;
                    if (registry) {
                        if (idsRaw === undefined || idsRaw === null) {
                            registry.clear();
                        } else {
                            for (const id of toStringArray(idsRaw)) registry.delete(id);
                        }
                    }
                    reply({ ok: true });
                    return;
                }
                case "getregisteredcontentscripts": {
                    const registry = this.registeredScripts.get(extId);
                    const filterRaw: any = options.ids ?? payload.ids;
                    const filterIds =
                        filterRaw === undefined || filterRaw === null
                            ? null
                            : new Set(toStringArray(filterRaw));
                    const scripts = registry ? [...registry.values()] : [];
                    const filtered = filterIds
                        ? scripts.filter((script) => filterIds.has(String(script.id)))
                        : scripts;
                    reply(
                        filtered.map((script) => {
                            const out: AnyRecord = {
                                id: String(script.id),
                                js: toStringArray(script.js),
                                css: toStringArray(script.css),
                                matches: toStringArray(script.matches),
                                world: script.world ?? "ISOLATED",
                                runAt: script.runAt ?? script.run_at ?? "document_idle",
                                allFrames: Boolean(script.allFrames ?? script.all_frames)
                            };
                            const excludeMatches = toStringArray(
                                script.exclude_matches ?? script.excludeMatches
                            );
                            if (excludeMatches.length > 0) out.excludeMatches = excludeMatches;
                            if (script.match_about_blank ?? script.matchAboutBlank) {
                                out.matchAboutBlank = Boolean(
                                    script.match_about_blank ?? script.matchAboutBlank
                                );
                            }
                            if (Array.isArray(script.frameIds)) out.frameIds = script.frameIds;
                            if (script.persistAcrossSessions !== undefined) {
                                out.persistAcrossSessions = Boolean(script.persistAcrossSessions);
                            }
                            return out;
                        })
                    );
                    return;
                }
                default:
                    reply({ error: `Unknown scripting operation: ${op || "(none)"}` });
                    return;
            }
        } catch (error) {
            reply({ error: errorText(error) });
        }
    }

    // -- MV2 long-lived ports -------------------------------------------------

    private postToBackgroundHandle(handle: any, message: any): boolean {
        if (!handle) return false;
        try {
            if (typeof handle.postMessage === "function") {
                handle.postMessage(message);
                return true;
            }
            if (typeof handle.post === "function") {
                handle.post(message);
                return true;
            }
            if (typeof handle.sendMessage === "function") {
                handle.sendMessage(message);
                return true;
            }
            if (typeof handle.send === "function") {
                handle.send(message);
                return true;
            }
            if (typeof handle === "function") {
                handle(message);
                return true;
            }
        } catch {
            return false;
        }
        return false;
    }

    private backgroundHandleFor(extId: string): any {
        if (!extId) return undefined;
        return this.workers.get(extId) ?? undefined;
    }

    private portIdOfValue(value: any): string {
        if (typeof value === "string") return value;
        if (value && typeof value === "object") {
            return firstString(value.id, value.portId, value.port_id, value.portID);
        }
        return "";
    }

    private parsePortPair(result: any): { clientId: string; serverId: string } | null {
        if (Array.isArray(result) && result.length >= 2) {
            const clientId = this.portIdOfValue(result[0]);
            const serverId = this.portIdOfValue(result[1]);
            if (clientId && serverId && clientId !== serverId) return { clientId, serverId };
            return null;
        }
        if (!result || typeof result !== "object") return null;
        const r: AnyRecord = result;
        if (r.pair && typeof r.pair === "object") return this.parsePortPair(r.pair);
        let clientId =
            firstString(r.clientId, r.client_id, r.clientPortId) ||
            this.portIdOfValue(r.client) ||
            this.portIdOfValue(r.clientPort);
        let serverId =
            firstString(r.serverId, r.server_id, r.serverPortId) ||
            this.portIdOfValue(r.server) ||
            this.portIdOfValue(r.serverPort);
        if ((!clientId || !serverId) && Array.isArray(r.ports) && r.ports.length >= 2) {
            clientId = clientId || this.portIdOfValue(r.ports[0]);
            serverId = serverId || this.portIdOfValue(r.ports[1]);
        }
        if (!serverId && (r.peerId || r.peerPortId)) {
            clientId = clientId || this.portIdOfValue(r);
            serverId = firstString(r.peerId, r.peerPortId);
        }
        if (clientId && serverId && clientId !== serverId) return { clientId, serverId };
        return null;
    }

    private createPortPair(
        extId: string,
        name: string,
        sender: AnyRecord
    ): { clientId: string; serverId: string } {
        const registry: any = this.portRegistry;
        if (registry) {
            // PortRegistry.connect({ extId, name, senderTabId, senderUrl })
            // -> { client, server } (see ./mv2/ports).
            if (typeof registry.connect === "function") {
                try {
                    const senderTabId =
                        typeof sender.tabId === "number" && Number.isFinite(sender.tabId)
                            ? sender.tabId
                            : typeof asRecord(sender.tab).id === "number" &&
                                Number.isFinite(asRecord(sender.tab).id)
                              ? (asRecord(sender.tab).id as number)
                              : undefined;
                    const senderUrl =
                        typeof sender.url === "string"
                            ? sender.url
                            : typeof asRecord(sender.tab).url === "string"
                              ? (asRecord(sender.tab).url as string)
                              : undefined;
                    const parsed = this.parsePortPair(
                        registry.connect({ extId, name, senderTabId, senderUrl })
                    );
                    if (parsed) return parsed;
                } catch {
                    // fall through to the generic attempts / fallback ids
                }
            }
            for (const method of [
                "createPair",
                "createConnection",
                "connect",
                "createPortPair",
                "createPorts",
                "openPair",
                "pair"
            ]) {
                if (typeof registry[method] !== "function") continue;
                const argSets: any[][] = [
                    [{ extId, extensionId: extId, name, sender }],
                    [extId, name],
                    []
                ];
                for (const args of argSets) {
                    try {
                        const parsed = this.parsePortPair(registry[method](...args));
                        if (parsed) return parsed;
                    } catch {
                        // try the next calling convention
                    }
                }
                break;
            }
        }
        const rand = (): string => {
            try {
                const cryptoObj: any = (globalThis as any).crypto;
                if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
                    return cryptoObj.randomUUID();
                }
            } catch {
                // fall through
            }
            return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        };
        return { clientId: `port-client-${rand()}`, serverId: `port-server-${rand()}` };
    }

    private peerPortId(portId: string): string {
        const entry = this.portSides.get(portId);
        if (entry?.peerId) return entry.peerId;
        for (const [id, side] of this.portSides) {
            if (side.peerId === portId) return id;
        }
        const registry: any = this.portRegistry;
        if (registry) {
            for (const method of ["getPeer", "peerOf", "peer", "getPort", "lookup", "get"]) {
                if (typeof registry[method] !== "function") continue;
                try {
                    const found = registry[method](portId);
                    const peer = firstString(
                        found?.peerPortId,
                        found?.peerId,
                        found?.peer_id,
                        this.portIdOfValue(found?.peer)
                    );
                    if (peer && peer !== portId) return peer;
                } catch {
                    // ignore
                }
            }
        }
        return "";
    }

    private disconnectPortPair(portId: string, peerId: string): void {
        this.tryRegistryDisconnect(portId);
        if (peerId && peerId !== portId) this.tryRegistryDisconnect(peerId);
        this.portSides.delete(portId);
        if (peerId) this.portSides.delete(peerId);
    }

    private portIdOfMessage(m: AnyRecord, payload: AnyRecord): string {
        return firstString(
            payload.portId,
            m.portId,
            payload.port_id,
            m.port_id,
            payload.portID,
            payload.id
        );
    }

    private resolveSourcePortId(m: AnyRecord, payload: AnyRecord, portId: string): string {
        // Content-shim port traffic carries its shim-local id as
        // `localPortId` (its `portId` field is the destination), while
        // background traffic carries the source server port id as `portId`.
        // Resolve the source port so registry routing works for both.
        const localId = firstString(payload.localPortId, m.localPortId);
        if (localId) {
            for (const [id, side] of this.portSides) {
                if (side.side === "client" && side.localPortId === localId) return id;
            }
        }
        return portId;
    }

    private portMessageOf(m: AnyRecord, payload: AnyRecord, payloadRaw: any): any {
        if (payload.message !== undefined) return payload.message;
        if (m.message !== undefined) return m.message;
        if (payload.data !== undefined) return payload.data;
        if (payload.msg !== undefined) return payload.msg;
        if (
            typeof payloadRaw === "string" ||
            typeof payloadRaw === "number" ||
            typeof payloadRaw === "boolean"
        ) {
            return payloadRaw;
        }
        const stripped = stripEnvelope(payload);
        delete stripped.portId;
        delete stripped.port_id;
        delete stripped.id;
        return Object.keys(stripped).length > 0 ? stripped : payloadRaw;
    }

    private routePortConnect(
        extId: string,
        m: AnyRecord,
        payloadRaw: any,
        payload: AnyRecord,
        sender: AnyRecord,
        replyOk: (value?: any) => void,
        reply: (r: any) => void
    ): void {
        const targetExtId = extId;
        const name =
            firstString(payload.name, payload.portName, m.name) ||
            (typeof payloadRaw === "string" ? payloadRaw : "");
        const senderOut: AnyRecord =
            sender && Object.keys(sender).length > 0
                ? { ...sender }
                : { extId: targetExtId, extensionId: targetExtId, id: targetExtId };
        if (m.tabId !== undefined && senderOut.tab === undefined) {
            senderOut.tab = {
                id: m.tabId,
                ...(senderOut.url ? { url: senderOut.url } : {})
            };
        }
        if (m.tab !== undefined && senderOut.tab === undefined) senderOut.tab = m.tab;

        const { clientId, serverId } = this.createPortPair(targetExtId, name, senderOut);
        const localPortId = firstString(payload.portId, m.portId);
        this.portSides.set(clientId, {
            side: "client",
            extId: targetExtId,
            peerId: serverId,
            name,
            ...(localPortId ? { localPortId } : {})
        });
        this.portSides.set(serverId, {
            side: "server",
            extId: targetExtId,
            peerId: clientId,
            name
        });

        const handle = this.backgroundHandleFor(targetExtId);
        const delivered = handle
            ? this.postToBackgroundHandle(handle, {
                  ns: EXT_MESSAGE_NS,
                  extId: targetExtId,
                  kind: "port-connect",
                  payload: { portId: serverId, name, sender: senderOut }
              })
            : false;
        if (!delivered) {
            this.disconnectPortPair(clientId, serverId);
            reply({
                error: `No background worker for extension: ${targetExtId || "(unknown)"}`
            });
            return;
        }
        replyOk({
            ns: EXT_MESSAGE_NS,
            extId: targetExtId,
            kind: "port-connected",
            payload: { portId: clientId, peerPortId: serverId }
        });
    }

    private routePortMessage(
        extId: string,
        m: AnyRecord,
        payloadRaw: any,
        payload: AnyRecord,
        replyOk: (value?: any) => void,
        reply: (r: any) => void
    ): void {
        const portId = this.portIdOfMessage(m, payload);
        if (!portId) {
            reply({ error: "Missing portId for port-message" });
            return;
        }
        const message = this.portMessageOf(m, payload, payloadRaw);
        const sourcePortId = this.resolveSourcePortId(m, payload, portId);
        // Route via the registry (PortRegistry.routeMessage); fall back to
        // the host-side side map when the registry has no such pair.
        let peerId = "";
        try {
            const routed = this.portRegistry?.routeMessage?.(sourcePortId, message);
            if (routed && typeof routed.toPortId === "string") peerId = routed.toPortId;
        } catch {
            // fall through to the side map
        }
        if (!peerId) peerId = this.peerPortId(sourcePortId);
        if (!peerId && sourcePortId !== portId) peerId = this.peerPortId(portId);
        if (!peerId) {
            reply({ error: `Unknown port: ${portId}` });
            return;
        }

        const peerEntry = this.portSides.get(peerId);
        const sourceEntry = this.portSides.get(sourcePortId);
        if (sourceEntry && extId && sourceEntry.extId !== extId) {
            reply({ error: "Port does not belong to this extension" });
            return;
        }
        const peerSide: "client" | "server" =
            peerEntry?.side ??
            (sourceEntry ? (sourceEntry.side === "client" ? "server" : "client") : "server");

        if (peerSide === "server") {
            const handle = this.backgroundHandleFor(peerEntry?.extId || extId);
            if (
                !handle ||
                !this.postToBackgroundHandle(handle, {
                    ns: EXT_MESSAGE_NS,
                    extId: peerEntry?.extId || extId,
                    kind: "port-message",
                    payload: { portId: peerId, message }
                })
            ) {
                reply({
                    error: `No background worker for extension: ${
                        peerEntry?.extId || extId || "(unknown)"
                    }`
                });
            }
            return;
        }
        // Client peer: reply through the sender's reply channel, keeping the
        // envelope id correlation the existing reply mechanisms provide.
        replyOk({
            ns: EXT_MESSAGE_NS,
            extId: peerEntry?.extId || extId,
            kind: "port-message",
            payload: { portId: peerId, message }
        });
    }

    private routePortDisconnect(
        extId: string,
        m: AnyRecord,
        payload: AnyRecord,
        replyOk: (value?: any) => void
    ): void {
        const portId = this.portIdOfMessage(m, payload);
        if (!portId) return;
        const sourcePortId = this.resolveSourcePortId(m, payload, portId);
        let peerId = this.peerPortId(sourcePortId);
        if (!peerId && sourcePortId !== portId) peerId = this.peerPortId(portId);
        const peerEntry = peerId ? this.portSides.get(peerId) : undefined;
        const sourceEntry = this.portSides.get(sourcePortId);
        if (sourceEntry && extId && sourceEntry.extId !== extId) return;
        const peerSide: "client" | "server" =
            peerEntry?.side ??
            (sourceEntry ? (sourceEntry.side === "client" ? "server" : "client") : "server");

        this.disconnectPortPair(sourcePortId, peerId);
        if (portId !== sourcePortId && portId !== peerId) {
            this.portSides.delete(portId);
        }
        if (!peerId) return;
        if (peerSide === "server") {
            const handle = this.backgroundHandleFor(peerEntry?.extId || extId);
            if (handle) {
                this.postToBackgroundHandle(handle, {
                    ns: EXT_MESSAGE_NS,
                    extId: peerEntry?.extId || extId,
                    kind: "port-disconnect",
                    payload: { portId: peerId }
                });
            }
            return;
        }
        replyOk({
            ns: EXT_MESSAGE_NS,
            extId: peerEntry?.extId || extId,
            kind: "port-disconnect",
            payload: { portId: peerId }
        });
    }

    private async routeRuntimeMessage(
        extId: string,
        m: AnyRecord,
        payloadRaw: any,
        payload: AnyRecord,
        sender: AnyRecord,
        reply: (r: any) => void,
        replyOk: (value?: any) => void,
        replyErr: (error: any) => void
    ): Promise<void> {
        let worker: any = extId ? this.workers.get(extId) : undefined;
        let targetExtId = extId;
        if (!worker && extId) {
            const ext = this.extensions.get(extId);
            if (ext?.enabled && this.hasBackground(ext)) {
                worker = await this.ensureWorker(extId);
            }
        }
        if (!worker && this.workers.size === 1) {
            const [onlyId, onlyWorker] = Array.from(this.workers.entries())[0];
            worker = onlyWorker;
            targetExtId = onlyId;
        }
        if (!worker) {
            reply({ error: "Receiving end does not exist." });
            return;
        }

        const stripped = stripEnvelope(payload);
        const message: any =
            m.message ??
            payload.message ??
            payload.msg ??
            (typeof payloadRaw === "string" ||
            typeof payloadRaw === "number" ||
            typeof payloadRaw === "boolean"
                ? payloadRaw
                : Object.keys(stripped).length > 0
                  ? stripped
                  : (payloadRaw ?? m.data ?? m.params));

        const senderOut: AnyRecord =
            sender && Object.keys(sender).length > 0
                ? { ...sender }
                : {
                      id: targetExtId,
                      extId: targetExtId,
                      extensionId: targetExtId,
                      frameId: 0
                  };
        if (senderOut.frameId === undefined) senderOut.frameId = 0;
        if (m.tabId !== undefined && senderOut.tab === undefined) {
            senderOut.tab = {
                id: m.tabId,
                ...(senderOut.url ? { url: senderOut.url } : {})
            };
        }
        if (m.tab !== undefined && senderOut.tab === undefined) senderOut.tab = m.tab;

        // Deliver using the shared postMessage protocol from ./messaging.
        // The sender rides both the envelope (ExtMessage.sender) and, for
        // object payloads, payload.sender.
        let workerPayload: any = payloadRaw !== undefined ? payloadRaw : message;
        if (
            workerPayload &&
            typeof workerPayload === "object" &&
            !Array.isArray(workerPayload) &&
            !("sender" in workerPayload)
        ) {
            workerPayload = { ...workerPayload, sender: senderOut };
        }
        const envelope = makeExtMessage(
            targetExtId,
            "runtime-message",
            workerPayload,
            senderOut as any
        );

        // Hold the sender's reply open for the worker's sendResponse
        // (posted back as kind "runtime-message-result" with this envelope
        // id). Live shims auto-respond (undefined) when no listener keeps
        // the channel open, so a timeout here means a dead/unresponsive
        // worker: settle with Chrome's receiving-end error instead of a
        // fake delivered ack.
        let timer: any = null;
        try {
            timer = setTimeout(() => {
                if (this.pendingRuntime.delete(envelope.id)) {
                    reply({ error: "Receiving end does not exist." });
                }
            }, RUNTIME_MESSAGE_TIMEOUT_MS);
        } catch {
            timer = null;
        }
        this.pendingRuntime.set(envelope.id, {
            ok: replyOk,
            err: replyErr,
            timer,
            extId: targetExtId
        });

        try {
            if (!this.postToBackgroundHandle(worker, envelope)) {
                this.pendingRuntime.delete(envelope.id);
                try {
                    if (timer) clearTimeout(timer);
                } catch {
                    // ignore
                }
                reply({ error: `Background worker for ${targetExtId} cannot receive messages` });
                return;
            }
        } catch (error) {
            this.pendingRuntime.delete(envelope.id);
            try {
                if (timer) clearTimeout(timer);
            } catch {
                // ignore
            }
            reply({ error: errorText(error) });
        }
    }
}
