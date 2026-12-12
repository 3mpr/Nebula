/**
 * Pure tiling geometry for a browser stage, in percentages (0..100).
 *
 * Inspired by Vivaldi tab tiling and tiling window managers. There is no
 * DOM, Astro, or other dependency here: every result is a deterministic
 * function of its arguments.
 *
 * Rounding decision: segment edges are rounded to two decimal places
 * (for example 0, 33.33, 66.67, 100 for thirds) and each rectangle is
 * derived from adjacent edges. Adjacent cells may therefore differ by
 * 0.01 in size, but they are contiguous, cover the stage exactly, and
 * never overlap.
 *
 * Column-wrapping decision: `columns-2` / `columns-3` cap the number of
 * columns at the requested count. Panes beyond that cap wrap row-major
 * into additional rows. A shorter last row spans the full width, which
 * keeps coverage at 100% for every count.
 */

export type TilingLayout = "columns-2" | "columns-3" | "grid" | "rows" | "main-secondary";

export interface TileRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface TilingOptions {
    mainRatio?: number;
}

export interface TilingValidation {
    ok: boolean;
    problems: string[];
}

const DEFAULT_MAIN_RATIO = 65;
const MIN_MAIN_RATIO = 50;
const MAX_MAIN_RATIO = 80;
const EPSILON = 1e-9;

function round2(value: number): number {
    const rounded = Math.round(value * 100) / 100;
    return rounded === 0 ? 0 : rounded;
}

function round6(value: number): number {
    const rounded = Math.round(value * 1e6) / 1e6;
    return rounded === 0 ? 0 : rounded;
}

/**
 * Clamp a main-pane percentage to 50..80.
 * NaN, null, and undefined fall back to the default of 65.
 */
export function clampMainRatio(value: number | undefined | null): number {
    if (typeof value !== "number" || Number.isNaN(value)) return DEFAULT_MAIN_RATIO;
    return round2(Math.min(MAX_MAIN_RATIO, Math.max(MIN_MAIN_RATIO, value)));
}

/** Rounded edges dividing 0..100 into `parts` contiguous segments. */
function boundaries(parts: number): number[] {
    const edges: number[] = [];
    for (let index = 0; index <= parts; index++) {
        edges.push(round2((100 * index) / parts));
    }
    edges[parts] = 100;
    return edges;
}

function makeRect(x: number, y: number, width: number, height: number): TileRect {
    return { x: round2(x), y: round2(y), width: round2(width), height: round2(height) };
}

/**
 * Row-major tiling with `cols` cells per row (except possibly the last).
 * Cells are equal within a row, rows are equal in height, and a shorter
 * last row spans the full width.
 */
function rowMajorTiling(count: number, cols: number): TileRect[] {
    const rows = Math.ceil(count / cols);
    const yEdges = boundaries(rows);
    const rects: TileRect[] = [];

    for (let row = 0; row < rows; row++) {
        const start = row * cols;
        const inRow = Math.min(cols, count - start);
        const xEdges = boundaries(inRow);
        for (let col = 0; col < inRow; col++) {
            rects.push(
                makeRect(
                    xEdges[col],
                    yEdges[row],
                    xEdges[col + 1] - xEdges[col],
                    yEdges[row + 1] - yEdges[row]
                )
            );
        }
    }

    return rects;
}

function rowsTiling(count: number): TileRect[] {
    const yEdges = boundaries(count);
    const rects: TileRect[] = [];
    for (let index = 0; index < count; index++) {
        rects.push(makeRect(0, yEdges[index], 100, yEdges[index + 1] - yEdges[index]));
    }
    return rects;
}

function mainSecondaryTiling(count: number, opts?: TilingOptions): TileRect[] {
    const mainWidth = clampMainRatio(opts?.mainRatio);
    const secondaryWidth = round2(100 - mainWidth);
    const yEdges = boundaries(count - 1);
    const rects: TileRect[] = [makeRect(0, 0, mainWidth, 100)];

    for (let index = 0; index < count - 1; index++) {
        rects.push(
            makeRect(mainWidth, yEdges[index], secondaryWidth, yEdges[index + 1] - yEdges[index])
        );
    }

    return rects;
}

/**
 * Compute tile rectangles (percentages of the stage) for `count` panes.
 * A count of 0 or less (or a non-finite count) yields no rectangles;
 * a single pane always fills the whole stage. Fractional counts are
 * floored. An unrecognised layout at runtime falls back to `grid`.
 */
export function computeTiling(
    count: number,
    layout: TilingLayout,
    opts?: TilingOptions
): TileRect[] {
    const n = Number.isFinite(count) ? Math.floor(count) : 0;
    if (n <= 0) return [];
    if (n === 1) return [makeRect(0, 0, 100, 100)];

    switch (layout) {
        case "columns-2":
            return rowMajorTiling(n, Math.min(2, n));
        case "columns-3":
            return rowMajorTiling(n, Math.min(3, n));
        case "rows":
            return rowsTiling(n);
        case "main-secondary":
            return mainSecondaryTiling(n, opts);
        case "grid":
        default:
            return rowMajorTiling(n, Math.ceil(Math.sqrt(n)));
    }
}

/** Total covered area as a fraction of the stage (sum(width*height)/10000). */
export function tilingArea(rects: TileRect[]): number {
    if (!Array.isArray(rects)) return 0;
    let area = 0;
    for (const rect of rects) {
        if (rect && Number.isFinite(rect.width) && Number.isFinite(rect.height)) {
            area += rect.width * rect.height;
        }
    }
    return round6(area / 10000);
}

/** True when the rectangles share interior area. Touching edges/corners do not overlap. */
export function rectsOverlap(a: TileRect, b: TileRect): boolean {
    if (!a || !b) return false;
    const overlapWidth = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
    const overlapHeight = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
    return overlapWidth > EPSILON && overlapHeight > EPSILON;
}

/**
 * Validate rectangles against the stage bounds (0..100), positive sizes,
 * finite values, and pairwise overlaps. An empty array has no violations
 * of those criteria and is therefore reported as ok.
 */
export function validateTiling(rects: TileRect[]): TilingValidation {
    const problems: string[] = [];

    if (!Array.isArray(rects)) {
        return { ok: false, problems: ["rects must be an array"] };
    }

    rects.forEach((rect, index) => {
        if (!rect || typeof rect !== "object") {
            problems.push(`rect ${index} is missing or not an object`);
            return;
        }
        const { x, y, width, height } = rect;
        if (![x, y, width, height].every(Number.isFinite)) {
            problems.push(`rect ${index} has a non-finite coordinate or size`);
            return;
        }
        if (width <= 0 || height <= 0) {
            problems.push(`rect ${index} has non-positive size ${width}x${height}`);
        }
        if (
            x < -EPSILON ||
            y < -EPSILON ||
            x + width > 100 + EPSILON ||
            y + height > 100 + EPSILON
        ) {
            problems.push(
                `rect ${index} is out of bounds (x=${x}, y=${y}, width=${width}, height=${height})`
            );
        }
    });

    for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
            if (rectsOverlap(rects[i], rects[j])) {
                problems.push(`rects ${i} and ${j} overlap`);
            }
        }
    }

    return { ok: problems.length === 0, problems };
}
