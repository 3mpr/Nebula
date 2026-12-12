/**
 * Mouse-gesture recognition inspired by Opera / Vivaldi: hold the right
 * mouse button, draw a stroke, release to trigger an action.
 *
 * This module is pure stroke logic only — it converts a pointer trail
 * (screen coordinates, x right / y down) into a direction sequence such
 * as "RD", then resolves that sequence against a list of bindings.
 * It has no DOM, Astro, or browser dependency, so a UI layer can feed
 * it live pointer points for feedback and the full trail on release.
 */
export type GestureDirection = "U" | "D" | "L" | "R";

export interface GesturePoint {
    x: number;
    y: number;
}

export interface GestureBinding {
    /** Direction sequence, e.g. "RD" or "UDL". Canonical form is /^[UDLR]{1,8}$/. */
    sequence: string;
    /** Action identifier dispatched by the caller, e.g. "new-tab". Max 64 chars when parsed. */
    action: string;
    /** Optional human-readable label for settings UI. */
    label?: string;
}

export interface ResolvedGesture {
    sequence: string;
    binding: GestureBinding | null;
    isPrefix: boolean;
}

export const DEFAULT_GESTURE_THRESHOLD_PX = 24;
export const MAX_GESTURE_BINDINGS = 64;
export const MAX_GESTURE_SEQUENCE_LENGTH = 8;
export const MAX_GESTURE_ACTION_LENGTH = 64;

const SEQUENCE_PATTERN = /^[UDLR]{1,8}$/;

/**
 * Default Superfission bindings. Actions are plain strings; the caller
 * maps them to tab/scroll/navigation commands.
 *
 * Note "R" (forward) is also a strict prefix of "RD"/"RL": while a
 * stroke is still being drawn it can be reported as a prefix, but on
 * release the exact match wins. "U"/"D" similarly prefix "UD"/"DU".
 */
export const DEFAULT_GESTURES: GestureBinding[] = [
    { sequence: "U", action: "scroll-top" },
    { sequence: "D", action: "scroll-bottom" },
    { sequence: "L", action: "back" },
    { sequence: "R", action: "forward" },
    { sequence: "RD", action: "new-tab" },
    { sequence: "RL", action: "reopen-tab" },
    { sequence: "DU", action: "reload" },
    { sequence: "UD", action: "close-tab" }
];

function isGesturePoint(value: unknown): value is GesturePoint {
    if (!value || typeof value !== "object") return false;
    const point = value as { x?: unknown; y?: unknown };
    return (
        typeof point.x === "number" &&
        Number.isFinite(point.x) &&
        typeof point.y === "number" &&
        Number.isFinite(point.y)
    );
}

function normalizeThreshold(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) && value > 0
        ? value
        : DEFAULT_GESTURE_THRESHOLD_PX;
}

/** Trim + uppercase a sequence for comparison; "" for non-strings. */
function normalizeSequence(value: unknown): string {
    if (typeof value !== "string") return "";
    return value.trim().toUpperCase();
}

/** Canonical parsed sequence, or null when it fails /^[UDLR]{1,8}$/. */
function canonicalSequence(value: unknown): string | null {
    const sequence = normalizeSequence(value);
    return SEQUENCE_PATTERN.test(sequence) ? sequence : null;
}

function bindingSequence(binding: unknown): string {
    if (!binding || typeof binding !== "object") return "";
    return normalizeSequence((binding as { sequence?: unknown }).sequence);
}

/**
 * Convert a pointer trail into directions.
 *
 * Segment walk: keep a last anchor point; as soon as the Euclidean
 * distance from the anchor reaches `thresholdPx`, emit the dominant
 * axis direction for that segment (ties go horizontal) and reset the
 * anchor to the current point. A trailing partial segment below the
 * threshold is ignored. Consecutive duplicate directions collapse,
 * so one long straight drag yields a single letter.
 *
 * Malformed input (non-array, fewer than 2 points, or any point
 * without finite numeric x/y) yields []. An invalid threshold falls
 * back to DEFAULT_GESTURE_THRESHOLD_PX.
 */
