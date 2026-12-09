import localforage from 'localforage';
import { ExtensionError } from './errors';
import type { StorageAreaName } from './types';

/**
 * Persistence layer for the `chrome.storage` emulation.
 *
 * All areas share one localforage backend; entries are namespaced as
 * `${extId}:${area}:${key}` so extensions and areas stay isolated.
 *
 * Note: 'sync' behaves as local-persisted storage here. Values are stored
 * in the same local backend under the 'sync' namespace instead of being
 * synced across devices, with no remote sync backend.
 */
export const SUPERFISSION_EXT_STORAGE_QUOTA_BYTES = 10 * 1024 * 1024;

const backend = localforage.createInstance({ name: 'superfission-ext-storage' });

function storageKey(extId: string, area: StorageAreaName, key: string): string {
  return `${extId}:${area}:${key}`;
}

function areaPrefix(extId: string, area: StorageAreaName): string {
  return `${extId}:${area}:`;
}

async function listUserKeys(extId: string, area: StorageAreaName): Promise<string[]> {
  const prefix = areaPrefix(extId, area);
  const keys = await backend.keys();
  return keys
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

async function readArea(
  extId: string,
  area: StorageAreaName,
): Promise<Record<string, unknown>> {
  const userKeys = await listUserKeys(extId, area);
  const result: Record<string, unknown> = {};
  await Promise.all(
    userKeys.map(async (key) => {
      result[key] = await backend.getItem<unknown>(storageKey(extId, area, key));
    }),
  );
  return result;
}

function serializedSizeBytes(value: unknown): number {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    throw new ExtensionError(
      'storage-unavailable',
      'Extension storage value could not be serialized.',
    );
  }
  if (json === undefined) return 0;
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(json).length;
  }
  return json.length;
}

/**
 * Reads values from an extension storage area, mirroring `chrome.storage`.
 *
 * - `keys` omitted/null: returns every item in the area.
 * - `keys` string/array: returns only present items (missing keys omitted).
 * - `keys` defaults object: missing keys fall back to their default values.
 */
export async function getStorage(
  extId: string,
  area: StorageAreaName,
  keys?: string | string[] | Record<string, unknown> | null,
): Promise<Record<string, unknown>> {
  if (keys === null || keys === undefined) {
    return readArea(extId, area);
  }

  const defaults: Record<string, unknown> | null =
    typeof keys === 'string' || Array.isArray(keys) ? null : keys;
  const requested: string[] =
    typeof keys === 'string' ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys);

  if (requested.length === 0) return {};

  const existing = new Set(await listUserKeys(extId, area));
  const result: Record<string, unknown> = {};
  await Promise.all(
    requested.map(async (key) => {
      if (existing.has(key)) {
        result[key] = await backend.getItem<unknown>(storageKey(extId, area, key));
      } else if (
        defaults !== null &&
        Object.prototype.hasOwnProperty.call(defaults, key)
      ) {
        result[key] = defaults[key];
      }
    }),
  );
  return result;
}

export async function setStorage(
  extId: string,
  area: StorageAreaName,
  items: Record<string, unknown>,
): Promise<void> {
  if (area === 'local') {
    const prospective = await readArea(extId, area);
    for (const [key, value] of Object.entries(items)) {
      prospective[key] = value;
    }
    if (serializedSizeBytes(prospective) > SUPERFISSION_EXT_STORAGE_QUOTA_BYTES) {
      throw new ExtensionError(
        'storage-unavailable',
        `Extension storage quota exceeded for "${extId}" (local area limit of ${SUPERFISSION_EXT_STORAGE_QUOTA_BYTES} bytes).`,
      );
    }
  }

  await Promise.all(
    Object.entries(items).map(([key, value]) =>
      backend.setItem(storageKey(extId, area, key), value),
    ),
  );
}

export async function removeStorage(
  extId: string,
  area: StorageAreaName,
  keys: string | string[],
): Promise<void> {
  const requested = typeof keys === 'string' ? [keys] : keys;
  await Promise.all(
    requested.map((key) => backend.removeItem(storageKey(extId, area, key))),
  );
}

export async function clearStorage(
  extId: string,
  area: StorageAreaName,
): Promise<void> {
  const userKeys = await listUserKeys(extId, area);
  await Promise.all(
    userKeys.map((key) => backend.removeItem(storageKey(extId, area, key))),
  );
}
