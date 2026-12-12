import { ExtensionError } from './errors';
import type { ExtensionManifest } from './types';

const MAX_EXTENSION_FILES = 500;
const MAX_EXTENSION_TOTAL_BYTES = 20 * 1024 * 1024;

const JUNK_BASENAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', 'ehthumbs.db']);
const JUNK_DIR_NAMES = new Set(['.git', '.hg', '.svn', '__macosx']);

/**
 * Loose path normalization used before rooting/strict validation: NFC per
 * segment, backslash -> '/', and `./` / `//` collapsed. `..` segments and
 * encoded sequences (e.g. `%2e`) are preserved verbatim for the strict
 * pass to judge.
 */
function looseNormalize(raw: string): string {
	return raw
		.replace(/\\/g, '/')
		.split('/')
		.map((segment) => segment.normalize('NFC'))
		.filter((segment) => segment !== '' && segment !== '.')
		.join('/');
}

function isJunkPath(segments: string[]): boolean {
	if (segments.length === 0) return true;
	const basename = segments[segments.length - 1].toLowerCase();
	if (JUNK_BASENAMES.has(basename)) return true;
	return segments.some((segment) => {
		const lower = segment.toLowerCase();
		return JUNK_DIR_NAMES.has(lower) || segment.startsWith('._');
	});
}

interface UnpackedCandidate {
	file: File;
	rawPath: string;
	loosePath: string;
	segments: string[];
}

function strictValidate(candidate: UnpackedCandidate): string {
	const { rawPath, loosePath, segments } = candidate;
	if (
		!rawPath ||
		rawPath.startsWith('/') ||
		rawPath.startsWith('\\') ||
		/^[a-zA-Z]:/.test(rawPath)
	) {
		throw new ExtensionError('invalid-manifest', `Invalid extension file path "${rawPath}".`);
	}
	for (const segment of segments) {
		if (segment === '..' || /^[a-zA-Z]:$/.test(segment) || segment.includes('\0')) {
			throw new ExtensionError('invalid-manifest', `Invalid extension file path "${rawPath}".`);
		}
	}
	return loosePath;
}

function isUnderRoot(segments: string[], rootSegments: string[]): boolean {
	if (rootSegments.length === 0) return true;
	if (segments.length < rootSegments.length) return false;
	return rootSegments.every(
		(segment, i) => segments[i].toLowerCase() === segment.toLowerCase()
	);
}

/**
 * Reads an unpacked extension (folder picker, files picker, or drag-drop)
 * into a path -> Blob map rooted at the folder containing `manifest.json`.
 *
 * Paths are normalized loosely first (NFC, backslash -> '/', `./`/`//`
 * collapsed) and junk (`__MACOSX`, `._*`, `.DS_Store`, VCS dirs, ...) is
 * ignored before strict validation and before the 500-file / 20 MiB caps.
 * The extension root is the directory of the shallowest `manifest.json`
 * (case-insensitive basename); files outside it are dropped, the root
 * prefix is stripped, and the manifest key is renamed to exactly
 * `manifest.json`. Kept files still reject absolute/drive/`..` paths.
 * Pass `{ source: 'folder' }` when the user picked a folder: if the
 * browser provided no relative paths at all, this throws `invalid-manifest`
 * instead of silently flattening nested files.
 */
