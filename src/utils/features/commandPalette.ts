// Command palette primitives (Vivaldi command menu / Arc command bar style).
// Pure and framework-free: no DOM, no Astro imports, no persisted state.
// `sanitizePaletteItems` is the bounded parser for untrusted input;
// ranking/selection helpers are stateless, so no serialize pair is needed.

export type PaletteKind = "command" | "tab" | "bookmark" | "history" | "page";

export interface PaletteItem {
    id: string;
    kind: PaletteKind;
    title: string;
    subtitle?: string;
    hint?: string;
    keywords?: string[];
}

// `rankPaletteItems` returns these wrappers instead of mutating items:
// new wrapper objects, with `item` references shared with the input.
export interface RankedPaletteItem {
    item: PaletteItem;
    score: number;
}

export const MAX_PALETTE_ITEMS = 500;
export const MAX_PALETTE_ID_LENGTH = 200;
export const MAX_PALETTE_TITLE_LENGTH = 200;
export const MAX_PALETTE_SUBTITLE_LENGTH = 200;
export const MAX_PALETTE_HINT_LENGTH = 200;
export const MAX_PALETTE_KEYWORDS = 16;
export const MAX_PALETTE_KEYWORD_LENGTH = 64;
export const DEFAULT_PALETTE_LIMIT = 20;

// Field weights for `scorePaletteItem`: a title match outranks an equally
// good subtitle match, which outranks a keyword match. `hint` is display
// text (e.g. a shortcut) and is intentionally not scored.
const TITLE_WEIGHT = 3;
const SUBTITLE_WEIGHT = 2;
const KEYWORD_WEIGHT = 1;

const MATCH_BASE_SCORE = 10;
const PREFIX_BONUS = 50;
const WORD_BOUNDARY_BONUS = 30;
const CAMEL_BOUNDARY_BONUS = 25;
const CONSECUTIVE_BONUS = 20;
const EXACT_CASE_BONUS = 1;

const PALETTE_KINDS: ReadonlySet<string> = new Set(["command", "tab", "bookmark", "history", "page"]);

function isPaletteKind(value: unknown): value is PaletteKind {
    return typeof value === "string" && PALETTE_KINDS.has(value);
}

// Mirrors `sanitizeBookmarkFolder` in browserData.ts: strip control
// characters, collapse whitespace, trim, then cap and re-trim the tail.
function cleanText(value: unknown, maxLength: number): string {
    if (typeof value !== "string") return "";
    return value
        .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, maxLength)
        .trimEnd();
}

function normalizeLimit(limit: number | undefined, fallback: number, maximum: number): number {
    if (limit === undefined) return fallback;
    if (limit === Number.POSITIVE_INFINITY) return maximum;
    if (!Number.isFinite(limit)) return fallback;
    return Math.max(0, Math.min(maximum, Math.floor(limit)));
}

function isWordCharacter(ch: string): boolean {
    return /[\p{L}\p{N}]/u.test(ch);
}

function isCamelBoundary(previous: string, current: string): boolean {
    return /[a-z0-9]/.test(previous) && /[A-Z]/.test(current);
}

