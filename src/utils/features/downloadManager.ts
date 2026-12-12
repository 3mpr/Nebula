/**
 * Pure download-list model inspired by the Chrome Downloads page.
 *
 * No DOM, network, or framework dependencies. Time and ids are injected
 * by callers (`now` / `id`) so behaviour is deterministic in tests;
 * defaults are only used when the caller does not supply them.
 */

export type DownloadState =
	| "queued"
	| "active"
	| "paused"
	| "complete"
	| "cancelled"
	| "failed";

export type DownloadEvent =
	| "start"
	| "pause"
	| "resume"
	| "complete"
	| "cancel"
	| "fail";

export interface DownloadItem {
	id: string;
	filename: string;
	url: string;
	totalBytes: number | null;
	receivedBytes: number;
	state: DownloadState;
	startedAt: number;
	endedAt: number | null;
	dangerous: boolean;
}

export interface CreateDownloadInput {
	filename?: string;
	url: string;
	totalBytes?: number | null;
	receivedBytes?: number;
	dangerous?: boolean;
}

export const MAX_FILENAME_LENGTH = 180;
export const MAX_PARSED_DOWNLOADS = 200;
export const FALLBACK_FILENAME = "download";

export const DANGEROUS_EXTENSIONS: readonly string[] = [
	".exe",
	".msi",
	".msp",
	".dmg",
	".pkg",
	".deb",
	".rpm",
	".apk",
	".ipa",
	".sh",
	".bash",
	".zsh",
	".bat",
	".cmd",
	".ps1",
	".scr",
	".pif",
	".com",
	".dll",
	".jar",
	".war",
	".ear",
	".vbs",
	".vbe",
	".js",
	".jse",
	".wsf",
	".wsh",
	".hta",
	".application",
	".gadget",
	".bin",
	".run",
];

export const TERMINAL_STATES: readonly DownloadState[] = [
	"complete",
	"cancelled",
	"failed",
];

const DANGEROUS_EXTENSION_SET = new Set<string>(DANGEROUS_EXTENSIONS);
const DOWNLOAD_STATES = new Set<string>([
	"queued",
	"active",
	"paused",
	"complete",
	"cancelled",
	"failed",
]);

let defaultIdCounter = 0;

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function normalizeNow(now: unknown): number {
	return isFiniteNumber(now) ? Math.floor(now) : Math.floor(Date.now());
}

function normalizeTotalBytes(value: unknown): number | null {
	if (!isFiniteNumber(value) || value < 0) return null;
	return Math.floor(value);
}

function clampReceived(
	receivedBytes: unknown,
	current: number,
	totalBytes: number | null,
): number {
	if (!isFiniteNumber(receivedBytes)) return current;
	let value = Math.floor(receivedBytes);
	if (value < current) value = current;
	if (value < 0) value = 0;
	if (totalBytes !== null && value > totalBytes) value = totalBytes;
	return value;
}

function extensionOf(
	filename: string,
): { base: string; ext: string } {
	const dot = filename.lastIndexOf(".");
	// A dot at index 0 is a leading dot, not an extension separator
	// (sanitized names should not have one, but stay safe anyway).
	if (dot <= 0) return { base: filename, ext: "" };
	return { base: filename.slice(0, dot), ext: filename.slice(dot) };
}

export function isTerminalState(
	state: unknown,
): state is "complete" | "cancelled" | "failed" {
	return state === "complete" || state === "cancelled" || state === "failed";
}

/**
 * Standalone download-URL check: only http/https, a host is required,
 * and embedded credentials (`user:pass@host`) are rejected.
 */
export function isValidDownloadUrl(url: unknown): boolean {
	if (typeof url !== "string") return false;
	const trimmed = url.trim();
	if (!trimmed) return false;
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return false;
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return false;
	}
	if (!parsed.hostname) return false;
	if (parsed.username || parsed.password) return false;
	return true;
}

/** Alias for {@link isValidDownloadUrl}. */
export const isDownloadUrl = isValidDownloadUrl;

export function isDangerousFilename(filename: unknown): boolean {
	if (typeof filename !== "string") return false;
	const { ext } = extensionOf(filename.trim().toLowerCase());
	return ext !== "" && DANGEROUS_EXTENSION_SET.has(ext);
}

/**
 * Strip path separators / traversal, control characters, Windows-illegal
 * characters (`<>:"|?*` are replaced with `_`), and leading dots.
 * Caps the result at {@link MAX_FILENAME_LENGTH} chars preserving the
 * extension (split on the last dot). Empty results become `"download"`.
 */
