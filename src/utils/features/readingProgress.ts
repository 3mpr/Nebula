// Reading progress for Reader mode / the reading list (resume long articles),
// modelled on Safari/Chrome Reader progress bars. Pure and deterministic:
// every timestamp is injected (`now`), there is no DOM, storage, or clock
// access, and the primary store shape is a plain `ReadingProgress[]`.
//
// Decisions (all covered by readingProgress.test.mjs):
// - URLs: standalone check — absolute http/https only, no credentials
//   (username/password), non-empty host. Stored URLs are normalized via
//   `new URL(...).href` with the fragment stripped, so
//   `https://example.com/a#top` and `https://example.com/a` are one article.
// - Fitting content: when `0 < scrollHeight <= viewportHeight` everything is
//   already visible, so `progressFromScroll` returns 1 (and `recordProgress`
//   therefore marks it finished). Empty/invalid dimensions return 0.
// - `progress` is monotonic furthest-read within `recordProgress`/`upsert`:
//   scrolling back up lowers `scrollRatio` but never `progress`.
// - `finished` is derived, never trusted from storage: it is exactly
//   `progress >= FINISH_THRESHOLD` (0.95) on every sanitized/produced entry.
// - Store merge (`upsertProgress`, parse-time dedupe): the latest entry wins
//   for `updatedAt`/`scrollRatio`/`totalWords`, but `progress` is the max of
//   the two, so a stale write cannot rewind a reader. `upsertProgress` moves
//   the touched entry to the front; parsing preserves first-seen order.
// - `pruneFinished` only prunes finished entries older than the window;
//   unfinished entries are always kept (they are the resume candidates).

export const FINISH_THRESHOLD = 0.95;
export const DEFAULT_WPM = 200;
/** One week of minutes; caps every estimate/minutes-left result. */
export const MAX_READING_MINUTES = 10_080;

const MS_PER_DAY = 86_400_000;

export interface ReadingProgress {
	url: string;
	progress: number;
	scrollRatio?: number;
	updatedAt: number;
	finished: boolean;
	totalWords?: number;
}

export interface RecordReadingProgressInput {
	url: string;
	scrollTop: number;
	scrollHeight: number;
	viewportHeight: number;
	totalWords?: number;
}

export type RecordProgressInput = RecordReadingProgressInput;

export interface MinutesLeftInput {
	progress?: number;
	scrollRatio?: number;
	totalWords?: number;
	finished?: boolean;
}

// ---------------------------------------------------------------------------
// Small numeric helpers (runtime inputs may be bogus even when the TS types
// say otherwise, e.g. values coming back from storage).

function finiteNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function clamp01(value: number): number {
	return Math.min(1, Math.max(0, value));
}

function validWpm(wpm: number): number {
	const value = finiteNumber(wpm);
	return value !== null && value > 0 ? value : DEFAULT_WPM;
}

function validTotalWords(value: unknown): number | undefined {
	const words = finiteNumber(value);
	return words !== null && words > 0 ? Math.floor(words) : undefined;
}

function validWords(value: unknown): number {
	const words = finiteNumber(value);
	return words !== null && words > 0 ? Math.floor(words) : 0;
}

// ---------------------------------------------------------------------------
// URL check (standalone — no imports from the rest of the app).

/** Canonical http(s) URL for an article, or null when invalid/credentialed. */
export function normalizeReadingUrl(url: unknown): string | null {
	if (typeof url !== 'string') return null;
	const trimmed = url.trim();
	if (!trimmed) return null;
	try {
		const parsed = new URL(trimmed);
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
		if (parsed.username || parsed.password) return null;
		if (!parsed.hostname) return null;
		parsed.hash = '';
		return parsed.href;
	} catch {
		return null;
	}
}

export function isReadingUrl(url: unknown): boolean {
	return normalizeReadingUrl(url) !== null;
}

export const isValidReadingUrl = isReadingUrl;

// ---------------------------------------------------------------------------
// Scroll math.

