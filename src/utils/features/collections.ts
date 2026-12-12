/**
 * Named collections of saved pages with notes (Edge Collections / Arc Easel
 * style). A collection is an ordered, named set of pages gathered for a
 * task or project, each optionally carrying a short note. This is distinct
 * from bookmark folders (see browserData.ts): collections have their own
 * identity, timestamps, and per-item notes, and are not part of the
 * bookmarks bar / folder tree.
 *
 * Pure and deterministic: no DOM, storage, or imports. Clock and id sources
 * are injectable (`now` / `id` parameters) so callers and tests never depend
 * on the wall clock. URL sanitization mirrors browserData.webUrl locally
 * (absolute http(s) only, no embedded credentials, 4096-char cap) instead of
 * importing it, keeping this module standalone.
 *
 * Mutator contract (addToCollection / removeFromCollection / moveItem /
 * renameCollection / deleteCollection / clearCollection):
 * - Inputs are never mutated. A successful change returns a NEW array in
 *   which only the touched collections are new objects (untouched entries
 *   keep reference identity).
 * - A change that cannot be applied returns `null` and leaves the input
 *   untouched: target collection (or item) missing, invalid URL/name, or a
 *   cap reached. Callers distinguish "applied" vs "rejected" by null.
 * - Idempotent no-ops return the ORIGINAL array reference unchanged and do
 *   not bump `updatedAt`: adding a URL already in the collection (first
 *   wins; existing title/note are kept), renaming to the same sanitized
 *   name, or clearing an already-empty collection.
 * - Applied changes set `updatedAt` to the resolved `now` (injected value,
 *   else Date.now(), else 0 for an explicitly invalid `now`).
 */

export const MAX_COLLECTIONS = 50;
export const MAX_ITEMS_PER_COLLECTION = 200;
export const MAX_COLLECTION_ITEMS = MAX_ITEMS_PER_COLLECTION;
export const MAX_NAME_LENGTH = 64;
export const MAX_TITLE_LENGTH = 200;
export const MAX_NOTE_LENGTH = 500;
export const MAX_URL_LENGTH = 4096;
export const MAX_ID_LENGTH = 128;

export interface CollectionItem {
    url: string;
    title: string;
    note?: string;
    addedAt: number;
}

export interface Collection {
    id: string;
    name: string;
    items: CollectionItem[];
    createdAt: number;
    updatedAt: number;
}

/** Input for addToCollection; `title` falls back to the URL hostname. */
export interface CollectionItemInput {
    url: string;
    title?: string;
    note?: string;
}

export interface CollectionSearchMatch {
    collection: Collection;
    /** True when the collection name itself matched the query. */
    nameMatched: boolean;
    /** Items whose title, URL, or note matched (empty for name-only hits). */
    matchedItems: CollectionItem[];
}

function resolveNow(now?: number): number {
    if (now === undefined) return Date.now();
    return typeof now === "number" && Number.isFinite(now) && now >= 0 ? now : 0;
}

function sanitizeTimestamp(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

// Local mirror of the browserData.webUrl rules: string input up to 4096
// chars, absolute http:/https: URL, no username/password; the canonical
// href is returned (e.g. "https://example.com" -> "https://example.com/").
function sanitizeUrl(value: unknown): string | null {
    if (typeof value !== "string" || value.length > MAX_URL_LENGTH) return null;
    try {
        const url = new URL(value);
        if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) {
            return null;
        }
        return url.href;
    } catch {
        return null;
    }
}

// Identity used to compare URLs already stored in hand-built collections:
// the canonical href when parseable, otherwise the raw stored string.
function urlIdentity(value: unknown): string {
    if (typeof value !== "string") return "";
    return sanitizeUrl(value) ?? value;
}

function urlRef(value: unknown): string {
    const raw =
        typeof value === "string"
            ? value
            : value && typeof value === "object"
              ? (value as { url?: unknown }).url
              : undefined;
    return typeof raw === "string" ? (sanitizeUrl(raw) ?? raw) : "";
}

