import { getExtensionFile } from './store';
import type { InstalledExtension } from './types';

const FALLBACK_BACKGROUND = '#7967dd';

function largestIconPath(icons: Record<string, string> | undefined): string | null {
  if (!icons || typeof icons !== 'object') return null;
  let largest: { size: number; path: string } | null = null;
  for (const [key, path] of Object.entries(icons)) {
    if (typeof path !== 'string' || !path) continue;
    const size = parseInt(key, 10);
    if (!Number.isFinite(size)) continue;
    if (!largest || size > largest.size) largest = { size, path };
  }
  return largest ? largest.path : null;
}

function normalizePath(path: string): string {
  return path
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.')
    .join('/');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export async function resolveExtensionIcon(ext: InstalledExtension): Promise<string | null> {
  try {
    if (!ext || typeof ext.id !== 'string' || !ext.id) return null;
    const manifest = ext.manifest;
    if (!manifest || typeof manifest !== 'object') return null;

    const candidates: string[] = [];
    const addCandidate = (path: string | null | undefined): void => {
      if (typeof path !== 'string' || !path) return;
      for (const candidate of [path, normalizePath(path)]) {
        if (candidate && !candidates.includes(candidate)) candidates.push(candidate);
      }
    };

    const defaultIcon = manifest.action?.default_icon;
    if (typeof defaultIcon === 'string') {
      addCandidate(defaultIcon);
    } else if (defaultIcon) {
      addCandidate(largestIconPath(defaultIcon));
    }

    addCandidate(largestIconPath(manifest.icons));

    for (const path of candidates) {
      try {
        const blob = await getExtensionFile(ext.id, path);
        if (!blob) continue;
        return URL.createObjectURL(blob);
      } catch {
        continue;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function fallbackExtensionIcon(name: string): string {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  const initial = ([...trimmed][0] ?? '?').toUpperCase();
  const svg = `<svg viewBox="0 0 64 64"><rect width="64" height="64" fill="${FALLBACK_BACKGROUND}"/><text x="50%" y="50%" text-anchor="middle" dominant-baseline="central" font-family="sans-serif" font-size="32" font-weight="600" fill="#ffffff">${escapeXml(initial)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