export function sanitizeFilename(name: string): string {
	if (typeof name !== "string") return FALLBACK_FILENAME;

	// Basename: keep the last non-empty segment across `/` and `\`.
	const segments = name.replace(/\\/g, "/").split("/");
	let base = "";
	for (let i = segments.length - 1; i >= 0; i--) {
		const segment = segments[i] ?? "";
		if (segment.trim() !== "") {
			base = segment;
			break;
		}
	}
	if (!base) return FALLBACK_FILENAME;

	// Control chars removed; Windows-illegal chars replaced with `_`.
	base = base
		.replace(/[\u0000-\u001F\u007F]/g, "")
		.replace(/[<>:"|?*]/g, "_");

	// Leading dots/spaces (hidden files, "." / ".." traversal remnants)
	// and trailing dots/spaces (Windows strips them anyway).
	base = base.replace(/^[.\s]+/, "").replace(/[\s.]+$/, "");
	if (!base) return FALLBACK_FILENAME;

	if (base.length > MAX_FILENAME_LENGTH) {
		const { base: stem, ext } = extensionOf(base);
		if (ext && ext.length < MAX_FILENAME_LENGTH && stem) {
			const trimmedStem = stem
				.slice(0, MAX_FILENAME_LENGTH - ext.length)
				.replace(/[\s.]+$/, "");
			base = (trimmedStem || FALLBACK_FILENAME) + ext;
		} else {
			base = base
				.slice(0, MAX_FILENAME_LENGTH)
				.replace(/[\s.]+$/, "");
			if (!base) base = FALLBACK_FILENAME;
		}
	}
	return base;
}

function filenameFromUrl(url: string): string {
	try {
		const parsed = new URL(url.trim());
		const segments = parsed.pathname.split("/").filter(Boolean);
		const last = segments[segments.length - 1] ?? "";
		if (!last) return FALLBACK_FILENAME;
		try {
			return decodeURIComponent(last);
		} catch {
			return last;
		}
	} catch {
		return FALLBACK_FILENAME;
	}
}

/**
 * Return `name` if unused, otherwise `name (1).ext`, `name (2).ext`, ...
 * Split is on the last dot only: `archive.tar.gz` -> `archive.tar (1).gz`.
 * Comparison against `taken` is exact (case-sensitive).
 */
export function uniqueFilename(
	name: string,
	taken: Set<string> | string[],
): string {
	const sanitized = sanitizeFilename(name);
	const takenSet =
		taken instanceof Set ? taken : new Set<string>(taken ?? []);
	if (!takenSet.has(sanitized)) return sanitized;

	const { base, ext } = extensionOf(sanitized);
	for (let n = 1; ; n++) {
		const suffix = ` (${n})`;
		let candidateBase = base;
		const maxBase = MAX_FILENAME_LENGTH - ext.length - suffix.length;
		if (candidateBase.length > maxBase) {
			candidateBase = candidateBase
				.slice(0, Math.max(0, maxBase))
				.replace(/[\s.]+$/, "");
			if (!candidateBase) candidateBase = FALLBACK_FILENAME;
		}
		const candidate = `${candidateBase}${suffix}${ext}`;
		if (!takenSet.has(candidate)) return candidate;
	}
}

export function createDownload(
	input: CreateDownloadInput,
	now?: number,
	id?: string,
): DownloadItem {
	if (!input || typeof input !== "object") {
		throw new TypeError("createDownload: input must be an object");
	}
	if (!isValidDownloadUrl(input.url)) {
		throw new TypeError(
			"createDownload: url must be http/https without credentials",
		);
	}
	const url = input.url.trim();
	const startedAt = normalizeNow(now);
	const totalBytes = normalizeTotalBytes(input.totalBytes);
	const filename = sanitizeFilename(
		typeof input.filename === "string" && input.filename.trim() !== ""
			? input.filename
			: filenameFromUrl(url),
	);
	const receivedBytes = clampReceived(input.receivedBytes ?? 0, 0, totalBytes);
	const dangerous =
		typeof input.dangerous === "boolean"
			? input.dangerous
			: isDangerousFilename(filename);

	let resolvedId: string;
	if (typeof id === "string" && id.trim() !== "") {
		resolvedId = id;
	} else {
		defaultIdCounter += 1;
		resolvedId = `download-${startedAt}-${defaultIdCounter}`;
	}

	return {
		id: resolvedId,
		filename,
		url,
		totalBytes,
		receivedBytes,
		state: "queued",
		startedAt,
		endedAt: null,
		dangerous,
	};
}

const LEGAL_TRANSITIONS: Record<DownloadEvent, Partial<Record<DownloadState, DownloadState>>> = {
	start: { queued: "active" },
	pause: { active: "paused" },
	resume: { paused: "active" },
	complete: { queued: "complete", active: "complete", paused: "complete" },
	cancel: { queued: "cancelled", active: "cancelled", paused: "cancelled" },
	fail: { queued: "failed", active: "failed", paused: "failed" },
};

/**
 * Apply a lifecycle event. Returns a new item, or `null` for any illegal
 * transition (including anything from a terminal state and unknown
 * events/items). Terminal transitions stamp `endedAt` with `now`;
 * non-terminal transitions leave `endedAt` as `null`. `receivedBytes`
 * is preserved as-is (use {@link recordProgress} to change it).
 */
export function transitionDownload(
	item: DownloadItem,
	event: DownloadEvent,
	now?: number,
): DownloadItem | null {
	if (!item || typeof item !== "object") return null;
	if (typeof item.state !== "string" || !DOWNLOAD_STATES.has(item.state)) {
		return null;
	}
	if (isTerminalState(item.state)) return null;
	const table = LEGAL_TRANSITIONS[event];
	if (!table) return null;
	const nextState = table[item.state];
	if (!nextState) return null;

	const endedAt = isTerminalState(nextState) ? normalizeNow(now) : null;
	return { ...item, state: nextState, endedAt };
}

/**
 * Record progress without mutating `item`. The new value is floored and
 * clamped to `[current, totalBytes]` (upper bound only when known), so
 * progress never decreases. Terminal items are returned unchanged (as a
 * copy). Non-finite input leaves progress unchanged.
 */
export function recordProgress(
	item: DownloadItem,
	receivedBytes: number,
): DownloadItem {
	if (!item || typeof item !== "object") {
		throw new TypeError("recordProgress: item must be an object");
	}
	if (isTerminalState(item.state)) return { ...item };
	const current = isFiniteNumber(item.receivedBytes)
		? Math.max(0, Math.floor(item.receivedBytes))
		: 0;
	const totalBytes = normalizeTotalBytes(item.totalBytes);
	return {
		...item,
		receivedBytes: clampReceived(receivedBytes, current, totalBytes),
	};
}

/** Percent received (0-100, unrounded), or `null` when total is unknown/0. */
export function progressPercent(item: DownloadItem): number | null {
	if (!item || typeof item !== "object") return null;
	const total = normalizeTotalBytes(item.totalBytes);
	if (total === null || total === 0) return null;
	const received = isFiniteNumber(item.receivedBytes)
		? Math.min(Math.max(0, item.receivedBytes), total)
		: 0;
	return (received / total) * 100;
}

function sanitizeDownloadEntry(
	entry: Record<string, unknown>,
	seenIds: Set<string>,
): DownloadItem | null {
	const id = typeof entry.id === "string" ? entry.id.trim() : "";
	if (!id || seenIds.has(id)) return null;
	if (!isValidDownloadUrl(entry.url)) return null;
	const url = (entry.url as string).trim();

	const state: DownloadState =
		typeof entry.state === "string" && DOWNLOAD_STATES.has(entry.state)
			? (entry.state as DownloadState)
			: "queued";

	const totalBytes = normalizeTotalBytes(entry.totalBytes);
	const current =
		isFiniteNumber(entry.receivedBytes) && entry.receivedBytes > 0
			? Math.floor(entry.receivedBytes)
			: 0;
	const receivedBytes =
		totalBytes !== null ? Math.min(current, totalBytes) : current;

	const filename = sanitizeFilename(
		typeof entry.filename === "string" && entry.filename.trim() !== ""
			? entry.filename
			: filenameFromUrl(url),
	);

	const startedAt =
		isFiniteNumber(entry.startedAt) && entry.startedAt >= 0
			? Math.floor(entry.startedAt)
			: 0;

	let endedAt: number | null = null;
	if (
		isTerminalState(state) &&
		isFiniteNumber(entry.endedAt) &&
		entry.endedAt >= 0
	) {
		endedAt = Math.floor(entry.endedAt);
	}

	const dangerous =
		typeof entry.dangerous === "boolean"
			? entry.dangerous
			: isDangerousFilename(filename);

	seenIds.add(id);
	return {
		id,
		filename,
		url,
		totalBytes,
		receivedBytes,
		state,
		startedAt,
		endedAt,
		dangerous,
	};
}

/**
 * Sanitize untrusted data into downloads: non-arrays become `[]`, entries
 * without a usable id/url are dropped, ids are deduped (first wins),
 * unknown states fall back to `"queued"`, byte/time fields are clamped,
 * non-terminal items get `endedAt: null`, and at most
 * {@link MAX_PARSED_DOWNLOADS} items are returned in input order.
 */
export function parseDownloads(raw: unknown): DownloadItem[] {
	if (!Array.isArray(raw)) return [];
	const seenIds = new Set<string>();
	const result: DownloadItem[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			continue;
		}
		const item = sanitizeDownloadEntry(
			entry as Record<string, unknown>,
			seenIds,
		);
		if (item) result.push(item);
		if (result.length >= MAX_PARSED_DOWNLOADS) break;
	}
	return result;
}

/**
 * Format a byte count as B/KB/MB/GB (1024-based, 1 decimal place with a
 * trailing `.0` trimmed). Negative / non-finite input becomes `"0 B"`.
 * Values beyond GB stay in GB.
 */
export function formatBytes(n: number): string {
	if (!isFiniteNumber(n) || n <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB"] as const;
	let value = n;
	let unitIndex = 0;
	while (value >= 1024 && unitIndex < units.length - 1) {
		value /= 1024;
		unitIndex++;
	}
	const unit = units[unitIndex] ?? "B";
	if (unitIndex === 0) return `${Math.floor(value)} B`;
	// Promote a value that rounds up to 1024 in this unit.
	if (unitIndex < units.length - 1 && Number(value.toFixed(1)) >= 1024) {
		value /= 1024;
		unitIndex++;
	}
	const promotedUnit = units[unitIndex] ?? unit;
	const text = value.toFixed(1).replace(/\.0$/, "");
	return `${text} ${promotedUnit}`;
}