/**
 * Fraction of the scrollable distance already scrolled, clamped to 0..1.
 * `scrollHeight <= viewportHeight` (with both positive) means all content is
 * visible, so this returns 1. NaN/negative/overscroll values are safe:
 * negative scroll clamps to 0, overscroll clamps to 1, a non-finite
 * scrollTop counts as 0, and non-finite/non-positive dimensions return 0.
 */
export function progressFromScroll(scrollTop: number, scrollHeight: number, viewportHeight: number): number {
	const height = finiteNumber(scrollHeight);
	const viewport = finiteNumber(viewportHeight);
	if (height === null || viewport === null || height <= 0 || viewport <= 0) return 0;
	if (height <= viewport) return 1;
	const distance = height - viewport;
	const top = finiteNumber(scrollTop);
	const clampedTop = top === null ? 0 : Math.min(distance, Math.max(0, top));
	return clamp01(clampedTop / distance);
}

// ---------------------------------------------------------------------------
// Reading-time estimates.

/** Count word tokens: letter/number runs joined by internal ' ’ or -. */
export function countWords(text: string): number {
	if (typeof text !== 'string' || !text.trim()) return 0;
	const tokens = text.match(/[\p{L}\p{N}]+(?:['’\-][\p{L}\p{N}]+)*/gu);
	return tokens ? tokens.length : 0;
}

/**
 * Estimated reading minutes at `wpm` (default 200): ceil(words / wpm),
 * minimum 0, capped at MAX_READING_MINUTES. Accepts raw text (word tokens
 * are counted) or a word count.
 */
export function estimateReadingMinutes(textOrWords: string | number, wpm: number = DEFAULT_WPM): number {
	const words = typeof textOrWords === 'string' ? countWords(textOrWords) : validWords(textOrWords);
	if (words <= 0) return 0;
	return Math.min(MAX_READING_MINUTES, Math.ceil(words / validWpm(wpm)));
}

/**
 * Ceiled minutes remaining for an entry (or any `{progress, totalWords}`
 * shape): ceil(totalWords * (1 - progress) / wpm), capped. Finished entries
 * (stored flag or progress >= FINISH_THRESHOLD) and entries without a usable
 * totalWords return 0.
 */
export function minutesLeft(
	entry: MinutesLeftInput | ReadingProgress | null | undefined,
	wpm: number = DEFAULT_WPM,
): number {
	if (!entry || typeof entry !== 'object') return 0;
	const totalWords = validTotalWords(entry.totalWords);
	if (totalWords === undefined) return 0;
	const progressRaw = finiteNumber(entry.progress) ?? finiteNumber(entry.scrollRatio) ?? 0;
	const progress = clamp01(progressRaw);
	if (entry.finished === true || progress >= FINISH_THRESHOLD) return 0;
	const remaining = Math.ceil((totalWords * (1 - progress)) / validWpm(wpm));
	return Math.min(MAX_READING_MINUTES, remaining);
}

// ---------------------------------------------------------------------------
// Recording + sanitizing single entries.

/**
 * Build the progress entry for a scroll snapshot at injected `now`.
 * `previous` (same URL only) supplies the monotonic progress floor and a
 * fallback totalWords. The fresh scroll position is kept in `scrollRatio`;
 * `progress` is max(previous progress, fresh ratio) and `finished` follows
 * the 0.95 threshold. Throws TypeError for a non-http(s)/credentialed URL.
 * A non-finite `now` falls back to the previous entry's timestamp (or 0).
 */
export function recordProgress(
	previous: ReadingProgress | null | undefined,
	input: RecordReadingProgressInput,
	now: number,
): ReadingProgress {
	if (!input || typeof input !== 'object') {
		throw new TypeError('recordProgress requires a scroll snapshot with an http(s) url.');
	}
	const url = normalizeReadingUrl(input.url);
	if (!url) {
		throw new TypeError('recordProgress requires an absolute http(s) url without credentials.');
	}
	const scrollRatio = progressFromScroll(input.scrollTop, input.scrollHeight, input.viewportHeight);
	const previousEntry = previous ? sanitizeReadingProgress(previous) : null;
	const sameArticle = previousEntry && previousEntry.url === url ? previousEntry : null;
	const progress = sameArticle ? Math.max(sameArticle.progress, scrollRatio) : scrollRatio;
	const totalWords = validTotalWords(input.totalWords) ?? sameArticle?.totalWords;
	const nowValue = finiteNumber(now);
	const updatedAt = nowValue === null ? (sameArticle?.updatedAt ?? 0) : Math.max(0, Math.trunc(nowValue));
	return {
		url,
		progress,
		scrollRatio,
		updatedAt,
		finished: progress >= FINISH_THRESHOLD,
		...(totalWords !== undefined ? { totalWords } : {}),
	};
}

/**
 * Coerce unknown stored data into a valid entry, or null to drop it.
 * Drops entries without a valid http(s) URL or a usable progress (falling
 * back to scrollRatio). Clamps progress/scrollRatio to 0..1, defaults a
 * missing/invalid updatedAt to 0, drops unusable totalWords, and recomputes
 * `finished` from the threshold.
 */
export function sanitizeReadingProgress(raw: unknown): ReadingProgress | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const record = raw as Record<string, unknown>;
	const url = normalizeReadingUrl(record.url);
	if (!url) return null;
	const progressRaw = finiteNumber(record.progress) ?? finiteNumber(record.scrollRatio);
	if (progressRaw === null) return null;
	const progress = clamp01(progressRaw);
	const scrollRatioRaw = record.scrollRatio === undefined ? null : finiteNumber(record.scrollRatio);
	const updatedAtRaw = finiteNumber(record.updatedAt);
	const totalWords = validTotalWords(record.totalWords);
	return {
		url,
		progress,
		...(scrollRatioRaw !== null ? { scrollRatio: clamp01(scrollRatioRaw) } : {}),
		updatedAt: updatedAtRaw === null ? 0 : Math.max(0, Math.trunc(updatedAtRaw)),
		finished: progress >= FINISH_THRESHOLD,
		...(totalWords !== undefined ? { totalWords } : {}),
	};
}

// ---------------------------------------------------------------------------
// List store: parse/serialize, upsert, remove, prune, resume.

function mergeEntries(existing: ReadingProgress, incoming: ReadingProgress): ReadingProgress {
	const latest = incoming.updatedAt >= existing.updatedAt ? incoming : existing;
	const other = latest === incoming ? existing : incoming;
	const progress = Math.max(existing.progress, incoming.progress);
	const totalWords = latest.totalWords ?? other.totalWords;
	const scrollRatio = latest.scrollRatio ?? other.scrollRatio;
	return {
		url: existing.url,
		progress,
		...(scrollRatio !== undefined ? { scrollRatio } : {}),
		updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
		finished: progress >= FINISH_THRESHOLD,
		...(totalWords !== undefined ? { totalWords } : {}),
	};
}

function sanitizeList(values: readonly unknown[]): ReadingProgress[] {
	const result: ReadingProgress[] = [];
	const indexByUrl = new Map<string, number>();
	for (const value of values) {
		const entry = sanitizeReadingProgress(value);
		if (!entry) continue;
		const index = indexByUrl.get(entry.url);
		if (index === undefined) {
			indexByUrl.set(entry.url, result.length);
			result.push(entry);
		} else {
			const existing = result[index];
			if (existing) result[index] = mergeEntries(existing, entry);
		}
	}
	return result;
}

function withKeyUrl(key: string, value: unknown): unknown {
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		const record = value as Record<string, unknown>;
		if (record.url === undefined) return { ...record, url: key };
	}
	return value;
}

/**
 * Parse stored data (JSON string, array, Map, or url-keyed Record; a single
 * entry object is also accepted) into a sanitized, de-duplicated list in
 * first-seen order. Anything unusable becomes [].
 */
export function parseReadingProgressList(raw: unknown): ReadingProgress[] {
	if (raw === null || raw === undefined) return [];
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed) return [];
		try {
			return parseReadingProgressList(JSON.parse(trimmed) as unknown);
		} catch {
			return [];
		}
	}
	if (Array.isArray(raw)) return sanitizeList(raw);
	if (raw instanceof Map) {
		return sanitizeList([...raw.entries()].map(([key, value]) => withKeyUrl(String(key), value)));
	}
	if (typeof raw === 'object') {
		const record = raw as Record<string, unknown>;
		if ('url' in record || 'progress' in record || 'scrollRatio' in record) {
			return sanitizeList([raw]);
		}
		return sanitizeList(Object.entries(record).map(([key, value]) => withKeyUrl(key, value)));
	}
	return [];
}

