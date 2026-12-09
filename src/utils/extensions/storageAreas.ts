import localforage from 'localforage';
import { ExtensionError } from './errors';
import type { StorageAreaName } from './types';

/**
 * Persistence layer for the `chrome.storage` emulation.
 *
 * - 'local' and 'sync' share one localforage backend; entries are namespaced
 *   as `${extId}:${area}:${key}` so extensions and areas stay isolated.
 *   The key format is unchanged from earlier versions so existing stored
 *   data stays reachable. ('sync' has no remote backend; it is persisted
 *   locally under the 'sync' namespace with Chrome's sync quotas enforced.)
 * - 'session' lives in a per-module in-memory map
 *   (`Map<extId, Map<key, value>>`): it exists only for the host/module
 *   lifetime and is cleared naturally when the module is reloaded.
 * - 'managed' is a read-only empty area (no policy backend here).
 *
 * Every operation on a given (extId, area) is serialized through a
 * promise-chain mutex, and writes re-check quotas and snapshot touched
 * keys for rollback while holding that lock.
 */
export const SUPERFISSION_EXT_STORAGE_QUOTA_BYTES = 10 * 1024 * 1024;
export const SUPERFISSION_EXT_STORAGE_SESSION_QUOTA_BYTES = 10 * 1024 * 1024;
export const SUPERFISSION_EXT_STORAGE_SYNC_QUOTA_BYTES = 102400;
export const SUPERFISSION_EXT_STORAGE_SYNC_QUOTA_BYTES_PER_ITEM = 8192;
export const SUPERFISSION_EXT_STORAGE_SYNC_MAX_ITEMS = 512;

type AnyStorageArea = StorageAreaName | 'managed';

const backend = localforage.createInstance({
  name: 'superfission-ext-storage',
  driver: localforage.INDEXEDDB,
});

const sessionStore = new Map<string, Map<string, unknown>>();

const KNOWN_AREAS = new Set<string>(['local', 'session', 'sync', 'managed']);

function resolveStorageArea(area: unknown): AnyStorageArea {
  if (typeof area === 'string' && KNOWN_AREAS.has(area)) {
    return area as AnyStorageArea;
  }
  throw new ExtensionError('storage-unavailable', `Unknown storage area: ${String(area)}`);
}

function managedReadOnlyError(): ExtensionError {
  return new ExtensionError('storage-unavailable', 'storage.managed is read-only');
}

function serializableError(cause?: unknown): ExtensionError {
  return cause !== undefined
    ? new ExtensionError('storage-unavailable', 'storage values must be JSON-serializable', {
        cause,
      })
    : new ExtensionError('storage-unavailable', 'storage values must be JSON-serializable');
}

function toStorageUnavailable(error: unknown): ExtensionError {
  if (error instanceof ExtensionError) return error;
  return new ExtensionError('storage-unavailable', 'Extension storage backend is unavailable.', {
    cause: error,
  });
}

function storageKey(extId: string, area: StorageAreaName, key: string): string {
  return `${extId}:${area}:${key}`;
}

function areaPrefix(extId: string, area: StorageAreaName): string {
  return `${extId}:${area}:`;
}

/* ------------------------------------------------------------------ */
/* Per-(extId, area) promise-chain mutex                               */
/* ------------------------------------------------------------------ */

const areaLocks = new Map<string, Promise<void>>();

function withAreaLock<T>(
  extId: string,
  area: AnyStorageArea,
  fn: () => Promise<T>,
): Promise<T> {
  const lockKey = `${area}\u0000${extId}`;
  const previous = areaLocks.get(lockKey) ?? Promise.resolve();
  const result = previous.then(fn, fn);
  const chain: Promise<void> = result.then(
    () => undefined,
    () => undefined,
  );
  areaLocks.set(lockKey, chain);
  void chain.then(() => {
    if (areaLocks.get(lockKey) === chain) areaLocks.delete(lockKey);
  });
  return result;
}