// Case-insensitive subsequence match. The best alignment of query
// characters against candidate characters is scored (dynamic programming,
// O(query * candidate)); each matched character earns a base score plus
// bonuses for a prefix match, a word-boundary match, a camelCase-boundary
// match, an exact-case match, and a consecutive run, minus a small penalty
// per skipped candidate character. Returns null when the query is not a
// subsequence of the candidate; an empty (or whitespace-only) query scores 0.
export function fuzzyScore(query: string, candidate: string): number | null {
    if (typeof query !== "string" || typeof candidate !== "string") return null;
    const queryChars = [...query.trim()];
    if (queryChars.length === 0) return 0;
    const candidateChars = [...candidate];
    if (queryChars.length > candidateChars.length) return null;
    const queryLower = queryChars.map((ch) => ch.toLowerCase());
    const candidateLower = candidateChars.map((ch) => ch.toLowerCase());

    let previous: number[] = new Array(candidateChars.length).fill(Number.NEGATIVE_INFINITY);
    for (let qi = 0; qi < queryChars.length; qi++) {
        const current: number[] = new Array(candidateChars.length).fill(Number.NEGATIVE_INFINITY);
        // Max of previous[p] + p over p <= ci - 2, maintained incrementally:
        // a gap transition from p scores previous[p] - (ci - p - 1).
        let bestGapPrefix = Number.NEGATIVE_INFINITY;
        for (let ci = 0; ci < candidateChars.length; ci++) {
            if (qi > 0 && ci >= 2 && Number.isFinite(previous[ci - 2])) {
                bestGapPrefix = Math.max(bestGapPrefix, previous[ci - 2] + (ci - 2));
            }
            if (queryLower[qi] !== candidateLower[ci]) continue;
            let charScore = MATCH_BASE_SCORE;
            if (queryChars[qi] === candidateChars[ci]) charScore += EXACT_CASE_BONUS;
            if (ci === 0) {
                if (qi === 0) charScore += PREFIX_BONUS;
            } else if (!isWordCharacter(candidateChars[ci - 1])) {
                charScore += WORD_BOUNDARY_BONUS;
            } else if (isCamelBoundary(candidateChars[ci - 1], candidateChars[ci])) {
                charScore += CAMEL_BOUNDARY_BONUS;
            }
            let transition: number;
            if (qi === 0) {
                transition = -ci;
            } else {
                const gapTransition = Number.isFinite(bestGapPrefix)
                    ? bestGapPrefix - ci + 1
                    : Number.NEGATIVE_INFINITY;
                const consecutiveTransition = ci > 0 && Number.isFinite(previous[ci - 1])
                    ? previous[ci - 1] + CONSECUTIVE_BONUS
                    : Number.NEGATIVE_INFINITY;
                transition = Math.max(gapTransition, consecutiveTransition);
            }
            if (Number.isFinite(transition)) current[ci] = charScore + transition;
        }
        previous = current;
    }
    let best = Number.NEGATIVE_INFINITY;
    for (const value of previous) best = Math.max(best, value);
    return Number.isFinite(best) ? best : null;
}

// Weighted best-field score: max(title * 3, subtitle * 2, keyword * 1),
// where each keyword is scored individually and the best one counts.
// Returns null when no scored field matches; empty query scores 0.
export function scorePaletteItem(query: string, item: PaletteItem): number | null {
    if (typeof query !== "string" || !item || typeof item !== "object") return null;
    if (query.trim().length === 0) return 0;
    const weighted: number[] = [];
    const titleScore = typeof item.title === "string" ? fuzzyScore(query, item.title) : null;
    if (titleScore !== null) weighted.push(titleScore * TITLE_WEIGHT);
    const subtitleScore = typeof item.subtitle === "string" ? fuzzyScore(query, item.subtitle) : null;
    if (subtitleScore !== null) weighted.push(subtitleScore * SUBTITLE_WEIGHT);
    if (Array.isArray(item.keywords)) {
        let bestKeyword: number | null = null;
        for (const keyword of item.keywords) {
            if (typeof keyword !== "string") continue;
            const keywordScore = fuzzyScore(query, keyword);
            if (keywordScore !== null && (bestKeyword === null || keywordScore > bestKeyword)) {
                bestKeyword = keywordScore;
            }
        }
        if (bestKeyword !== null) weighted.push(bestKeyword * KEYWORD_WEIGHT);
    }
    return weighted.length > 0 ? Math.max(...weighted) : null;
}