export async function readUnpackedFiles(
	input: File[] | FileList,
	opts?: { source?: 'folder' | 'files'; maxFiles?: number; maxTotalBytes?: number }
): Promise<Map<string, Blob>> {
	const maxFiles = opts?.maxFiles ?? MAX_EXTENSION_FILES;
	const maxTotalBytes = opts?.maxTotalBytes ?? MAX_EXTENSION_TOTAL_BYTES;
	const fileArray = Array.from(input as ArrayLike<File>);
	if (opts?.source === 'folder' && fileArray.length > 0) {
		const everyPathEmpty = fileArray.every((file) => {
			const webkitRelativePath = (file as File & { webkitRelativePath?: string })
				?.webkitRelativePath;
			return !webkitRelativePath || String(webkitRelativePath).trim() === '';
		});
		if (everyPathEmpty) {
			throw new ExtensionError(
				'invalid-manifest',
				'Your browser did not provide folder paths; nested extensions cannot be loaded here. Use a desktop browser or drag the folder.'
			);
		}
	}

	const candidates: UnpackedCandidate[] = [];
	for (const file of fileArray) {
		const webkitRelativePath = (file as File & { webkitRelativePath?: string })
			?.webkitRelativePath;
		const rawPath = webkitRelativePath ? String(webkitRelativePath) : String(file?.name ?? '');
		const loosePath = looseNormalize(rawPath);
		if (!loosePath) continue;
		const segments = loosePath.split('/');
		if (isJunkPath(segments)) continue;
		candidates.push({ file, rawPath, loosePath, segments });
	}

	const manifestCandidates = candidates.filter(
		(candidate) =>
			candidate.segments[candidate.segments.length - 1].toLowerCase() === 'manifest.json'
	);
	if (manifestCandidates.length === 0) {
		throw new ExtensionError(
			'missing-manifest',
			'No manifest.json found at the root of the unpacked extension.'
		);
	}
	const minDepth = Math.min(
		...manifestCandidates.map((candidate) => candidate.segments.length - 1)
	);
	const rootDirs = new Set<string>();
	for (const candidate of manifestCandidates) {
		if (candidate.segments.length - 1 === minDepth) {
			rootDirs.add(candidate.segments.slice(0, -1).join('/'));
		}
	}
	if (rootDirs.size > 1) {
		throw new ExtensionError(
			'invalid-manifest',
			'Multiple manifest.json files were found at the same depth. Select a single extension folder, then load it again.'
		);
	}
	const root = [...rootDirs][0] ?? '';
	const rootSegments = root === '' ? [] : root.split('/');

	const kept = candidates.filter((candidate) => isUnderRoot(candidate.segments, rootSegments));
	for (const candidate of kept) {
		strictValidate(candidate);
	}

	const manifestKept = kept.filter(
		(candidate) =>
			candidate.segments.length === rootSegments.length + 1 &&
			candidate.segments[candidate.segments.length - 1].toLowerCase() === 'manifest.json'
	);
	for (const candidate of manifestKept) {
		if (candidate.file?.size === 0) {
			throw new ExtensionError('invalid-manifest', 'manifest.json is empty.');
		}
	}

	if (kept.length > maxFiles) {
		throw new ExtensionError(
			'invalid-manifest',
			`Extension has too many files (limit ${maxFiles}). Remove unused files, then load it again.`
		);
	}
	const totalBytes = kept.reduce(
		(sum, candidate) => sum + (Number(candidate.file?.size) || 0),
		0
	);
	if (totalBytes > maxTotalBytes) {
		throw new ExtensionError(
			'invalid-manifest',
			`Extension files are too large to load on this device (${maxTotalBytes / (1024 * 1024)} MB limit). Remove large or unused files, then load it again.`
		);
	}

	const files = new Map<string, Blob>();
	const seenLowercase = new Set<string>();
	for (const candidate of kept) {
		const relativeSegments = candidate.segments.slice(rootSegments.length);
		if (relativeSegments.length === 0) continue;
		const isManifest =
			relativeSegments.length === 1 &&
			relativeSegments[0].toLowerCase() === 'manifest.json';
		const key = isManifest ? 'manifest.json' : relativeSegments.join('/');
		const lower = key.toLowerCase();
		if (seenLowercase.has(lower)) {
			throw new ExtensionError(
				'invalid-manifest',
				`Duplicate extension file path "${key}" after normalization.`
			);
		}
		seenLowercase.add(lower);
		files.set(key, candidate.file);
	}

	if (!files.has('manifest.json')) {
		throw new ExtensionError(
			'missing-manifest',
			'No manifest.json found at the root of the unpacked extension.'
		);
	}

	return files;
}

function normalizeReference(raw: string): string {
	return raw
		.replace(/\\/g, '/')
		.split('/')
		.map((segment) => segment.normalize('NFC'))
		.filter((segment) => segment !== '' && segment !== '.')
		.join('/');
}

/**
 * Lists files referenced by a manifest that are absent from `files`.
 *
 * References are looked up after loose normalization (NFC, backslash ->
 * '/', `./`/`//` collapsed), including a unique case-insensitive match;
 * an ambiguous case-insensitive match counts as missing. Covers
 * `background.service_worker`, `background.scripts[]`, `background.page`,
 * `content_scripts[].js`/`css`, `action.default_popup`, `options_page`,
 * `options_ui.page`, `side_panel.default_path`, and `devtools_page`.
 * Icons and web-accessible resources are excluded (warnings only).
 */
