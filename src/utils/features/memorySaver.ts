// Pure Memory Saver scoring, modeled on Chrome Memory Saver, Edge Sleeping
// Tabs, and Firefox tab unloading. This module only decides which inactive
// tabs are safe to discard: it owns no timers, DOM, storage, or discard
// side effects. The caller injects `now` (ms epoch), applies a threshold via
// the returned candidates, and wires the result to the existing discardTab.

export const MIN_INACTIVE_MINUTES = 5;
export const MAX_INACTIVE_MINUTES = 1440;

const MINUTE_MS = 60_000;

export interface DiscardCandidateInput {
    id: string;
    /** Ms epoch of the last activation; values in the future count as 0ms inactive. */
    lastActiveAt: number;
    audible: boolean;
    pinned: boolean;
    discarded: boolean;
    isActive: boolean;
    loading: boolean;
    /** User input that would be lost on unload. This alone protects the tab. */
    hasUnsavedInput?: boolean;
    /**
     * The page merely contains forms. Presence alone does not protect (the
     * caller should set hasUnsavedInput when a form is actually dirty) and
     * does not change the score.
     */
    hasForms?: boolean;
    /** Caller's own ephemeral/temp-tab marker. It never blocks or boosts scoring. */
    ephemeral?: boolean;
}

export interface MemorySaverOptions {
    /** Minutes of inactivity before a tab may be discarded. Default 30. */
    inactiveMinutes?: number;
    /** Master switch. Default true. */
    enabled?: boolean;
}

export interface DiscardCandidateScore {
    eligible: boolean;
    /**
     * Inactivity ratio: inactiveMs / thresholdMs, so an eligible tab scores
     * >= 1 and the score grows without bound as inactivity grows. Ineligible
     * tabs always score exactly 0.
     */
    score: number;
    /**
     * Empty when eligible. Otherwise every blocker, in a fixed order:
     * "disabled", "active", "audible", "pinned", "loading",
     * "already-discarded", "has-unsaved-input" — or, when nothing blocks,
     * "recently-active" for a tab still below the inactivity threshold.
     */
    reasons: string[];
}

export const DEFAULT_MEMORY_SAVER_OPTIONS: Required<MemorySaverOptions> = Object.freeze({
    inactiveMinutes: 30,
    enabled: true,
});

/**
 * Coerce untrusted/partial options (e.g. persisted settings) into a complete,
 * valid set. inactiveMinutes is clamped to 5..1440; a non-finite or
 * non-number value falls back to the default. enabled is accepted only as a
 * strict boolean, otherwise it falls back to the default. Always returns a
 * fresh object; never mutates `raw` or the defaults.
 */
export function sanitizeMemorySaverOptions(raw: unknown): Required<MemorySaverOptions> {
    const source =
        raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const rawMinutes = source.inactiveMinutes;
    const inactiveMinutes =
        typeof rawMinutes === "number" && Number.isFinite(rawMinutes)
            ? Math.min(MAX_INACTIVE_MINUTES, Math.max(MIN_INACTIVE_MINUTES, rawMinutes))
            : DEFAULT_MEMORY_SAVER_OPTIONS.inactiveMinutes;
    const enabled =
        typeof source.enabled === "boolean" ? source.enabled : DEFAULT_MEMORY_SAVER_OPTIONS.enabled;
    return { inactiveMinutes, enabled };
}

function protectedReasons(input: DiscardCandidateInput): string[] {
    const reasons: string[] = [];
    if (input.isActive) reasons.push("active");
    if (input.audible) reasons.push("audible");
    if (input.pinned) reasons.push("pinned");
    if (input.loading) reasons.push("loading");
    if (input.discarded) reasons.push("already-discarded");
    if (input.hasUnsavedInput) reasons.push("has-unsaved-input");
    return reasons;
}

function inactiveMs(input: DiscardCandidateInput, now: number): number {
    const raw = now - input.lastActiveAt;
    // Unknown/future timestamps are treated as just-active: fail safe.
    return Number.isFinite(raw) ? Math.max(0, raw) : 0;
}

export function scoreDiscardCandidate(
    input: DiscardCandidateInput,
    now: number,
    options?: MemorySaverOptions | null,
): DiscardCandidateScore {
    const opts = sanitizeMemorySaverOptions(options);
    const reasons: string[] = [];
    if (!opts.enabled) reasons.push("disabled");
    reasons.push(...protectedReasons(input));
    if (reasons.length > 0) return { eligible: false, score: 0, reasons };

    const thresholdMs = opts.inactiveMinutes * MINUTE_MS;
    const inactive = inactiveMs(input, now);
    if (inactive < thresholdMs) {
        return { eligible: false, score: 0, reasons: ["recently-active"] };
    }
    return { eligible: true, score: inactive / thresholdMs, reasons: [] };
}

/**
 * Eligible candidates only, highest score first, then oldest lastActiveAt
 * first (equal score and age keep input order). Returns references to the
 * original inputs in a new array; the input array is not mutated.
 * maxCount defaults to Infinity; fractional values are floored and
 * negative/NaN values cap the result at zero.
 */
export function selectDiscardCandidates(
    inputs: DiscardCandidateInput[],
    now: number,
    options?: MemorySaverOptions | null,
    maxCount: number = Infinity,
): DiscardCandidateInput[] {
    const limit = Number.isNaN(maxCount)
        ? 0
        : maxCount === Infinity
          ? Infinity
          : Math.max(0, Math.floor(maxCount));
    if (limit === 0) return [];

    const eligible: Array<{ input: DiscardCandidateInput; score: number }> = [];
    for (const input of inputs) {
        const result = scoreDiscardCandidate(input, now, options);
        if (result.eligible) eligible.push({ input, score: result.score });
    }
    eligible.sort(
        (a, b) => b.score - a.score || a.input.lastActiveAt - b.input.lastActiveAt,
    );
    return eligible.slice(0, limit).map((entry) => entry.input);
}

/**
 * Earliest ms epoch at which a scheduler should next run: the soonest
 * lastActiveAt + threshold among unprotected tabs that are not yet eligible.
 * Returns `now` when a candidate is already eligible (run immediately), and
 * null when nothing is pending — empty input, every tab protected, or the
 * saver is disabled.
 */
export function nextDiscardRunAt(
    inputs: DiscardCandidateInput[],
    now: number,
    options?: MemorySaverOptions | null,
): number | null {
    if (!Number.isFinite(now)) return null;
    const opts = sanitizeMemorySaverOptions(options);
    if (!opts.enabled) return null;

    const thresholdMs = opts.inactiveMinutes * MINUTE_MS;
    let earliest: number | null = null;
    for (const input of inputs) {
        if (protectedReasons(input).length > 0) continue;
        if (!Number.isFinite(input.lastActiveAt)) continue;
        const eligibleAt = input.lastActiveAt + thresholdMs;
        if (eligibleAt <= now) return now;
        if (earliest === null || eligibleAt < earliest) earliest = eligibleAt;
    }
    return earliest;
}