export function pointsToDirections(
    points: readonly GesturePoint[],
    thresholdPx: number = DEFAULT_GESTURE_THRESHOLD_PX
): GestureDirection[] {
    if (!Array.isArray(points) || points.length < 2) return [];
    for (const point of points) {
        if (!isGesturePoint(point)) return [];
    }

    const threshold = normalizeThreshold(thresholdPx);
    const trail = points as readonly GesturePoint[];
    const directions: GestureDirection[] = [];
    let anchor = trail[0];

    for (let index = 1; index < trail.length; index += 1) {
        const point = trail[index];
        const dx = point.x - anchor.x;
        const dy = point.y - anchor.y;
        if (Math.hypot(dx, dy) < threshold) continue;

        const direction: GestureDirection =
            Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? "R" : "L") : dy >= 0 ? "D" : "U";
        if (directions[directions.length - 1] !== direction) {
            directions.push(direction);
        }
        anchor = point;
    }
    return directions;
}

/**
 * Sanitize untrusted binding data (e.g. stored settings).
 *
 * Sequences are trimmed, uppercased, and must match /^[UDLR]{1,8}$/.
 * Actions are trimmed, must be non-empty and at most 64 chars.
 * Labels are trimmed and dropped when empty/non-string. Duplicate
 * sequences keep the first valid entry. Output is capped at 64
 * bindings; non-array input yields [].
 */
export function parseGestureBindings(raw: unknown): GestureBinding[] {
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const bindings: GestureBinding[] = [];

    for (const entry of raw) {
        if (bindings.length >= MAX_GESTURE_BINDINGS) break;
        if (!entry || typeof entry !== "object") continue;
        const record = entry as Record<string, unknown>;

        const sequence = canonicalSequence(record.sequence);
        if (!sequence || seen.has(sequence)) continue;
        if (typeof record.action !== "string") continue;
        const action = record.action.trim();
        if (!action || action.length > MAX_GESTURE_ACTION_LENGTH) continue;

        seen.add(sequence);
        const binding: GestureBinding = { sequence, action };
        if (typeof record.label === "string") {
            const label = record.label.trim();
            if (label) binding.label = label;
        }
        bindings.push(binding);
    }
    return bindings;
}

/**
 * Exact-match a sequence against bindings. The input sequence is
 * trimmed/uppercased first, so "rd" matches a "RD" binding; prefix
 * matches do not count. Returns the binding itself, or null.
 */
export function matchGesture(
    sequence: string,
    bindings: readonly GestureBinding[]
): GestureBinding | null {
    const target = normalizeSequence(sequence);
    if (!target || !Array.isArray(bindings)) return null;
    for (const binding of bindings) {
        if (bindingSequence(binding) === target) {
            return binding as GestureBinding;
        }
    }
    return null;
}

/**
 * True when `sequence` is a strict prefix of some binding sequence —
 * i.e. the stroke so far could still grow into a known gesture.
 * The empty sequence is never a prefix (nothing drawn yet), and an
 * exact-equal sequence is not a strict prefix.
 */
export function isGesturePrefix(sequence: string, bindings: readonly GestureBinding[]): boolean {
    const target = normalizeSequence(sequence);
    if (!target || !Array.isArray(bindings)) return false;
    return bindings.some((binding) => {
        const candidate = bindingSequence(binding);
        return candidate.length > target.length && candidate.startsWith(target);
    });
}

/**
 * Longest binding whose sequence is a prefix of `sequence` (an exact
 * match counts). Ties keep the first binding. Useful when a stroke
 * overshoots a known gesture, e.g. "RDL" still resolves to "RD".
 */
export function longestMatchingPrefix(
    sequence: string,
    bindings: readonly GestureBinding[]
): GestureBinding | null {
    const target = normalizeSequence(sequence);
    if (!target || !Array.isArray(bindings)) return null;
    let best: GestureBinding | null = null;
    let bestLength = 0;
    for (const binding of bindings) {
        const candidate = bindingSequence(binding);
        if (
            candidate.length > bestLength &&
            candidate.length <= target.length &&
            target.startsWith(candidate)
        ) {
            best = binding as GestureBinding;
            bestLength = candidate.length;
        }
    }
    return best;
}

/**
 * Full pipeline: trail -> sequence -> exact binding + prefix state.
 * `binding` is the exact match (null when none), `isPrefix` reports
 * whether the sequence could still grow into a longer gesture.
 */
export function resolveGesture(
    points: readonly GesturePoint[],
    bindings: readonly GestureBinding[],
    thresholdPx: number = DEFAULT_GESTURE_THRESHOLD_PX
): ResolvedGesture {
    const sequence = pointsToDirections(points, thresholdPx).join("");
    if (!sequence) return { sequence, binding: null, isPrefix: false };
    return {
        sequence,
        binding: matchGesture(sequence, bindings),
        isPrefix: isGesturePrefix(sequence, bindings)
    };
}
