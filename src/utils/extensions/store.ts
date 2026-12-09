import localforage from "localforage";
import { ExtensionError } from "./errors";
import type { ExtensionErrorCode } from "./errors";
import type { InstalledExtension } from "./types";

const DB_NAME = "superfission-extensions";

const metaStore = localforage.createInstance({
    name: DB_NAME,
    storeName: "meta",
    driver: localforage.INDEXEDDB
});

const filesStore = localforage.createInstance({
    name: DB_NAME,
    storeName: "files",
    driver: localforage.INDEXEDDB
});

/** Max total size of one saveExtension call (preflight quota). */
const MAX_SAVE_BYTES = 32 * 1024 * 1024;
/** Max bytes of previous file values kept in memory for save rollback. */
const MAX_BACKUP_BYTES = 20 * 1024 * 1024;
/** Max concurrent file writes/removals. */
const WRITE_CONCURRENCY = 6;

/**
 * Stored file record. New writes always use this shape instead of a raw
 * Blob/File because WebKit IndexedDB cannot reliably persist Blob objects.
 * Older records may hold a raw Blob/File or a `{ data: ... }` variant;
 * reads accept all of these shapes forever.
 */
interface StoredFileRecord {
    bytes: ArrayBuffer;
    type: string;
}

type StoredExtensionRecord = Record<string, unknown>;

function fileKey(extId: string, path: string): string {
    return `${extId}:${path}`;
}

function filePrefix(extId: string): string {
    return `${extId}:`;
}

function storageUnavailable(): ExtensionError {
    return new ExtensionError(
        "storage-unavailable",
        "IndexedDB storage is unavailable in this environment."
    );
}

function quotaExceeded(): ExtensionError {
    return new ExtensionError(
        "quota-exceeded" as ExtensionErrorCode,
        "Extension storage is full. Delete an extension or free browser storage space, then try again."
    );
}

function assertStorageAvailable(): void {
    const idb = (globalThis as { indexedDB?: unknown }).indexedDB;
    if (idb === undefined || idb === null) throw storageUnavailable();
}

/** Map any storage-layer failure to an ExtensionError with a stable code. */
function mapStorageError(error: unknown): ExtensionError {
    if (error instanceof ExtensionError) return error;
    if (
        error !== null &&
        typeof error === "object" &&
        (error as { name?: unknown }).name === "ExtensionError" &&
        typeof (error as { code?: unknown }).code === "string"
    ) {
        return error as ExtensionError;
    }
    const name =
        error !== null && typeof error === "object"
            ? String((error as { name?: unknown }).name ?? "")
            : "";
    const message = error instanceof Error ? error.message : String(error ?? "");
    const code =
        error !== null && typeof error === "object"
            ? (error as { code?: unknown }).code
            : undefined;
    if (
        name === "QuotaExceededError" ||
        name === "NS_ERROR_DOM_QUOTA_REACHED" ||
        code === 22 ||
        /quota/i.test(name) ||
        /quota/i.test(message)
    ) {
        return quotaExceeded();
    }
    return storageUnavailable();
}

async function withStorage<T>(operation: () => Promise<T>): Promise<T> {
    try {
        assertStorageAvailable();
        await Promise.all([metaStore.ready(), filesStore.ready()]);
        return await operation();
    } catch (error) {
        throw mapStorageError(error);
    }
}

/**
 * Per-extension promise-chain mutex. Serializes mutating operations for a
 * single extension id (save/delete/enable/lifecycle/error/grant updates)
 * while letting different extensions proceed in parallel.
 */
const extensionLocks = new Map<string, Promise<void>>();

function withExtensionLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    const previous = extensionLocks.get(id) ?? Promise.resolve();
    const run = previous.then(operation, operation);
    const settled = run.then(
        () => undefined,
        () => undefined
    );
    extensionLocks.set(id, settled);
    void settled.then(() => {
        if (extensionLocks.get(id) === settled) extensionLocks.delete(id);
    });
    return run;
}

/**
 * Run `fn` over items with at most `limit` in flight. With
 * `continueOnError` every item is attempted and errors are collected;
 * otherwise the first failure stops new work from being launched (already
 * running items settle) and the collected errors are returned.
 */
