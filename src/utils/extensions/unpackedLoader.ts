import { ExtensionError } from './errors';

const MAX_EXTENSION_FILES = 500;
const MAX_EXTENSION_TOTAL_BYTES = 20 * 1024 * 1024;

function normalizePath(raw: string): string {
  if (
    !raw ||
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    /^[a-zA-Z]:/.test(raw) ||
    /%2e|%2f|%5c/i.test(raw)
  ) {
    throw new ExtensionError('invalid-manifest', `Invalid extension file path "${raw}".`);
  }
  const segments = raw
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');
  for (const segment of segments) {
    if (segment === '..' || /^[a-zA-Z]:$/.test(segment) || segment.includes('\0')) {
      throw new ExtensionError('invalid-manifest', `Invalid extension file path "${raw}".`);
    }
  }
  return segments.join('/');
}

function isIgnored(normalizedPath: string): boolean {
  if (!normalizedPath) return true;
  return normalizedPath
    .split('/')
    .some((segment) => segment === '__MACOSX' || segment.startsWith('._'));
}

export async function readUnpackedFiles(
  input: File[] | FileList,
): Promise<Map<string, Blob>> {
  const candidates: Array<{ file: File; path: string }> = [];

  for (const file of Array.from(input)) {
    const webkitRelativePath = (file as any).webkitRelativePath as string | undefined;
    const rawPath = webkitRelativePath ? String(webkitRelativePath) : file.name;
    const path = normalizePath(rawPath);
    if (isIgnored(path)) continue;
    candidates.push({ file, path });
  }

  let stripSegment: string | null = null;
  if (candidates.length > 0) {
    const firstSegment = candidates[0].path.split('/')[0];
    const allShareFirstSegment = candidates.every((candidate) => {
      const segments = candidate.path.split('/');
      return segments.length > 1 && segments[0] === firstSegment;
    });
    if (allShareFirstSegment && firstSegment) {
      stripSegment = firstSegment;
    }
  }

  if (candidates.length > MAX_EXTENSION_FILES) {
    throw new ExtensionError(
      'invalid-manifest',
      `Extension has too many files (limit ${MAX_EXTENSION_FILES}). Remove unused files, then load it again.`,
    );
  }
  const totalBytes = candidates.reduce((sum, candidate) => sum + candidate.file.size, 0);
  if (totalBytes > MAX_EXTENSION_TOTAL_BYTES) {
    throw new ExtensionError(
      'invalid-manifest',
      'Extension files are too large to load on this device (20 MB limit). Remove large or unused files, then load it again.',
    );
  }

  const files = new Map<string, Blob>();
  const seenLowercase = new Set<string>();
  for (const candidate of candidates) {
    const key = stripSegment
      ? candidate.path.slice(stripSegment.length + 1)
      : candidate.path;
    if (!key) continue;
    const lower = key.toLowerCase();
    if (seenLowercase.has(lower)) {
      throw new ExtensionError('invalid-manifest', `Duplicate extension file path "${key}" after normalization.`);
    }
    seenLowercase.add(lower);
    files.set(key, candidate.file);
  }

  if (!files.has('manifest.json')) {
    throw new ExtensionError(
      'missing-manifest',
      'No manifest.json found at the root of the unpacked extension.',
    );
  }

  return files;
}

export async function findManifestFile(
  files: Map<string, Blob>,
): Promise<string> {
  const manifest = files.get('manifest.json');
  if (!manifest) {
    throw new ExtensionError(
      'missing-manifest',
      'No manifest.json found at the root of the unpacked extension.',
    );
  }
  return manifest.text();
}