/** Convenience alias for parseReadingProgressList. */
export const parseReadingProgress = parseReadingProgressList;

/** Parse stored data into a url-keyed Map store. */
export function parseReadingProgressMap(raw: unknown): Map<string, ReadingProgress> {
	return new Map(parseReadingProgressList(raw).map((entry) => [entry.url, entry]));
}

export function toReadingProgressMap(list: readonly ReadingProgress[]): Map<string, ReadingProgress> {
	return parseReadingProgressMap(list);
}

/** Serialize a list to a JSON string (sanitized/de-duplicated first). */
export function serializeReadingProgress(list: readonly ReadingProgress[]): string {
	return JSON.stringify(parseReadingProgressList(list));
}

/** Serialize a list (or Map) as a JSON url-keyed Record. */
export function serializeReadingProgressMap(
	listOrMap: readonly ReadingProgress[] | Map<string, ReadingProgress>,
): string {
	const record: Record<string, ReadingProgress> = {};
	for (const entry of parseReadingProgressList(listOrMap)) {
		record[entry.url] = entry;
	}
	return JSON.stringify(record);
}

/**
 * Insert or update an entry by normalized URL, returning a new list with the
 * touched entry first. Merge rule: latest updatedAt wins for fields, but
 * progress is preserved at the max (see header). Invalid entries leave the
 * (sanitized) list unchanged. Inputs are never mutated.
 */
