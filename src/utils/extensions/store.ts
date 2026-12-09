import localforage from "localforage";
import { ExtensionError } from "./errors";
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

function assertStorageAvailable(): void {
    const idb = (globalThis as { indexedDB?: unknown }).indexedDB;
    if (idb === undefined || idb === null) throw storageUnavailable();
}

async function withStorage<T>(operation: () => Promise<T>): Promise<T> {
    assertStorageAvailable();
    try {
        await metaStore.ready();
    } catch {
        throw storageUnavailable();
    }
    return operation();
}

async function listFileKeys(extId: string): Promise<string[]> {
    const prefix = filePrefix(extId);
    const keys = await filesStore.keys();
    return keys.filter((key) => key.startsWith(prefix));
}

export async function listExtensions(): Promise<InstalledExtension[]> {
    return withStorage(async () => {
        const ids = await metaStore.keys();
        const extensions = await Promise.all(
            ids.map((id) => metaStore.getItem<InstalledExtension>(id))
        );
        return extensions.filter((ext): ext is InstalledExtension => ext !== null);
    });
}

export async function getExtension(id: string): Promise<InstalledExtension | null> {
    return withStorage(() => metaStore.getItem<InstalledExtension>(id));
}

export async function saveExtension(
    ext: InstalledExtension,
    files: Map<string, Blob>
): Promise<void> {
    return withStorage(async () => {
        const existingKeys = await listFileKeys(ext.id);
        const newKeys = new Set([...files.keys()].map((path) => fileKey(ext.id, path)));
        // Write files before meta so a listed extension always has its files.
        await Promise.all(
            [...files].map(([path, blob]) => filesStore.setItem(fileKey(ext.id, path), blob))
        );
        const staleKeys = existingKeys.filter((key) => !newKeys.has(key));
        await Promise.all(staleKeys.map((key) => filesStore.removeItem(key)));
        await metaStore.setItem(ext.id, ext);
    });
}

export async function deleteExtension(id: string): Promise<void> {
    return withStorage(async () => {
        const keys = await listFileKeys(id);
        await Promise.all([
            metaStore.removeItem(id),
            ...keys.map((key) => filesStore.removeItem(key))
        ]);
    });
}

export async function getExtensionFile(id: string, path: string): Promise<Blob | null> {
    return withStorage(() => filesStore.getItem<Blob>(fileKey(id, path)));
}

export async function getExtensionFileText(id: string, path: string): Promise<string | null> {
    const blob = await getExtensionFile(id, path);
    return blob ? blob.text() : null;
}

export async function listExtensionFiles(id: string): Promise<string[]> {
    return withStorage(async () => {
        const prefix = filePrefix(id);
        const keys = await listFileKeys(id);
        return keys.map((key) => key.slice(prefix.length));
    });
}

export async function setExtensionEnabled(id: string, enabled: boolean): Promise<void> {
    return withStorage(async () => {
        const ext = await metaStore.getItem<InstalledExtension>(id);
        if (!ext) throw new ExtensionError("not-found", `Extension not found: ${id}`);
        await metaStore.setItem(id, { ...ext, enabled });
    });
}