// Ranks items for a query, highest score first, ties broken by input order
// (stable). Returns new { item, score } wrappers and never mutates the
// input items. An empty query returns the items in input order, scored 0.
export function rankPaletteItems(
    query: string,
    items: readonly PaletteItem[],
    limit: number = DEFAULT_PALETTE_LIMIT,
): RankedPaletteItem[] {
    if (!Array.isArray(items)) return [];
    const cap = normalizeLimit(limit, DEFAULT_PALETTE_LIMIT, Number.MAX_SAFE_INTEGER);
    if (cap === 0) return [];
    if (typeof query !== "string" || query.trim().length === 0) {
        return items.slice(0, cap).map((item) => ({ item, score: 0 }));
    }
    const scored: Array<RankedPaletteItem & { index: number }> = [];
    for (let index = 0; index < items.length; index++) {
        const score = scorePaletteItem(query, items[index]);
        if (score !== null) scored.push({ item: items[index], score, index });
    }
    scored.sort((a, b) => (b.score - a.score) || (a.index - b.index));
    return scored.slice(0, cap).map(({ item, score }) => ({ item, score }));
}

// Moves a palette selection by `delta` with wraparound. `current` of -1
// (or any negative) means "no selection": a positive delta selects from
// the top (delta 1 -> index 0), a negative delta from the bottom
// (delta -1 -> last index), and delta 0 keeps no selection. An empty
// list always yields -1.
export function movePaletteSelection(current: number, delta: number, length: number): number {
    if (!Number.isFinite(length)) return -1;
    const len = Math.floor(length);
    if (len <= 0) return -1;
    const step = Number.isFinite(delta) ? Math.floor(delta) : 0;
    const index = Number.isFinite(current) ? Math.floor(current) : -1;
    if (step === 0) {
        return index >= 0 ? ((index % len) + len) % len : -1;
    }
    if (index < 0) {
        return step > 0 ? (step - 1) % len : ((step % len) + len) % len;
    }
    const base = ((index % len) + len) % len;
    return (((base + step) % len) + len) % len;
}

function cleanKeywords(value: unknown): string[] {
    let raw: string[];
    if (Array.isArray(value)) {
        raw = value.filter((entry): entry is string => typeof entry === "string");
    } else if (typeof value === "string") {
        raw = value.split(/[\s,;]+/);
    } else {
        return [];
    }
    const seen = new Set<string>();
    const keywords: string[] = [];
    for (const entry of raw) {
        const keyword = cleanText(entry, MAX_PALETTE_KEYWORD_LENGTH);
        if (!keyword) continue;
        const key = keyword.toLocaleLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        keywords.push(keyword);
        if (keywords.length >= MAX_PALETTE_KEYWORDS) break;
    }
    return keywords;
}

// Bounded parser for untrusted palette items, in the style of
// `savedPages`: non-array input yields [], malformed rows (bad kind, empty
// id/title, non-object entries) are skipped, text fields are trimmed and
// capped, unknown fields are stripped, and items are deduplicated by
// kind + id (first occurrence wins). `limit` is clamped to MAX_PALETTE_ITEMS.
export function sanitizePaletteItems(raw: unknown, limit: number = MAX_PALETTE_ITEMS): PaletteItem[] {
    if (!Array.isArray(raw)) return [];
    const cap = normalizeLimit(limit, MAX_PALETTE_ITEMS, MAX_PALETTE_ITEMS);
    if (cap === 0) return [];
    const seen = new Set<string>();
    const items: PaletteItem[] = [];
    for (const entry of raw) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
        const record = entry as Record<string, unknown>;
        const kind = record.kind;
        if (!isPaletteKind(kind)) continue;
        const id = cleanText(record.id, MAX_PALETTE_ID_LENGTH);
        const title = cleanText(record.title, MAX_PALETTE_TITLE_LENGTH);
        if (!id || !title) continue;
        const dedupeKey = `${kind} ${id}`;
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        const subtitle = cleanText(record.subtitle, MAX_PALETTE_SUBTITLE_LENGTH);
        const hint = cleanText(record.hint, MAX_PALETTE_HINT_LENGTH);
        const keywords = cleanKeywords(record.keywords);
        items.push({
            id,
            kind,
            title,
            ...(subtitle ? { subtitle } : {}),
            ...(hint ? { hint } : {}),
            ...(keywords.length > 0 ? { keywords } : {}),
        });
        if (items.length >= cap) break;
    }
    return items;
}