export function upsertProgress(
	list: readonly ReadingProgress[],
	entry: ReadingProgress,
): ReadingProgress[] {
	const sanitized = parseReadingProgressList(list);
	const clean = sanitizeReadingProgress(entry);
	if (!clean) return sanitized;
	const existingIndex = sanitized.findIndex((item) => item.url === clean.url);
	if (existingIndex === -1) return [clean, ...sanitized];
	const existing = sanitized[existingIndex];
	const merged = existing ? mergeEntries(existing, clean) : clean;
	return [merged, ...sanitized.filter((_, index) => index !== existingIndex)];
}

/** Return a new list without the (normalized) URL, if present. */
export function removeProgress(list: readonly ReadingProgress[], url: string): ReadingProgress[] {
	const sanitized = parseReadingProgressList(list);
	const normalized = normalizeReadingUrl(url);
	if (!normalized) return sanitized;
	return sanitized.filter((entry) => entry.url !== normalized);
}

/**
 * Drop finished entries whose updatedAt is older than `keepDays` before the
 * injected `now` (an entry exactly at the cutoff is kept). Unfinished
 * entries are always kept. A non-finite `now` prunes nothing.
 */
export function pruneFinished(
	list: readonly ReadingProgress[],
	keepDays: number,
	now: number,
): ReadingProgress[] {
	const sanitized = parseReadingProgressList(list);
	const nowValue = finiteNumber(now);
	if (nowValue === null) return sanitized;
	const days = finiteNumber(keepDays);
	const windowMs = (days !== null && days > 0 ? days : 0) * MS_PER_DAY;
	const cutoff = nowValue - windowMs;
	return sanitized.filter((entry) => !entry.finished || entry.updatedAt >= cutoff);
}

/**
 * The resumable entry for a URL: a matching, unfinished entry (latest
 * updatedAt wins; ties break on higher progress), or null when there is
 * nothing to resume / the URL is invalid.
 */
export function resumeEntryFor(url: string, list: readonly ReadingProgress[]): ReadingProgress | null {
	const normalized = normalizeReadingUrl(url);
	if (!normalized) return null;
	let best: ReadingProgress | null = null;
	for (const entry of parseReadingProgressList(list)) {
		if (entry.url !== normalized || entry.finished) continue;
		if (
			!best ||
			entry.updatedAt > best.updatedAt ||
			(entry.updatedAt === best.updatedAt && entry.progress > best.progress)
		) {
			best = entry;
		}
	}
	return best ? { ...best } : null;
}