async function runBounded<T>(
    items: readonly T[],
    limit: number,
    fn: (item: T, index: number) => Promise<void>,
    continueOnError: boolean
): Promise<unknown[]> {
    const errors: unknown[] = [];
    let nextIndex = 0;
    let stopped = false;
    const workerCount = Math.min(Math.max(1, limit), items.length);
    const workers = Array.from({ length: workerCount }, async () => {
        for (;;) {
            if (stopped && !continueOnError) return;
            const index = nextIndex;
            nextIndex += 1;
            if (index >= items.length) return;
            try {
                await fn(items[index], index);
            } catch (error) {
                errors.push(error);
                if (!continueOnError) stopped = true;
            }
        }
    });
    await Promise.all(workers);
    return errors;
}

/**
 * Normalize an extension-relative file path for use as a storage key:
 * trim, tolerant percent-decoding, NFC, backslashes to slashes, collapse
 * duplicate/leading slashes, and resolve `.`/`..` segments clamped at the
 * root (a `..` that would escape the root is dropped, matching the loader
 * rule that stored keys never contain `..`).
 */
export function normalizeExtPath(path: string): string {
    const raw = (typeof path === "string" ? path : String(path ?? "")).trim();
    let decoded = raw;
    try {
        decoded = decodeURIComponent(raw);
    } catch {
        decoded = raw;
    }
    const unified = decoded.normalize("NFC").replace(/\\/g, "/");
    const segments: string[] = [];
    for (const segment of unified.split("/")) {
        if (segment === "" || segment === ".") continue;
        if (segment === "..") {
            segments.pop();
            continue;
        }
        segments.push(segment.normalize("NFC"));
    }
    return segments.join("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isBlobLike(value: unknown): value is Blob {
    if (typeof Blob !== "undefined" && value instanceof Blob) return true;
    if (!isRecord(value)) return false;
    const candidate = value as { arrayBuffer?: unknown; text?: unknown };
    return typeof candidate.arrayBuffer === "function" || typeof candidate.text === "function";
}

function bufferToArrayBuffer(value: unknown): ArrayBuffer | null {
    if (value instanceof ArrayBuffer) return value;
    if (ArrayBuffer.isView(value)) {
        const view = value as ArrayBufferView;
        const buffer = view.buffer as ArrayBuffer;
        if (typeof buffer.slice === "function") {
            return buffer.slice(view.byteOffset, view.byteOffset + view.byteLength);
        }
        return new Uint8Array(
            new Uint8Array(buffer).subarray(view.byteOffset, view.byteOffset + view.byteLength)
        ).buffer as ArrayBuffer;
    }
    if (
        Array.isArray(value) &&
        value.every((entry) => typeof entry === "number" && Number.isFinite(entry))
    ) {
        return new Uint8Array(value as number[]).buffer as ArrayBuffer;
    }
    return null;
}

function readBlobWithFileReader(
    blob: Blob,
    method: "readAsArrayBuffer" | "readAsText"
): Promise<ArrayBuffer | string> {
    return new Promise<ArrayBuffer | string>((resolve, reject) => {
        try {
            const reader = new FileReader();
            reader.onload = () => {
                resolve((reader.result ?? "") as ArrayBuffer | string);
            };
            reader.onerror = () => {
                reject(reader.error ?? new Error("FileReader failed to read blob."));
            };
            reader[method](blob);
        } catch (error) {
            reject(error);
        }
    });
}

async function blobToStoredRecord(blob: Blob): Promise<StoredFileRecord> {
    const type = typeof (blob as { type?: unknown } | null)?.type === "string" ? blob.type : "";
    let lastError: unknown = null;
    if (blob && typeof (blob as { arrayBuffer?: unknown }).arrayBuffer === "function") {
        try {
            const buffer = bufferToArrayBuffer(await blob.arrayBuffer());
            if (buffer) return { bytes: buffer, type };
        } catch (error) {
            lastError = error;
        }
    }
    if (typeof FileReader !== "undefined" && blob) {
        try {
            const result = await readBlobWithFileReader(blob, "readAsArrayBuffer");
            const buffer = bufferToArrayBuffer(result);
            if (buffer) return { bytes: buffer, type };
        } catch (error) {
            lastError = error;
        }
    }
    if (blob && typeof (blob as { text?: unknown }).text === "function") {
        try {
            const text = await blob.text();
            if (typeof text === "string") {
                return { bytes: new TextEncoder().encode(text).buffer as ArrayBuffer, type };
            }
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError ?? storageUnavailable();
}

function warnCorruptFile(id: string, path: string, reason: string): void {
    console.warn(
        `Skipping corrupt stored file for extension ${id} at "${path}": ${reason}`
    );
}

/**
 * Convert any stored file value (current `{bytes,type}` records, legacy
 * `{data:...}` records, raw Blob/File values, and blob-like objects with
 * arrayBuffer/text functions) back into a Blob. Returns null for missing
 * values and warns + returns null for unrecognized corrupt values.
 */
async function storedValueToBlob(
    value: unknown,
    id: string,
    path: string
): Promise<Blob | null> {
    if (value === null || value === undefined) return null;
    if (typeof Blob !== "undefined" && value instanceof Blob) return value;

    const directBuffer = bufferToArrayBuffer(value);
    if (directBuffer) {
        return new Blob([directBuffer], { type: "" });
    }

    if (isRecord(value)) {
        const type = typeof value.type === "string" ? value.type : "";
        if ("bytes" in value) {
            const buffer = bufferToArrayBuffer(value.bytes);
            if (buffer) return new Blob([buffer], { type });
        }
        if ("data" in value) {
            const data = value.data;
            if (typeof Blob !== "undefined" && data instanceof Blob) return data;
            const buffer = bufferToArrayBuffer(data);
            if (buffer) return new Blob([buffer], { type });
            if (typeof data === "string") return new Blob([data], { type });
            if (isBlobLike(data)) {
                const nested = await storedValueToBlob(data, id, path);
                if (nested) return nested;
            }
        }
        const candidate = value as {
            arrayBuffer?: unknown;
            text?: unknown;
            type?: unknown;
        };
        if (typeof candidate.arrayBuffer === "function") {
            try {
                const buffer = bufferToArrayBuffer(
                    await (candidate.arrayBuffer as () => Promise<unknown>).call(candidate)
                );
                if (buffer) return new Blob([buffer], { type });
            } catch {
                warnCorruptFile(id, path, "stored blob arrayBuffer() failed");
                return null;
            }
        }
        if (typeof candidate.text === "function") {
            try {
                const text = await (candidate.text as () => Promise<unknown>).call(candidate);
                if (typeof text === "string") return new Blob([text], { type });
            } catch {
                warnCorruptFile(id, path, "stored blob text() failed");
                return null;
            }
        }
    }

    warnCorruptFile(id, path, "unrecognized stored file value");
    return null;
}

async function blobToText(blob: Blob): Promise<string | null> {
    const candidate = blob as unknown as {
        text?: unknown;
        arrayBuffer?: unknown;
        type?: unknown;
    };
    if (typeof candidate.text === "function") {
        try {
            const text = await (candidate.text as () => Promise<unknown>).call(candidate);
            return typeof text === "string" ? text : null;
        } catch {
            console.warn("Failed to read extension file text: blob text() failed");
            return null;
        }
    }
    if (typeof FileReader !== "undefined") {
        try {
            const result = await readBlobWithFileReader(blob, "readAsText");
            return typeof result === "string" ? result : String(result ?? "");
        } catch {
            console.warn("Failed to read extension file text: FileReader failed");
            return null;
        }
    }
    if (typeof candidate.arrayBuffer === "function") {
        try {
            const buffer = bufferToArrayBuffer(
                await (candidate.arrayBuffer as () => Promise<unknown>).call(candidate)
            );
            if (buffer) return new TextDecoder().decode(buffer);
        } catch {
            console.warn("Failed to read extension file text: blob arrayBuffer() failed");
            return null;
        }
    }
    console.warn("Failed to read extension file text: blob has no text reader");
    return null;
}

function storedValueByteLength(value: unknown): number {
    if (value === null || value === undefined) return 0;
    if (typeof Blob !== "undefined" && value instanceof Blob) return value.size || 0;
    const buffer = bufferToArrayBuffer(value);
    if (buffer) return buffer.byteLength;
    if (typeof value === "string") return value.length;
    if (isRecord(value)) {
        if ("bytes" in value) return storedValueByteLength(value.bytes);
        if ("data" in value) return storedValueByteLength(value.data);
        if (typeof value.size === "number" && Number.isFinite(value.size)) return value.size;
    }
    return 0;
}

function normalizeEnabledValue(value: unknown): boolean {
    return value === false || value === "false" ? false : true;
}

function normalizeStoredExtension(raw: StoredExtensionRecord): StoredExtensionRecord {
    return { ...raw, enabled: normalizeEnabledValue(raw.enabled) };
}

async function listFileKeys(extId: string): Promise<string[]> {
    const prefix = filePrefix(extId);
    const keys = await filesStore.keys();
    return keys.filter((key) => key.startsWith(prefix));
}

function requestPersistentStorage(): void {
    try {
        const nav = (globalThis as { navigator?: { storage?: { persist?: unknown } } })
            .navigator;
        const storage = nav?.storage;
        const persist = storage?.persist;
        if (typeof persist === "function") {
            const result = (persist as () => unknown).call(storage);
            if (result && typeof (result as { catch?: unknown }).catch === "function") {
                void (result as Promise<unknown>).catch(() => undefined);
            }
        }
    } catch {
        // Best effort only; never let persistence requests break a save.
    }
}

export async function listExtensions(): Promise<InstalledExtension[]> {
    return withStorage(async () => {
        const ids = await metaStore.keys();
        const extensions: InstalledExtension[] = [];
        for (const id of ids) {
            let raw: unknown;
            try {
                raw = await metaStore.getItem<unknown>(id);
            } catch (error) {
                console.warn(`Skipping extension record ${id} that failed to load:`, error);
                continue;
            }
            if (
                !isRecord(raw) ||
                typeof raw.id !== "string" ||
                raw.id === "" ||
                !isRecord(raw.manifest)
            ) {
                console.warn(`Skipping corrupt extension record ${id}`);
                continue;
            }
            extensions.push(
                normalizeStoredExtension(raw) as unknown as InstalledExtension
            );
        }
        return extensions;
    });
}

export async function getExtension(id: string): Promise<InstalledExtension | null> {
    return withStorage(async () => {
        const raw = await metaStore.getItem<unknown>(id);
        if (raw === null || raw === undefined) return null;
        if (!isRecord(raw)) {
            console.warn(`Skipping corrupt extension record ${id}`);
            return null;
        }
        return normalizeStoredExtension(raw) as unknown as InstalledExtension;
    });
}

export async function saveExtension(
    ext: InstalledExtension,
    files: Map<string, Blob>
): Promise<void> {
    if (
        !ext ||
        typeof (ext as { id?: unknown }).id !== "string" ||
        (ext as { id: string }).id === "" ||
        (ext as { id: string }).id.includes(":")
    ) {
        // File keys are `${id}:${path}`; an id containing ':' would make
        // keys ambiguous and could alias another extension's files.
        throw storageUnavailable();
    }
    return withExtensionLock(ext.id, () =>
        withStorage(async () => {
            // Dedupe by normalized key (last entry wins) so concurrent
            // bounded writes never race on the same key.
            const byKey = new Map<
                string,
                { key: string; path: string; blob: Blob }
            >();
            for (const [rawPath, blob] of files) {
                const path = normalizeExtPath(rawPath);
                if (path === "") continue;
                const key = fileKey(ext.id, path);
                byKey.set(key, { key, path, blob });
            }
            const entries = [...byKey.values()];

            let backups: Map<string, unknown> | null = new Map();
            const writtenKeys: string[] = [];

            try {
                // Preflight quota check on declared sizes, before any reads
                // of file contents or writes.
                let declaredBytes = 0;
                for (const entry of entries) {
                    const size = (entry.blob as { size?: unknown } | null)?.size;
                    if (typeof size === "number" && Number.isFinite(size) && size > 0) {
                        declaredBytes += size;
                    }
                }
                if (declaredBytes > MAX_SAVE_BYTES) throw quotaExceeded();

                // Convert every incoming Blob/File to the persisted
                // {bytes,type} record shape (bounded concurrency).
                const storedEntries: Array<{
                    key: string;
                    path: string;
                    record: StoredFileRecord;
                }> = new Array(entries.length);
                const conversionErrors = await runBounded(
                    entries,
                    WRITE_CONCURRENCY,
                    async (entry, index) => {
                        const record = await blobToStoredRecord(entry.blob);
                        storedEntries[index] = {
                            key: entry.key,
                            path: entry.path,
                            record
                        };
                    },
                    false
                );
                if (conversionErrors.length > 0) throw conversionErrors[0];

                const convertedBytes = storedEntries.reduce(
                    (sum, entry) => sum + entry.record.bytes.byteLength,
                    0
                );
                if (convertedBytes > MAX_SAVE_BYTES) throw quotaExceeded();

                const existingRaw = await metaStore.getItem<unknown>(ext.id);
                const existing = isRecord(existingRaw) ? existingRaw : null;
                const existingKeys = await listFileKeys(ext.id);

                // Back up every current file for this extension (bounded to
                // MAX_BACKUP_BYTES) so a failed save can restore overwritten
                // and soon-to-be-deleted stale files. If the backup would
                // exceed the cap it is discarded and rollback falls back to
                // deleting the keys written by this attempt.
                let backupBytes = 0;
                for (const key of existingKeys) {
                    if (!backups) break;
                    const previous = await filesStore.getItem<unknown>(key);
                    const size = storedValueByteLength(previous);
                    if (backupBytes + size > MAX_BACKUP_BYTES) {
                        backups = null;
                        break;
                    }
                    backups.set(key, previous);
                    backupBytes += size;
                }

                // Write files before meta so a listed extension always has
                // its files. Meta is written last.
                const writeErrors = await runBounded(
                    storedEntries,
                    WRITE_CONCURRENCY,
                    async (entry) => {
                        await filesStore.setItem(entry.key, entry.record);
                        writtenKeys.push(entry.key);
                    },
                    false
                );
                if (writeErrors.length > 0) throw writeErrors[0];

                const newKeySet = new Set(storedEntries.map((entry) => entry.key));
                const staleKeys = existingKeys.filter((key) => !newKeySet.has(key));
                const deleteErrors = await runBounded(
                    staleKeys,
                    WRITE_CONCURRENCY,
                    async (key) => {
                        await filesStore.removeItem(key);
                    },
                    false
                );
                if (deleteErrors.length > 0) throw deleteErrors[0];

                // Preserve lifecycle state across reinstall/update saves:
                // the install page always constructs a fresh record
                // (enabled:true, a new createdAt, and no lifecycle fields),
                // so when metadata already exists, enabled/createdAt and
                // lifecycleVersion/granted*/lastError are carried over from
                // the stored record rather than the caller's fresh values.
                // Change them explicitly via setExtensionEnabled,
                // setExtensionLifecycle, setGrantedPermissions, and
                // recordExtensionError/clearExtensionError.
                const merged: StoredExtensionRecord = {
                    ...(ext as unknown as StoredExtensionRecord)
                };
                if (existing) {
                    merged.enabled = normalizeEnabledValue(existing.enabled);
                    if (existing.createdAt !== undefined) {
                        merged.createdAt = existing.createdAt;
                    }
                    for (const field of [
                        "lifecycleVersion",
                        "grantedPermissions",
                        "grantedHostPatterns",
                        "lastError"
                    ] as const) {
                        if (existing[field] !== undefined) {
                            merged[field] = Array.isArray(existing[field])
                                ? [...(existing[field] as unknown[])]
                                : existing[field];
                        }
                    }
                } else {
                    merged.enabled = normalizeEnabledValue(merged.enabled);
                }
                if (typeof merged.createdAt !== "number") {
                    merged.createdAt =
                        typeof existing?.createdAt === "number"
                            ? existing.createdAt
                            : Date.now();
                }
                if (typeof merged.updatedAt !== "number") {
                    merged.updatedAt =
                        typeof existing?.updatedAt === "number"
                            ? existing.updatedAt
                            : Date.now();
                }

                await metaStore.setItem(ext.id, merged);
                requestPersistentStorage();
            } catch (error) {
                // Roll back this attempt, best effort: restore backed-up
                // previous values (covers overwritten and stale-deleted
                // files) and delete keys that this attempt newly wrote.
                // With an over-cap backup, only delete written keys.
                if (writtenKeys.length > 0) {
                    try {
                        if (backups) {
                            const backupEntries = [...backups.entries()];
                            await runBounded(
                                backupEntries,
                                WRITE_CONCURRENCY,
                                async ([key, value]) => {
                                    await filesStore.setItem(key, value);
                                },
                                true
                            );
                            const backupMap = backups;
                            const newlyWritten = writtenKeys.filter(
                                (key) => !backupMap.has(key)
                            );
                            await runBounded(
                                newlyWritten,
                                WRITE_CONCURRENCY,
                                async (key) => {
                                    await filesStore.removeItem(key);
                                },
                                true
                            );
                        } else {
                            await runBounded(
                                writtenKeys,
                                WRITE_CONCURRENCY,
                                async (key) => {
                                    await filesStore.removeItem(key);
                                },
                                true
                            );
                        }
                    } catch {
                        // Rollback is best effort; surface the original error.
                    }
                }
                throw mapStorageError(error);
            }
        })
    );
}

export async function deleteExtension(id: string): Promise<void> {
    return withExtensionLock(id, () =>
        withStorage(async () => {
            const errors: unknown[] = [];
            let keys: string[] = [];
            try {
                keys = await listFileKeys(id);
            } catch (error) {
                errors.push(error);
            }
            // Files first, bounded concurrency, continue on error; the meta
            // record is removed last so a partial failure stays retryable.
            const fileErrors = await runBounded(
                keys,
                WRITE_CONCURRENCY,
                async (key) => {
                    await filesStore.removeItem(key);
                },
                true
            );
            errors.push(...fileErrors);
            try {
                await metaStore.removeItem(id);
            } catch (error) {
                errors.push(error);
            }
            if (errors.length > 0) throw errors[0];
        })
    );
}

export async function getExtensionFile(id: string, path: string): Promise<Blob | null> {
    const normalized = normalizeExtPath(path);
    return withStorage(async () => {
        const exact = await filesStore.getItem<unknown>(fileKey(id, normalized));
        if (exact !== null && exact !== undefined) {
            return storedValueToBlob(exact, id, normalized);
        }
        // Unique case-insensitive fallback over the stored file list.
        const prefix = filePrefix(id);
        const keys = await listFileKeys(id);
        const target = normalized.toLowerCase();
        const matches = keys
            .map((key) => key.slice(prefix.length))
            .filter((storedPath) => normalizeExtPath(storedPath).toLowerCase() === target);
        if (matches.length !== 1) return null;
        const value = await filesStore.getItem<unknown>(fileKey(id, matches[0]));
        if (value === null || value === undefined) return null;
        return storedValueToBlob(value, id, matches[0]);
    });
}

export async function getExtensionFileText(
    id: string,
    path: string
): Promise<string | null> {
    const blob = await getExtensionFile(id, path);
    if (!blob) return null;
    return blobToText(blob);
}

export async function listExtensionFiles(id: string): Promise<string[]> {
    return withStorage(async () => {
        const prefix = filePrefix(id);
        const keys = await listFileKeys(id);
        return keys.map((key) => key.slice(prefix.length));
    });
}

async function updateExtensionMeta(
    id: string,
    mutator: (record: StoredExtensionRecord) => void,
    throwIfMissing: boolean
): Promise<void> {
    return withExtensionLock(id, () =>
        withStorage(async () => {
            const raw = await metaStore.getItem<unknown>(id);
            if (!isRecord(raw)) {
                if (throwIfMissing) {
                    throw new ExtensionError("not-found", `Extension not found: ${id}`);
                }
                return;
            }
            const draft: StoredExtensionRecord = { ...raw };
            mutator(draft);
            await metaStore.setItem(id, draft);
        })
    );
}

export async function setExtensionEnabled(id: string, enabled: boolean): Promise<void> {
    return updateExtensionMeta(
        id,
        (record) => {
            record.enabled = normalizeEnabledValue(enabled as unknown);
        },
        true
    );
}

export async function recordExtensionError(id: string, message: string): Promise<void> {
    return updateExtensionMeta(
        id,
        (record) => {
            record.lastError = { message, at: Date.now() };
        },
        false
    );
}

export async function clearExtensionError(id: string): Promise<void> {
    return updateExtensionMeta(
        id,
        (record) => {
            record.lastError = null;
        },
        false
    );
}

export async function setExtensionLifecycle(
    id: string,
    version: number | string
): Promise<void> {
    return updateExtensionMeta(
        id,
        (record) => {
            record.lifecycleVersion = version;
        },
        false
    );
}

function unionStringArrays(existing: unknown, incoming: readonly string[]): string[] {
    const seen = new Set<string>();
    const result: string[] = [];
    const sources: unknown[] = [existing, incoming];
    for (const source of sources) {
        if (!Array.isArray(source)) continue;
        for (const value of source) {
            if (typeof value === "string" && !seen.has(value)) {
                seen.add(value);
                result.push(value);
            }
        }
    }
    return result;
}

export async function setGrantedPermissions(
    id: string,
    permissions: string[],
    hostPatterns: string[]
): Promise<void> {
    return updateExtensionMeta(
        id,
        (record) => {
            // Replace semantics: the host passes the full intended granted
            // lists (grant unions them itself; remove subtracts), so the
            // persisted record must match exactly or revocations resurrect.
            record.grantedPermissions = dedupeStrings(
                Array.isArray(permissions) ? permissions : []
            );
            record.grantedHostPatterns = dedupeStrings(
                Array.isArray(hostPatterns) ? hostPatterns : []
            );
        },
        false
    );
}

function dedupeStrings(values: unknown[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const value of values) {
        if (typeof value !== "string" || seen.has(value)) continue;
        seen.add(value);
        out.push(value);
    }
    return out;
}
