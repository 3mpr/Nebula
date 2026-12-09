import type { ExtensionManifest, InstalledExtension, StorageAreaName } from "./types";
import { getExtensionFileText, listExtensions } from "./store";
import { clearStorage, getStorage, removeStorage, setStorage } from "./storageAreas";
import { matchPattern } from "./matchPattern";
import { contentScriptShimSource } from "./contentShim";
import { startBackgroundWorker } from "./backgroundWorker";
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
    removeTab(id: number): Promise<void>;
    openPopup(extId: string): void;
}

type AnyRecord = Record<string, any>;

interface NormalizedExtension {
    id: string;
    record: InstalledExtension;
    manifest: ExtensionManifest;
    enabled: boolean;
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
    return {
        id: String(rawId),
        record: record as InstalledExtension,
        manifest,
        enabled: enabledRaw === undefined ? true : Boolean(enabledRaw)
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
        { ok: (value?: any) => void; err: (error: any) => void; timer: any }
    >();
    private disposed = false;
    // Extensions whose content scripts were injected into each document;
    // used to validate message senders (see handleExtMessage).
    private readonly appliedExtsByDoc = new WeakMap<Document, Set<string>>();

    constructor(callbacks: ExtensionHostCallbacks) {
        this.callbacks = callbacks;
    }

    async start(): Promise<void> {
        this.disposed = false;
        const extensions = await this.loadExtensions();
        for (const extension of extensions) {
            if (!extension.enabled) continue;
            try {
                await this.startWorkerFor(extension);
            } catch (error) {
                console.error(
                    `[extensions] Failed to start background worker for ${extension.id}: ${errorText(error)}`
                );
            }
        }
    }

    async reload(extId: string): Promise<void> {
        if (this.disposed || !extId) return;
        this.stopWorker(extId);
        const extensions = await this.loadExtensions();
        const extension =
            extensions.find((entry) => entry.id === extId) ?? this.extensions.get(extId);
        if (!extension || !extension.enabled) {
            this.extensions.delete(extId);
            return;
        }
        this.extensions.set(extId, extension);
        try {
            await this.startWorkerFor(extension);
        } catch (error) {
            console.error(
                `[extensions] Failed to restart background worker for ${extId}: ${errorText(error)}`
            );
        }
    }

    async applyContentScripts(tab: {
        url: string;
        frameWindow?: Window | null;
        frameDocument?: Document | null;
    }): Promise<void> {
        let doc: Document | null = null;
        try {
            doc = tab?.frameDocument ?? null;
        } catch {
            doc = null;
        }
        if (!doc && tab?.frameWindow) {
            try {
                doc = tab.frameWindow.document ?? null;
            } catch {
                doc = null;
            }
        }
        if (!doc) return;

        let url = firstString(tab?.url);
        if (!url) {
            try {
                url = firstString(doc.location?.href);
            } catch {
                url = "";
            }
        }
        if (!url && tab?.frameWindow) {
            try {
                url = firstString(tab.frameWindow.location?.href);
            } catch {
                url = "";
            }
        }
        if (!url) return;

        if (this.extensions.size === 0) {
            await this.loadExtensions();
        }

        for (const extension of this.extensions.values()) {
            if (!extension.enabled) continue;
            try {
                await this.applyExtensionContentScripts(extension, doc, url);
            } catch (error) {
                console.error(
                    `[extensions] Failed to apply content scripts for ${extension.id}: ${errorText(error)}`
                );
            }
        }
    }

    async handleExtMessage(
        msg: any,
        reply: (r: any) => void,
        sourceDocument?: Document | null
    ): Promise<void> {
        if (sourceDocument) {
            const extId = typeof msg?.extId === "string" ? msg.extId : "";
            const applied = this.appliedExtsByDoc.get(sourceDocument);
            if (!extId || !applied?.has(extId)) {
                try {
                    reply({
                        ns: EXT_MESSAGE_NS,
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
        await this.handleExtMessageInternal(msg, reply, undefined, undefined);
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
        for (const extId of Array.from(this.workers.keys())) {
            this.stopWorker(extId);
        }
        this.workers.clear();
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
        this.extensions.clear();
        for (const record of list) {
            const normalized = normalizeExtension(record);
            if (normalized) this.extensions.set(normalized.id, normalized);
        }
        return Array.from(this.extensions.values());
    }

    private stopWorker(extId: string): void {
        const handle = this.workers.get(extId);
        if (handle !== undefined) {
            this.workers.delete(extId);
            stopWorkerHandle(handle);
        }
    }

    private async startWorkerFor(extension: NormalizedExtension): Promise<void> {
        if (this.disposed) return;
        this.stopWorker(extension.id);

        const manifest = extension.manifest;
        const background = asRecord(manifest.background);
        const serviceWorkerPath = firstString(
            background.service_worker,
            background.serviceWorker,
            manifest.service_worker,
            manifest.serviceWorker,
            manifest.serviceWorkerPath
        );
        if (!serviceWorkerPath) return;

        let source: string | null = null;
        try {
            source = await getExtensionFileText(extension.id, serviceWorkerPath);
        } catch {
            source = null;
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
            const replyFn: any =
                typeof b === "function" ? b : typeof a === "function" ? a : undefined;
            const senderHint = typeof b === "function" ? a : undefined;
            return this.handleExtMessageInternal(msg, replyFn, extension.id, senderHint);
        };

        const options = {
            extId: extension.id,
            extensionId: extension.id,
            id: extension.id,
            extension: extension.record,
            record: extension.record,
            manifest,
            serviceWorker: serviceWorkerPath,
            serviceWorkerPath,
            source,
            code: source,
            getFileText: readFile,
            getExtensionFileText: readFile,
            getFile: readFile,
            readFile,
            onMessage,
            onmessage: onMessage
        };

        const starter: any = startBackgroundWorker as any;
        let handle: any;
        try {
            // Options-object starters take a single argument; a starter declared
            // with 3+ parameters is assumed to be positional
            // (extId, source, onMessage).
            handle =
                starter.length >= 3 ? starter(extension.id, source, onMessage) : starter(options);
            if (handle && typeof handle.then === "function") handle = await handle;
        } catch (error) {
            console.error(
                `[extensions] startBackgroundWorker failed for ${extension.id}: ${errorText(error)}`
            );
            return;
        }
        if (handle) this.workers.set(extension.id, handle);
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

    private shimSourceFor(extension: NormalizedExtension): string {
        try {
            return contentScriptShimSource(extension.id) ?? "";
        } catch {
            return "";
        }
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
        doc: Document,
        url: string
    ): Promise<void> {
        const manifest = extension.manifest;
        const rules: any[] = Array.isArray(manifest.content_scripts)
            ? manifest.content_scripts
            : Array.isArray(manifest.contentScripts)
              ? manifest.contentScripts
              : [];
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

        for (let ruleIndex = 0; ruleIndex < rules.length; ruleIndex++) {
            const rule = asRecord(rules[ruleIndex]);
            const matches = toStringArray(rule.matches);
            if (matches.length === 0) continue;
            if (!matches.some((pattern) => this.matchesPattern(pattern, url))) continue;

            const excludeMatches = toStringArray(rule.exclude_matches ?? rule.excludeMatches);
            if (excludeMatches.some((pattern) => this.matchesPattern(pattern, url))) continue;

            // MAIN-world content scripts would run unsandboxed in the page
            // realm with full host access; v1 supports ISOLATED only.
            if (String(rule.world ?? "").toUpperCase() === "MAIN") continue;

            const runAt = String(rule.run_at ?? rule.runAt ?? "document_idle").toLowerCase();
            // document_start goes to <head> as soon as possible (v1);
            // document_end / document_idle go to the end of <body>.
            const targetParent =
                runAt === "document_start" ? (head ?? root ?? body) : (body ?? root ?? head);
            if (!targetParent) continue;

            let applied = this.appliedExtsByDoc.get(doc);
            if (!applied) {
                applied = new Set<string>();
                this.appliedExtsByDoc.set(doc, applied);
            }
            applied.add(extension.id);

            // 1. Shim first so the content scripts below can use chrome.* APIs.
            try {
                const shimSelector = `script[data-nebula-ext-shim="1"][data-nebula-ext-id="${extSelector}"]`;
                if (!this.hasInjected(doc, shimSelector)) {
                    this.appendScript(doc, targetParent, this.shimSourceFor(extension), {
                        nebulaExtShim: "1",
                        nebulaExtId: extension.id
                    });
                }
            } catch {
                // best effort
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
                    }
                } catch {
                    // skip unreadable css file
                }
            }

            // 3. JS files as <script> elements at the run_at target.
            for (const jsPath of toStringArray(rule.js)) {
                try {
                    const fileSelector = this.escapeSelectorValue(doc, jsPath);
                    if (
                        this.hasInjected(
                            doc,
                            `script[data-nebula-ext-file="${fileSelector}"][data-nebula-ext-id="${extSelector}"]`
                        )
                    ) {
                        continue;
                    }
                    const text = await getExtensionFileText(extension.id, jsPath);
                    if (text) {
                        this.appendScript(doc, targetParent, text, {
                            nebulaExtFile: jsPath,
                            nebulaExtId: extension.id
                        });
                    }
                } catch {
                    // skip unreadable js file
                }
            }
        }
    }

    // ---------------------------------------------------------------------------
    // Message routing
    // ---------------------------------------------------------------------------

    private async handleExtMessageInternal(
        msg: any,
        replyInput: any,
        fallbackExtId?: string,
        senderHint?: any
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

            const extId = firstString(
                m.extId,
                m.extensionId,
                payload.extId,
                payload.extensionId,
                fallbackExtId,
                sender.extId,
                sender.extensionId,
                sender.id
            );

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
                    await this.routeStorage(extId, subAction, m, payload, reply);
                    return;
                case "tabs":
                    await this.routeTabs(subAction, m, payload, payloadRaw, reply);
                    return;
                case "action":
                    this.routeAction(extId, subAction, payload, payloadRaw, reply);
                    return;
                case "runtime-message":
                    this.routeRuntimeMessage(
                        extId,
                        m,
                        payloadRaw,
                        payload,
                        sender,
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
            if (normalized === "ready") return "ready";
            if (normalized.includes("storage")) return "storage";
            if (normalized.includes("tabs") || normalized === "tab") return "tabs";
            if (normalized.includes("action")) return "action";
            if (normalized.includes("runtime")) return "runtime-message";
        }
        return "";
    }

    private async routeStorage(
        extId: string,
        subAction: string,
        m: AnyRecord,
        payload: AnyRecord,
        reply: (r: any) => void
    ): Promise<void> {
        if (!extId) {
            reply({ error: "Missing extension id for storage operation" });
            return;
        }
        const areaName = String(
            m.area ?? payload.area ?? payload.storageArea ?? "local"
        ).toLowerCase();
        const area = (
            STORAGE_AREAS.has(areaName as StorageAreaName) ? areaName : "local"
        ) as StorageAreaName;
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
                    const result = await setStorage(extId, area, items);
                    reply(result ?? { ok: true });
                    return;
                }
                case "remove":
                case "delete": {
                    const keys: any =
                        m.keys ?? payload.keys ?? m.key ?? payload.key ?? payload.ids ?? m.ids;
                    const result = await removeStorage(extId, area, keys);
                    reply(result ?? { ok: true });
                    return;
                }
                case "clear": {
                    const result = await clearStorage(extId, area);
                    reply(result ?? { ok: true });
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

    private async routeTabs(
        subAction: string,
        m: AnyRecord,
        payload: AnyRecord,
        payloadRaw: any,
        reply: (r: any) => void
    ): Promise<void> {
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
                    reply(result ?? []);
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
                    reply(result ?? { ok: true });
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
                    reply(result ?? { ok: true });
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
                    for (const id of ids) {
                        await this.callbacks.removeTab(id);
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
                    reply(Array.isArray(result) ? (result[0] ?? null) : (result ?? null));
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

    private routeAction(
        extId: string,
        subAction: string,
        payload: AnyRecord,
        payloadRaw: any,
        reply: (r: any) => void
    ): void {
        const wantsOpenPopup =
            subAction === "openpopup" ||
            payloadRaw === "openPopup" ||
            String(payload.action ?? "").toLowerCase() === "openpopup" ||
            String(payload.type ?? "").toLowerCase() === "openpopup" ||
            payload.openPopup === true;

        if (!wantsOpenPopup) {
            // Other action operations (setTitle, setIcon, ...) are acked as
            // no-ops in v1 so callers awaiting them do not reject.
            reply({ ok: true });
            return;
        }
        const targetExtId = extId || firstString(payload.extId, payload.extensionId);
        try {
            if (targetExtId) this.callbacks.openPopup(targetExtId);
            reply({ ok: true });
        } catch (error) {
            reply({ error: errorText(error) });
        }
    }

    private routeRuntimeMessage(
        extId: string,
        m: AnyRecord,
        payloadRaw: any,
        payload: AnyRecord,
        sender: AnyRecord,
        reply: (r: any) => void,
        replyOk: (value?: any) => void,
        replyErr: (error: any) => void
    ): void {
        let worker: any = extId ? this.workers.get(extId) : undefined;
        let targetExtId = extId;
        if (!worker && this.workers.size === 1) {
            const [onlyId, onlyWorker] = Array.from(this.workers.entries())[0];
            worker = onlyWorker;
            targetExtId = onlyId;
        }
        if (!worker) {
            reply({ error: `No background worker for extension: ${targetExtId || "(unknown)"}` });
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
                : { extId: targetExtId, extensionId: targetExtId, id: targetExtId };
        if (m.tabId !== undefined && senderOut.tabId === undefined) senderOut.tabId = m.tabId;
        if (m.tab !== undefined && senderOut.tab === undefined) senderOut.tab = m.tab;

        // Deliver using the shared postMessage protocol from ./messaging.
        // Protocol messages keep their original payload untouched; loose
        // messages get the extracted message (plus sender when supplied).
        let workerPayload: any = payloadRaw !== undefined ? payloadRaw : message;
        if (
            !isExtMessage(m) &&
            sender &&
            Object.keys(sender).length > 0 &&
            workerPayload &&
            typeof workerPayload === "object" &&
            !Array.isArray(workerPayload) &&
            !("sender" in workerPayload)
        ) {
            workerPayload = { ...workerPayload, sender: senderOut };
        }
        const envelope = makeExtMessage(targetExtId, "runtime-message", workerPayload);

        // Hold the sender's reply open for the worker's sendResponse
        // (posted back as kind "runtime-message-result" with this envelope
        // id). Fall back to a delivered ack after a timeout so senders do
        // not hang forever when no listener responds.
        let timer: any = null;
        try {
            timer = setTimeout(() => {
                if (this.pendingRuntime.delete(envelope.id)) {
                    replyOk({ ok: true, delivered: true });
                }
            }, 10000);
        } catch {
            timer = null;
        }
        this.pendingRuntime.set(envelope.id, { ok: replyOk, err: replyErr, timer });

        try {
            if (typeof worker.postMessage === "function") {
                worker.postMessage(envelope);
            } else if (typeof worker.sendMessage === "function") {
                worker.sendMessage(envelope);
            } else if (typeof worker.send === "function") {
                worker.send(envelope);
            } else if (typeof worker === "function") {
                worker(envelope);
            } else {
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
