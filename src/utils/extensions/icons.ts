import { getExtensionFile } from './store';
import type { InstalledExtension } from './types';

const FALLBACK_BACKGROUND = '#7967dd';

const MIME_BY_EXTENSION: Record<string, string> = {
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  ico: 'image/x-icon',
  gif: 'image/gif',
  bmp: 'image/bmp',
  avif: 'image/avif'
};

export type ExtensionIconFileGetter = (
  extId: string,
  path: string
) => Promise<Blob | string | ArrayBuffer | ArrayBufferView | null | undefined> | Blob | string | null | undefined;

export type ExtensionIconFiles =
  | Map<string, Blob | string | ArrayBuffer | ArrayBufferView | null | undefined>
  | Record<string, Blob | string | ArrayBuffer | ArrayBufferView | null | undefined>;

const iconUrlCache = new Map<string, string>();

interface IconCandidate {
  path: string;
  size: number;
  sourceRank: number;
  order: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseIconSize(key: string): number {
  const match = /^\s*(\d+)/.exec(key);
  if (!match) return -1;
  const size = parseInt(match[1], 10);
  return Number.isFinite(size) ? size : -1;
}

function collectIconCandidates(manifest: Record<string, unknown>): string[] {
  const candidates: IconCandidate[] = [];
  let order = 0;

  const addPath = (path: unknown, size: number, sourceRank: number): void => {
    if (typeof path !== 'string') return;
    const trimmed = path.trim();
    if (!trimmed) return;
    candidates.push({ path: trimmed, size, sourceRank, order: order++ });
  };

  const addSizeMap = (value: unknown, sourceRank: number): void => {
    if (!isRecord(value)) return;
    for (const [key, path] of Object.entries(value)) {
      addPath(path, parseIconSize(key), sourceRank);
    }
  };

  const addDefaultIcon = (value: unknown): void => {
    if (typeof value === 'string') {
      // A string default_icon carries no declared size, so it sorts below
      // every numeric size (and ties with non-numeric keys at -1).
      addPath(value, -1, 1);
    } else {
      addSizeMap(value, 1);
    }
  };

  // Icons dict first (sourceRank 0), then the action family (sourceRank 1).
  addSizeMap(manifest.icons, 0);
  for (const key of ['action', 'browser_action', 'page_action']) {
    const action = manifest[key];
    if (isRecord(action)) addDefaultIcon(action.default_icon);
  }

  // Management tile prefers larger icons: pure size-desc ordering, with the
  // icons dict winning ties over action dicts, then declaration order.
  candidates.sort(
    (a, b) => b.size - a.size || a.sourceRank - b.sourceRank || a.order - b.order
  );

  const seen = new Set<string>();
  const paths: string[] = [];
  for (const candidate of candidates) {
    if (seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    paths.push(candidate.path);
  }
  return paths;
}

function mimeForPath(path: string): string | null {
  const clean = path.split(/[?#]/)[0].toLowerCase();
  const match = /\.([a-z0-9]+)$/.exec(clean);
  if (!match) return null;
  return MIME_BY_EXTENSION[match[1]] ?? null;
}

async function sniffMime(blob: Blob): Promise<string | null> {
  try {
    if (typeof blob.slice !== 'function') return null;
    const head = blob.slice(0, 512);
    if (!head || typeof head.arrayBuffer !== 'function') return null;
    const bytes = new Uint8Array(await head.arrayBuffer());
    if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
      return 'image/png';
    }
    if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
      return 'image/jpeg';
    }
    if (bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
      return 'image/gif';
    }
    if (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
      return 'image/webp';
    }
    if (bytes.length >= 12 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
      const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
      if (brand === 'avif' || brand === 'avis') return 'image/avif';
    }
    if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) {
      return 'image/x-icon';
    }
    if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) {
      return 'image/bmp';
    }
    try {
      const text = new TextDecoder('utf-8')
        .decode(bytes)
        .replace(/^\uFEFF/, '')
        .trim()
        .toLowerCase();
      if (text.includes('<svg')) return 'image/svg+xml';
    } catch {
      // Not text; fall through to extension inference.
    }
    return null;
  } catch {
    return null;
  }
}