function sanitizeId(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const id = value.trim();
    if (!id || id.length > MAX_ID_LENGTH) return null;
    if (/[\s\u0000-\u001f\u007f-\u009f]/.test(id)) return null;
    return id;
}

function sanitizeName(value: unknown): string | null {
    if (typeof value !== "string") return null;
    const cleaned = value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, MAX_NAME_LENGTH)
        .trimEnd();
    return cleaned ? cleaned : null;
}

function hostnameOf(url: string): string {
    try {
        const host = new URL(url).hostname;
        return (host || url).slice(0, MAX_TITLE_LENGTH);
    } catch {
        return url.slice(0, MAX_TITLE_LENGTH);
    }
}

function sanitizeTitle(value: unknown, url: string): string {
    if (typeof value === "string") {
        const cleaned = value
            .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, MAX_TITLE_LENGTH)
            .trimEnd();
        if (cleaned) return cleaned;
    }
    return hostnameOf(url);
}

// Notes keep newlines/tabs; other control characters become spaces. Empty
// notes are omitted entirely rather than stored as "".
function sanitizeNote(value: unknown): string | undefined {
    if (typeof value !== "string") return undefined;
    const cleaned = value
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, " ")
        .trim()
        .slice(0, MAX_NOTE_LENGTH)
        .trimEnd();
    return cleaned ? cleaned : undefined;
}

let idCounter = 0;

function generateId(now: number): string {
    idCounter += 1;
    const random = Math.random().toString(36).slice(2, 8);
    return `col_${now.toString(36)}_${idCounter.toString(36)}${random}`;
}

function parseItem(entry: unknown): CollectionItem | null {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
    const record = entry as Record<string, unknown>;
    const url = sanitizeUrl(record.url);
    if (!url) return null;
    const note = sanitizeNote(record.note);
    return {
        url,
        title: sanitizeTitle(record.title, url),
        ...(note !== undefined ? { note } : {}),
        addedAt: sanitizeTimestamp(record.addedAt),
    };
}

/**
 * Sanitize untrusted data into collections. Accepts an already-parsed value
 * or a JSON string (see serializeCollections). Rules: at most
 * MAX_COLLECTIONS collections and MAX_ITEMS_PER_COLLECTION items each;
 * first entry wins for duplicate collection ids and for duplicate canonical
 * URLs within a collection; collections with an invalid id or an empty
 * sanitized name are skipped; item titles fall back to the hostname;
 * timestamps that are not finite numbers >= 0 become 0; unknown fields are
 * stripped. Non-array / unparseable input yields [].
 */