/* ------------------------------------------------------------------ */
/* Safe result records (__proto__ can never mutate a prototype)        */
/* ------------------------------------------------------------------ */

function createSafeRecord(): Record<string, unknown> {
  return Object.create(null) as Record<string, unknown>;
}

function assignOwnValue(
  record: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/* ------------------------------------------------------------------ */
/* JSON validation + cloning                                           */
/* ------------------------------------------------------------------ */

/**
 * Deep-walks `value` rejecting anything JSON cannot represent faithfully:
 * circular references, BigInt, functions and Symbols anywhere, and
 * `undefined` as the top-level item value. `undefined` object properties
 * below the top level are allowed (the JSON round-trip clone drops them,
 * matching Chrome); `undefined` array elements become `null` via the clone.
 */
function assertJsonSerializableValue(value: unknown): void {
  const ancestors = new Set<object>();
  const visit = (current: unknown, isTopLevel: boolean): void => {
    if (current === undefined) {
      if (isTopLevel) throw serializableError();
      return;
    }
    const type = typeof current;
    if (type === 'function' || type === 'symbol' || type === 'bigint') {
      throw serializableError();
    }
    if (current === null || type === 'number' || type === 'string' || type === 'boolean') {
      return;
    }
    const obj = current as object;
    if (ancestors.has(obj)) throw serializableError();
    if (
      Object.getOwnPropertySymbols(obj).some((sym) =>
        Object.prototype.propertyIsEnumerable.call(obj, sym),
      )
    ) {
      throw serializableError();
    }
    ancestors.add(obj);
    try {
      if (Array.isArray(current)) {
        for (let i = 0; i < current.length; i += 1) visit(current[i], false);
      } else {
        for (const key of Object.keys(current)) {
          visit((current as Record<string, unknown>)[key], false);
        }
      }
    } finally {
      ancestors.delete(obj);
    }
  };
  visit(value, true);
}

function cloneJsonValue(value: unknown): unknown {
  try {
    assertJsonSerializableValue(value);
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch (error) {
    if (error instanceof ExtensionError) throw error;
    throw serializableError(error);
  }
}

function cloneForRead(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  try {
    return JSON.parse(JSON.stringify(value)) as unknown;
  } catch {
    return value;
  }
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

/* ------------------------------------------------------------------ */
/* Backend helpers (all assume the area lock is held)                  */
/* ------------------------------------------------------------------ */

async function backendKeys(): Promise<string[]> {
  try {
    await backend.ready();
    return await backend.keys();
  } catch (error) {
    throw toStorageUnavailable(error);
  }
}

async function backendGetItem(key: string): Promise<unknown> {
  try {
    await backend.ready();
    return await backend.getItem<unknown>(key);
  } catch (error) {
    throw toStorageUnavailable(error);
  }
}

async function backendSetItem(key: string, value: unknown): Promise<void> {
  try {
    await backend.ready();
    await backend.setItem(key, value);
  } catch (error) {
    throw toStorageUnavailable(error);
  }
}

async function backendRemoveItem(key: string): Promise<void> {
  try {
    await backend.ready();
    await backend.removeItem(key);
  } catch (error) {
    throw toStorageUnavailable(error);
  }
}

async function listAreaKeysUnlocked(
  extId: string,
  area: Exclude<AnyStorageArea, 'managed'>,
): Promise<string[]> {
  if (area === 'session') {
    const areaMap = sessionStore.get(extId);
    return areaMap ? [...areaMap.keys()] : [];
  }
  const prefix = areaPrefix(extId, area);
  const keys = await backendKeys();
  return keys
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length));
}

async function readValueUnlocked(
  extId: string,
  area: Exclude<AnyStorageArea, 'managed'>,
  key: string,
): Promise<unknown> {
  if (area === 'session') {
    return cloneForRead(sessionStore.get(extId)?.get(key));
  }
  return cloneForRead(await backendGetItem(storageKey(extId, area, key)));
}

async function writeValueUnlocked(
  extId: string,
  area: Exclude<AnyStorageArea, 'managed'>,
  key: string,
  value: unknown,
): Promise<void> {
  if (area === 'session') {
    let areaMap = sessionStore.get(extId);
    if (!areaMap) {
      areaMap = new Map<string, unknown>();
      sessionStore.set(extId, areaMap);
    }
    areaMap.set(key, value);
    return;
  }
  await backendSetItem(storageKey(extId, area, key), value);
}

async function deleteValueUnlocked(
  extId: string,
  area: Exclude<AnyStorageArea, 'managed'>,
  key: string,
): Promise<void> {
  if (area === 'session') {
    sessionStore.get(extId)?.delete(key);
    return;
  }
  await backendRemoveItem(storageKey(extId, area, key));
}

/**
 * Reads the whole area. Existence is decided by the key snapshot taken
 * under the lock: a listed key is always emitted (a stored `null` is a
 * real value and round-trips); keys that are not listed are never emitted,
 * so a vanished/absent key cannot produce a ghost `null`.
 */
async function readAreaUnlocked(
  extId: string,
  area: Exclude<AnyStorageArea, 'managed'>,
): Promise<Record<string, unknown>> {
  const userKeys = await listAreaKeysUnlocked(extId, area);
  const result = createSafeRecord();
  for (const key of userKeys) {
    assignOwnValue(result, key, await readValueUnlocked(extId, area, key));
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Argument parsing / validation                                       */
/* ------------------------------------------------------------------ */

type ParsedGetKeys =
  | { kind: 'all' }
  | { kind: 'some'; requested: string[]; defaults: Record<string, unknown> | null };

function invalidGetKeysError(): ExtensionError {
  return new ExtensionError(
    'storage-unavailable',
    'Extension storage get keys must be a string, a string array, a defaults object, or null.',
  );
}

function parseGetKeys(keys: unknown): ParsedGetKeys {
  if (keys === null || keys === undefined) return { kind: 'all' };
  if (typeof keys === 'string') {
    return { kind: 'some', requested: [keys], defaults: null };
  }
  if (Array.isArray(keys)) {
    for (const key of keys) {
      if (typeof key !== 'string') throw invalidGetKeysError();
    }
    return { kind: 'some', requested: [...keys], defaults: null };
  }
  if (isPlainObject(keys)) {
    return { kind: 'some', requested: Object.keys(keys), defaults: keys };
  }
  throw invalidGetKeysError();
}

function parseRemoveKeys(keys: unknown): string[] {
  if (typeof keys === 'string') return [keys];
  if (Array.isArray(keys)) {
    for (const key of keys) {
      if (typeof key !== 'string') {
        throw new ExtensionError(
          'storage-unavailable',
          'Extension storage remove keys must be a string or a string array.',
        );
      }
    }
    return [...keys];
  }
  throw new ExtensionError(
    'storage-unavailable',
    'Extension storage remove keys must be a string or a string array.',
  );
}

interface ValidatedEntry {
  key: string;
  value: unknown;
}

function validateSetItems(items: unknown): ValidatedEntry[] {
  if (!isPlainObject(items)) {
    throw new ExtensionError(
      'storage-unavailable',
      'Extension storage set items must be a plain object.',
    );
  }
  const entries: ValidatedEntry[] = [];
  for (const key of Object.keys(items)) {
    entries.push({ key, value: cloneJsonValue(items[key]) });
  }
  return entries;
}

/* ------------------------------------------------------------------ */
/* Quotas (checked against the prospective area, inside the lock)      */
/* ------------------------------------------------------------------ */

function quotaError(extId: string, detail: string): ExtensionError {
  return new ExtensionError(
    'quota-exceeded',
    `Extension storage quota exceeded for "${extId}" (${detail}).`,
  );
}

function enforceQuotas(
  extId: string,
  area: Exclude<AnyStorageArea, 'managed'>,
  prospective: Record<string, unknown>,
  entries: ValidatedEntry[],
): void {
  if (area === 'sync') {
    for (const entry of entries) {
      if (serializedSizeBytes(entry.value) > SUPERFISSION_EXT_STORAGE_SYNC_QUOTA_BYTES_PER_ITEM) {
        throw quotaError(
          extId,
          `sync area limit of ${SUPERFISSION_EXT_STORAGE_SYNC_QUOTA_BYTES_PER_ITEM} bytes per item`,
        );
      }
    }
    if (Object.keys(prospective).length > SUPERFISSION_EXT_STORAGE_SYNC_MAX_ITEMS) {
      throw quotaError(
        extId,
        `sync area limit of ${SUPERFISSION_EXT_STORAGE_SYNC_MAX_ITEMS} items`,
      );
    }
    if (serializedSizeBytes(prospective) > SUPERFISSION_EXT_STORAGE_SYNC_QUOTA_BYTES) {
      throw quotaError(
        extId,
        `sync area limit of ${SUPERFISSION_EXT_STORAGE_SYNC_QUOTA_BYTES} bytes`,
      );
    }
    return;
  }
  const limit =
    area === 'local'
      ? SUPERFISSION_EXT_STORAGE_QUOTA_BYTES
      : SUPERFISSION_EXT_STORAGE_SESSION_QUOTA_BYTES;
  if (serializedSizeBytes(prospective) > limit) {
    throw quotaError(extId, `${area} area limit of ${limit} bytes`);
  }
}

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

async function getUnlocked(
  extId: string,
  area: Exclude<AnyStorageArea, 'managed'>,
  parsed: ParsedGetKeys,
): Promise<Record<string, unknown>> {
  if (parsed.kind === 'all') {
    return readAreaUnlocked(extId, area);
  }
  if (parsed.requested.length === 0) return createSafeRecord();

  const existing = new Set(await listAreaKeysUnlocked(extId, area));
  const result = createSafeRecord();
  for (const key of parsed.requested) {
    if (existing.has(key)) {
      // Existence came from the key snapshot, so a stored null round-trips.
      assignOwnValue(result, key, await readValueUnlocked(extId, area, key));
    } else if (
      parsed.defaults !== null &&
      Object.prototype.hasOwnProperty.call(parsed.defaults, key)
    ) {
      assignOwnValue(result, key, parsed.defaults[key]);
    }
  }
  return result;
}

/**
 * Reads values from an extension storage area, mirroring `chrome.storage`.
 *
 * - `keys` omitted/null: returns every item in the area.
 * - `keys` string/array: returns only present items (missing keys omitted).
 * - `keys` defaults object: missing keys fall back to their default values.
 * - 'managed': read-only empty area; returns {} merged with any defaults.
 */
export async function getStorage(
  extId: string,
  area: StorageAreaName,
  keys?: string | string[] | Record<string, unknown> | null,
): Promise<Record<string, unknown>> {
  const resolvedArea = resolveStorageArea(area);
  const parsed = parseGetKeys(keys as unknown);

  if (resolvedArea === 'managed') {
    const result = createSafeRecord();
    if (parsed.kind === 'some' && parsed.defaults !== null) {
      for (const key of parsed.requested) {
        assignOwnValue(result, key, parsed.defaults[key]);
      }
    }
    return result;
  }

  return withAreaLock(extId, resolvedArea, () => getUnlocked(extId, resolvedArea, parsed));
}

export async function setStorage(
  extId: string,
  area: StorageAreaName,
  items: Record<string, unknown>,
): Promise<void> {
  const resolvedArea = resolveStorageArea(area);
  if (resolvedArea === 'managed') throw managedReadOnlyError();

  const entries = validateSetItems(items as unknown);
  if (entries.length === 0) return;

  await withAreaLock(extId, resolvedArea, async () => {
    const prospective = await readAreaUnlocked(extId, resolvedArea);

    // Snapshot the touched keys for rollback before writing anything.
    const snapshot = new Map<string, { exists: boolean; value?: unknown }>();
    for (const entry of entries) {
      if (Object.prototype.hasOwnProperty.call(prospective, entry.key)) {
        snapshot.set(entry.key, { exists: true, value: prospective[entry.key] });
      } else {
        snapshot.set(entry.key, { exists: false });
      }
      assignOwnValue(prospective, entry.key, entry.value);
    }

    enforceQuotas(extId, resolvedArea, prospective, entries);

    try {
      for (const entry of entries) {
        await writeValueUnlocked(extId, resolvedArea, entry.key, entry.value);
      }
    } catch (error) {
      // Best-effort rollback to the pre-write snapshot, still under lock.
      for (const entry of entries) {
        try {
          const before = snapshot.get(entry.key);
          if (before?.exists) {
            await writeValueUnlocked(extId, resolvedArea, entry.key, before.value);
          } else {
            await deleteValueUnlocked(extId, resolvedArea, entry.key);
          }
        } catch {
          // Preserve the original failure.
        }
      }
      throw toStorageUnavailable(error);
    }
  });
}

export async function removeStorage(
  extId: string,
  area: StorageAreaName,
  keys: string | string[],
): Promise<void> {
  const resolvedArea = resolveStorageArea(area);
  if (resolvedArea === 'managed') throw managedReadOnlyError();

  const requested = parseRemoveKeys(keys as unknown);
  if (requested.length === 0) return;

  await withAreaLock(extId, resolvedArea, async () => {
    for (const key of requested) {
      await deleteValueUnlocked(extId, resolvedArea, key);
    }
  });
}

export async function clearStorage(
  extId: string,
  area: StorageAreaName,
): Promise<void> {
  const resolvedArea = resolveStorageArea(area);
  if (resolvedArea === 'managed') throw managedReadOnlyError();

  await withAreaLock(extId, resolvedArea, async () => {
    if (resolvedArea === 'session') {
      sessionStore.delete(extId);
      return;
    }
    const userKeys = await listAreaKeysUnlocked(extId, resolvedArea);
    for (const key of userKeys) {
      await deleteValueUnlocked(extId, resolvedArea, key);
    }
  });
}

/**
 * Bytes in use for an extension area, mirroring `chrome.storage`'s
 * `getBytesInUse`: the serialized size of the whole area, or of the
 * subset named by `keys` (string / string array / null for all).
 * Returns 0 for the empty 'managed' area and for missing keys.
 */
export async function getBytesInUse(
  extId: string,
  area: StorageAreaName,
  keys?: string | string[] | Record<string, unknown> | null,
): Promise<number> {
  const resolvedArea = resolveStorageArea(area);
  const parsed = parseGetKeys(keys as unknown);
  if (resolvedArea === 'managed') return 0;

  return withAreaLock(extId, resolvedArea, async () => {
    let subset: Record<string, unknown>;
    if (parsed.kind === 'all') {
      subset = await readAreaUnlocked(extId, resolvedArea);
    } else {
      subset = createSafeRecord();
      const existing = new Set(await listAreaKeysUnlocked(extId, resolvedArea));
      for (const key of parsed.requested) {
        if (existing.has(key)) {
          assignOwnValue(
            subset,
            key,
            await readValueUnlocked(extId, resolvedArea, key),
          );
        }
      }
    }
    if (Object.keys(subset).length === 0) return 0;
    return serializedSizeBytes(subset);
  });
}

/** Clears every area for an extension (e.g. on uninstall purge). */
export async function clearAllStorageForExtension(extId: string): Promise<void> {
  await clearStorage(extId, 'local');
  await clearStorage(extId, 'sync');
  await clearStorage(extId, 'session');
}