async function blobForObjectUrl(blob: Blob, path: string): Promise<Blob> {
  const type = typeof blob.type === 'string' ? blob.type.trim().toLowerCase() : '';
  if (type.startsWith('image/')) return blob;
  const mime = (await sniffMime(blob)) ?? mimeForPath(path);
  if (!mime) return blob;
  try {
    return new Blob([blob], { type: mime });
  } catch {
    return blob;
  }
}

function normalizeLookupPath(path: string): string {
  const clean = path.trim().replace(/\\/g, '/').split(/[?#]/)[0];
  const stack: string[] = [];
  for (const segment of clean.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.join('/');
}

function lookupInFiles(files: unknown, path: string): unknown {
  try {
    if (files instanceof Map) {
      if (files.has(path)) return files.get(path);
      const wanted = normalizeLookupPath(path).toLowerCase();
      for (const [key, value] of files.entries()) {
        if (typeof key === 'string' && normalizeLookupPath(key).toLowerCase() === wanted) return value;
      }
      return undefined;
    }
    if (isRecord(files)) {
      if (Object.prototype.hasOwnProperty.call(files, path)) return files[path];
      const wanted = normalizeLookupPath(path).toLowerCase();
      for (const [key, value] of Object.entries(files)) {
        if (normalizeLookupPath(key).toLowerCase() === wanted) return value;
      }
      return undefined;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function callGetter(
  getter: (...args: never[]) => unknown,
  thisArg: unknown,
  extId: string,
  path: string
): Promise<unknown> {
  if (getter.length === 1) {
    return await (getter as (path: string) => unknown).call(thisArg, path);
  }
  const result = await (getter as (extId: string, path: string) => unknown).call(thisArg, extId, path);
  if ((result === null || result === undefined) && getter.length === 0) {
    // A rest/zero-arg mock may expect just (path).
    try {
      const alt = await (getter as (path: string) => unknown).call(thisArg, path);
      if (alt !== null && alt !== undefined) return alt;
    } catch {
      // Keep the original empty result.
    }
  }
  return result;
}

/**
 * Revokes every cached object URL belonging to `extId`, dropping them from
 * the module cache so a later resolve re-fetches and re-creates them.
 */
export function revokeExtensionIconUrls(extId: string): void {
  try {
    if (typeof extId !== 'string' || !extId) return;
    const prefix = `${extId}:`;
    for (const [key, url] of [...iconUrlCache.entries()]) {
      if (!key.startsWith(prefix)) continue;
      iconUrlCache.delete(key);
      try {
        if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
          URL.revokeObjectURL(url);
        }
      } catch {
        // Best effort only.
      }
    }
  } catch {
    // Never throws.
  }
}

export async function resolveExtensionIcon(
  ext: InstalledExtension,
  getFileOrFiles?: ExtensionIconFileGetter | ExtensionIconFiles
): Promise<string | null> {
  try {
    if (!ext || typeof ext !== 'object') return null;
    const extRecord = ext as unknown as Record<string, unknown>;

    let manifest: Record<string, unknown> | null = null;
    if (isRecord(extRecord.manifest)) {
      manifest = extRecord.manifest;
    } else if (
      !('manifest' in extRecord) &&
      ('icons' in extRecord ||
        'action' in extRecord ||
        'browser_action' in extRecord ||
        'page_action' in extRecord ||
        'manifest_version' in extRecord)
    ) {
      // A bare manifest was passed (some callers do this together with a
      // files map / getter as the second argument).
      manifest = extRecord;
    }
    if (!manifest) return null;

    const extId = typeof extRecord.id === 'string' ? extRecord.id : '';

    let getter: ((...args: never[]) => unknown) | null = null;
    let files: unknown;
    if (typeof getFileOrFiles === 'function') {
      getter = getFileOrFiles as (...args: never[]) => unknown;
    } else if (getFileOrFiles !== undefined) {
      const options = getFileOrFiles as Record<string, unknown>;
      if (isRecord(options) && typeof options.getFile === 'function') {
        getter = options.getFile as (...args: never[]) => unknown;
      } else if (isRecord(options) && typeof options.getExtensionFile === 'function') {
        getter = options.getExtensionFile as (...args: never[]) => unknown;
      } else if (isRecord(options) && options.files !== undefined) {
        files = options.files;
      } else {
        files = getFileOrFiles;
      }
    } else if (typeof extRecord.getFile === 'function') {
      getter = extRecord.getFile as (...args: never[]) => unknown;
    } else if (typeof extRecord.getExtensionFile === 'function') {
      getter = extRecord.getExtensionFile as (...args: never[]) => unknown;
    } else if (extRecord.files !== undefined) {
      files = extRecord.files;
    }

    // The store needs an id; injected getters/maps may not.
    if (!getter && files === undefined && !extId) return null;

    const updatedAt: unknown = extRecord.updatedAt;
    const candidates = collectIconCandidates(manifest);

    for (const path of candidates) {
      const cacheKey = extId ? `${extId}:${path}:${updatedAt ?? ''}` : '';
      if (cacheKey) {
        const cached = iconUrlCache.get(cacheKey);
        if (cached) return cached;
      }

      let result: unknown;
      try {
        if (getter) {
          result = await callGetter(getter, extRecord, extId, path);
        } else if (files !== undefined) {
          result = lookupInFiles(files, path);
        } else {
          // The store normalizes paths and falls back case-insensitively.
          result = await getExtensionFile(extId, path);
        }
      } catch {
        continue;
      }
      if (!result) continue;

      if (typeof result === 'string') {
        const trimmed = result.trim();
        if (!trimmed) continue;
        if (trimmed.startsWith('<') && trimmed.toLowerCase().includes('<svg')) {
          // Raw SVG markup (e.g. from a text getter) becomes an SVG blob.
          result = new Blob([trimmed], { type: 'image/svg+xml' });
        } else {
          if (cacheKey) iconUrlCache.set(cacheKey, trimmed);
          return trimmed;
        }
      }

      let blob: Blob;
      try {
        if (result instanceof ArrayBuffer || ArrayBuffer.isView(result)) {
          blob = new Blob([result as ArrayBuffer], { type: mimeForPath(path) ?? '' });
        } else if (typeof result === 'object') {
          blob = result as Blob;
        } else {
          continue;
        }
      } catch {
        continue;
      }

      if (typeof blob.size === 'number' && blob.size <= 0) continue;

      try {
        if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
        const prepared = await blobForObjectUrl(blob, path);
        const url = URL.createObjectURL(prepared);
        if (typeof url !== 'string' || !url) continue;
        if (cacheKey) iconUrlCache.set(cacheKey, url);
        return url;
      } catch {
        continue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function firstGrapheme(value: string): string {
  try {
    const Segmenter = (
      Intl as unknown as {
        Segmenter?: new (
          locale?: string,
          options?: { granularity?: string }
        ) => { segment(input: string): Iterable<{ segment: string }> };
      }
    ).Segmenter;
    if (typeof Segmenter === 'function') {
      const segmenter = new Segmenter(undefined, { granularity: 'grapheme' });
      for (const part of segmenter.segment(value)) return part.segment;
    }
  } catch {
    // Fall through to code-point slicing.
  }
  return [...value][0] ?? '';
}

export function fallbackExtensionIcon(name: string): string {
  let raw: unknown = name;
  if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>;
    if (typeof record.name === 'string') {
      raw = record.name;
    } else if (isRecord(record.manifest) && typeof record.manifest.name === 'string') {
      raw = record.manifest.name;
    } else {
      raw = '';
    }
  }

  let display = typeof raw === 'string' ? raw.trim() : '';
  if (display.startsWith('__MSG_')) {
    let inner = display.slice('__MSG_'.length);
    if (inner.endsWith('__')) inner = inner.slice(0, -2);
    display = inner.trim();
  }
  if (!display || /^_+$/.test(display)) display = '?';

  const initial = firstGrapheme(display).toUpperCase() || '?';
  const svg = `<svg viewBox="0 0 64 64"><rect width="64" height="64" fill="${FALLBACK_BACKGROUND}"/><text x="50%" y="50%" text-anchor="middle" dominant-baseline="central" font-family="sans-serif" font-size="32" font-weight="600" fill="#ffffff">${escapeXml(initial)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