export function findMissingExtensionFiles(
	files: Map<string, Blob>,
	manifest: ExtensionManifest
): Array<{ field: string; path: string }> {
	const missing: Array<{ field: string; path: string }> = [];
	if (!manifest || typeof manifest !== 'object') return missing;

	const normalizedKeys: string[] = [];
	if (files && typeof files.keys === 'function') {
		for (const key of files.keys()) {
			if (typeof key === 'string') normalizedKeys.push(normalizeReference(key));
		}
	}
	const exactKeys = new Set(normalizedKeys);
	const keysByLower = new Map<string, string[]>();
	for (const key of normalizedKeys) {
		const lower = key.toLowerCase();
		const bucket = keysByLower.get(lower);
		if (bucket) bucket.push(key);
		else keysByLower.set(lower, [key]);
	}
	const isPresent = (ref: string): boolean => {
		const normalized = normalizeReference(ref);
		if (exactKeys.has(normalized)) return true;
		const bucket = keysByLower.get(normalized.toLowerCase());
		return bucket !== undefined && new Set(bucket).size === 1;
	};
	const check = (field: string, ref: unknown): void => {
		if (typeof ref !== 'string' || ref.trim() === '') return;
		if (!isPresent(ref)) missing.push({ field, path: ref });
	};
	const checkArray = (field: string, refs: unknown): void => {
		if (!Array.isArray(refs)) return;
		refs.forEach((ref, i) => check(`${field}[${i}]`, ref));
	};

	const record = manifest as Record<string, unknown>;
	const background =
		record.background && typeof record.background === 'object' && !Array.isArray(record.background)
			? (record.background as Record<string, unknown>)
			: undefined;
	if (background) {
		check('background.service_worker', background.service_worker);
		checkArray('background.scripts', background.scripts);
		check('background.page', background.page);
	}
	if (Array.isArray(record.content_scripts)) {
		record.content_scripts.forEach((entry, i) => {
			if (!entry || typeof entry !== 'object') return;
			const spec = entry as Record<string, unknown>;
			checkArray(`content_scripts[${i}].js`, spec.js);
			checkArray(`content_scripts[${i}].css`, spec.css);
		});
	}
	const action =
		record.action && typeof record.action === 'object' && !Array.isArray(record.action)
			? (record.action as Record<string, unknown>)
			: undefined;
	if (action) check('action.default_popup', action.default_popup);
	check('options_page', record.options_page);
	const optionsUi =
		record.options_ui && typeof record.options_ui === 'object' && !Array.isArray(record.options_ui)
			? (record.options_ui as Record<string, unknown>)
			: undefined;
	if (optionsUi) check('options_ui.page', optionsUi.page);
	const sidePanel =
		record.side_panel && typeof record.side_panel === 'object' && !Array.isArray(record.side_panel)
			? (record.side_panel as Record<string, unknown>)
			: undefined;
	if (sidePanel) check('side_panel.default_path', sidePanel.default_path);
	check('devtools_page', record.devtools_page);

	return missing;
}

/**
 * Reads `manifest.json` from an unpacked-files map as text. Bytes are
 * decoded via `arrayBuffer()` with BOM sniffing (UTF-16LE/BE, UTF-8);
 * falls back to `text()` when `arrayBuffer()` is unavailable.
 */
export async function findManifestFile(files: Map<string, Blob>): Promise<string> {
	let manifest: Blob | undefined;
	if (files && typeof files.get === 'function') manifest = files.get('manifest.json');
	if (!manifest && files && typeof files.keys === 'function') {
		for (const key of files.keys()) {
			if (typeof key === 'string' && key.toLowerCase() === 'manifest.json') {
				manifest = files.get(key);
				break;
			}
		}
	}
	if (!manifest) {
		throw new ExtensionError(
			'missing-manifest',
			'No manifest.json found at the root of the unpacked extension.'
		);
	}
	if (typeof manifest.size === 'number' && manifest.size === 0) {
		throw new ExtensionError('invalid-manifest', 'manifest.json is empty.');
	}
	if (typeof manifest.arrayBuffer === 'function') {
		try {
			const buffer = await manifest.arrayBuffer();
			if (typeof buffer === 'string') return buffer;
			const bytes = new Uint8Array(buffer as ArrayBuffer);
			if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
				return new TextDecoder('utf-16le').decode(bytes);
			}
			if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
				return new TextDecoder('utf-16be').decode(bytes);
			}
			if (
				bytes.length >= 4 &&
				bytes[0] !== 0 &&
				bytes[1] === 0 &&
				bytes[2] !== 0 &&
				bytes[3] === 0
			) {
				return new TextDecoder('utf-16le').decode(bytes);
			}
			if (
				bytes.length >= 4 &&
				bytes[0] === 0 &&
				bytes[1] !== 0 &&
				bytes[2] === 0 &&
				bytes[3] !== 0
			) {
				return new TextDecoder('utf-16be').decode(bytes);
			}
			return new TextDecoder('utf-8').decode(bytes);
		} catch {
			// Fall through to text().
		}
	}
	if (typeof manifest.text === 'function') return manifest.text();
	return '';
}