export function parseCollections(raw: unknown): Collection[] {
    let value: unknown = raw;
    if (typeof value === "string") {
        try {
            value = JSON.parse(value);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(value)) return [];
    const seenIds = new Set<string>();
    const collections: Collection[] = [];
    for (const entry of value) {
        if (collections.length >= MAX_COLLECTIONS) break;
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const record = entry as Record<string, unknown>;
        const id = sanitizeId(record.id);
        if (!id || seenIds.has(id)) continue;
        const name = sanitizeName(record.name);
        if (!name) continue;
        seenIds.add(id);
        const items: CollectionItem[] = [];
        if (Array.isArray(record.items)) {
            const seenUrls = new Set<string>();
            for (const rawItem of record.items) {
                if (items.length >= MAX_ITEMS_PER_COLLECTION) break;
                const item = parseItem(rawItem);
                if (!item || seenUrls.has(item.url)) continue;
                seenUrls.add(item.url);
                items.push(item);
            }
        }
        collections.push({
            id,
            name,
            items,
            createdAt: sanitizeTimestamp(record.createdAt),
            updatedAt: sanitizeTimestamp(record.updatedAt),
        });
    }
    return collections;
}

/** Serialize by sanitizing first, so storage never holds unsanitized data. */
export function serializeCollections(collections: Collection[]): string {
    return JSON.stringify(parseCollections(collections));
}

/**
 * Create an empty collection. Returns null when the sanitized name is
 * empty. An invalid supplied `id` falls back to a generated one; the
 * MAX_COLLECTIONS cap is the caller's concern (append, then
 * parseCollections/serializeCollections enforces it).
 */
export function createCollection(name: string, now?: number, id?: string): Collection | null {
    const cleanName = sanitizeName(name);
    if (!cleanName) return null;
    const ts = resolveNow(now);
    return {
        id: sanitizeId(id) ?? generateId(ts),
        name: cleanName,
        items: [],
        createdAt: ts,
        updatedAt: ts,
    };
}

function findCollection(collections: Collection[], collectionId: string): number {
    return collections.findIndex(
        (collection) =>
            !!collection && typeof collection === "object" && collection.id === collectionId
    );
}

function itemsOf(collection: Collection): CollectionItem[] {
    return Array.isArray(collection.items) ? collection.items : [];
}

/**
 * Append a page to a collection. On success returns a new array with the
 * item appended (canonical URL, hostname-fallback title, note omitted when
 * empty, `addedAt` = resolved now) and `updatedAt` bumped. Returns the
 * original array unchanged if the canonical URL is already present (first
 * wins; title/note are not updated). Returns null if the collection is
 * missing, the URL is invalid, or the collection already holds
 * MAX_ITEMS_PER_COLLECTION items.
 */
export function addToCollection(
    collections: Collection[],
    collectionId: string,
    item: CollectionItemInput,
    now?: number
): Collection[] | null {
    if (!Array.isArray(collections) || typeof collectionId !== "string") return null;
    if (!item || typeof item !== "object") return null;
    const index = findCollection(collections, collectionId);
    if (index < 0) return null;
    const url = sanitizeUrl(item.url);
    if (!url) return null;
    const collection = collections[index];
    const existing = itemsOf(collection);
    if (existing.some((entry) => !!entry && urlIdentity(entry.url) === url)) return collections;
    if (existing.length >= MAX_ITEMS_PER_COLLECTION) return null;
    const ts = resolveNow(now);
    const note = sanitizeNote(item.note);
    const added: CollectionItem = {
        url,
        title: sanitizeTitle(item.title, url),
        ...(note !== undefined ? { note } : {}),
        addedAt: ts,
    };
    const next = collections.slice();
    next[index] = { ...collection, items: [...existing, added], updatedAt: ts };
    return next;
}

/**
 * Remove the item with the given URL (canonicalized before comparing) from
 * a collection, bumping its `updatedAt`. Returns null if the collection or
 * item is missing.
 */
export function removeFromCollection(
    collections: Collection[],
    collectionId: string,
    url: string | Pick<CollectionItem, "url">,
    now?: number
): Collection[] | null {
    if (!Array.isArray(collections) || typeof collectionId !== "string") return null;
    const target = urlRef(url);
    if (!target) return null;
    const index = findCollection(collections, collectionId);
    if (index < 0) return null;
    const collection = collections[index];
    const items = itemsOf(collection);
    const itemIndex = items.findIndex((entry) => !!entry && urlIdentity(entry.url) === target);
    if (itemIndex < 0) return null;
    const next = collections.slice();
    next[index] = {
        ...collection,
        items: items.filter((_, entryIndex) => entryIndex !== itemIndex),
        updatedAt: resolveNow(now),
    };
    return next;
}

/**
 * Move an item between collections, preserving its title, note, and
 * original `addedAt`, and bumping both collections' `updatedAt`. If the
 * destination already holds the canonical URL the duplicate there wins:
 * the item is still removed from the source and the destination is left
 * untouched. Returns null (no change) if either collection is missing, the
 * item is not in the source, source and destination are the same, or the
 * destination is full.
 */
export function moveItem(
    collections: Collection[],
    fromCollectionId: string,
    toCollectionId: string,
    url: string | Pick<CollectionItem, "url">,
    now?: number
): Collection[] | null {
    if (!Array.isArray(collections)) return null;
    if (typeof fromCollectionId !== "string" || typeof toCollectionId !== "string") return null;
    if (fromCollectionId === toCollectionId) return null;
    const target = urlRef(url);
    if (!target) return null;
    const fromIndex = findCollection(collections, fromCollectionId);
    const toIndex = findCollection(collections, toCollectionId);
    if (fromIndex < 0 || toIndex < 0) return null;
    const source = collections[fromIndex];
    const dest = collections[toIndex];
    const sourceItems = itemsOf(source);
    const itemIndex = sourceItems.findIndex((entry) => !!entry && urlIdentity(entry.url) === target);
    if (itemIndex < 0) return null;
    const destItems = itemsOf(dest);
    const alreadyInDest = destItems.some((entry) => !!entry && urlIdentity(entry.url) === target);
    if (!alreadyInDest && destItems.length >= MAX_ITEMS_PER_COLLECTION) return null;
    const ts = resolveNow(now);
    const next = collections.slice();
    next[fromIndex] = {
        ...source,
        items: sourceItems.filter((_, entryIndex) => entryIndex !== itemIndex),
        updatedAt: ts,
    };
    if (!alreadyInDest) {
        next[toIndex] = { ...dest, items: [...destItems, sourceItems[itemIndex]], updatedAt: ts };
    }
    return next;
}

/**
 * Rename a collection (name sanitized as in parseCollections), bumping
 * `updatedAt`. Renaming to the current sanitized name returns the original
 * array unchanged. Returns null if the collection is missing or the new
 * name sanitizes to empty.
 */
export function renameCollection(
    collections: Collection[],
    collectionId: string,
    name: string,
    now?: number
): Collection[] | null {
    if (!Array.isArray(collections) || typeof collectionId !== "string") return null;
    const cleanName = sanitizeName(name);
    if (!cleanName) return null;
    const index = findCollection(collections, collectionId);
    if (index < 0) return null;
    if (collections[index].name === cleanName) return collections;
    const next = collections.slice();
    next[index] = { ...collections[index], name: cleanName, updatedAt: resolveNow(now) };
    return next;
}

/** Remove a collection entirely. Returns null if it does not exist. */
export function deleteCollection(
    collections: Collection[],
    collectionId: string
): Collection[] | null {
    if (!Array.isArray(collections) || typeof collectionId !== "string") return null;
    const index = findCollection(collections, collectionId);
    if (index < 0) return null;
    return collections.filter((_, entryIndex) => entryIndex !== index);
}

/**
 * Empty a collection's items, bumping its `updatedAt`. Clearing an
 * already-empty collection returns the original array unchanged. Returns
 * null if the collection is missing.
 */
export function clearCollection(
    collections: Collection[],
    collectionId: string,
    now?: number
): Collection[] | null {
    if (!Array.isArray(collections) || typeof collectionId !== "string") return null;
    const index = findCollection(collections, collectionId);
    if (index < 0) return null;
    const collection = collections[index];
    if (itemsOf(collection).length === 0) return collections;
    const next = collections.slice();
    next[index] = { ...collection, items: [], updatedAt: resolveNow(now) };
    return next;
}

/**
 * Case-insensitive substring search over collection names and item
 * title/URL/note. Returns one match per matching collection, in input
 * order: `nameMatched` flags name hits (which may have no `matchedItems`),
 * and `matchedItems` lists only the matching items. An empty or
 * whitespace-only query matches nothing. Results reference the input
 * collections/items (read-only; do not mutate them).
 */
export function searchCollections(
    collections: Collection[],
    query: string
): CollectionSearchMatch[] {
    if (!Array.isArray(collections) || typeof query !== "string") return [];
    const needle = query
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .toLowerCase();
    if (!needle) return [];
    const matches: CollectionSearchMatch[] = [];
    for (const collection of collections) {
        if (!collection || typeof collection !== "object") continue;
        const nameMatched =
            typeof collection.name === "string" && collection.name.toLowerCase().includes(needle);
        const matchedItems = itemsOf(collection).filter(
            (item) =>
                !!item &&
                typeof item === "object" &&
                [item.title, item.url, item.note].some(
                    (value) => typeof value === "string" && value.toLowerCase().includes(needle)
                )
        );
        if (nameMatched || matchedItems.length > 0) {
            matches.push({ collection, nameMatched, matchedItems });
        }
    }
    return matches;
}
