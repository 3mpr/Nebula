import assert from "node:assert/strict";
import test from "node:test";

import {
    clampMainRatio,
    computeTiling,
    rectsOverlap,
    tilingArea,
    validateTiling
} from "./tilingLayouts.ts";

const LAYOUTS = ["columns-2", "columns-3", "grid", "rows", "main-secondary"];

function assertApprox(actual, expected, tolerance = 0.001) {
    assert.ok(
        Math.abs(actual - expected) <= tolerance,
        `expected ${actual} to be within ${tolerance} of ${expected}`
    );
}

function assertRoundedTo2dp(rects) {
    for (const rect of rects) {
        for (const value of [rect.x, rect.y, rect.width, rect.height]) {
            assert.ok(Number.isFinite(value), `non-finite value in ${JSON.stringify(rect)}`);
            assertApprox(value * 100, Math.round(value * 100), 1e-6);
        }
    }
}

function assertNoOverlaps(rects) {
    for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
            assert.equal(
                rectsOverlap(rects[i], rects[j]),
                false,
                `rects ${i} and ${j} overlap in ${JSON.stringify(rects)}`
            );
        }
    }
}

test("count 0 and negative counts produce no tiles for every layout", () => {
    for (const layout of LAYOUTS) {
        assert.deepEqual(computeTiling(0, layout), []);
        assert.deepEqual(computeTiling(-3, layout), []);
    }
    assert.deepEqual(computeTiling(Number.NaN, "grid"), []);
});

test("count 1 fills the whole stage for every layout", () => {
    for (const layout of LAYOUTS) {
        assert.deepEqual(computeTiling(1, layout), [{ x: 0, y: 0, width: 100, height: 100 }]);
    }
});

test("columns-2 with count 2 is two equal vertical halves", () => {
    assert.deepEqual(computeTiling(2, "columns-2"), [
        { x: 0, y: 0, width: 50, height: 100 },
        { x: 50, y: 0, width: 50, height: 100 }
    ]);
});

test("columns-3 with count 3 splits the width by rounded edges", () => {
    assert.deepEqual(computeTiling(3, "columns-3"), [
        { x: 0, y: 0, width: 33.33, height: 100 },
        { x: 33.33, y: 0, width: 33.34, height: 100 },
        { x: 66.67, y: 0, width: 33.33, height: 100 }
    ]);
});

test("columns-2 with count 3 wraps to a second row spanning full width", () => {
    assert.deepEqual(computeTiling(3, "columns-2"), [
        { x: 0, y: 0, width: 50, height: 50 },
        { x: 50, y: 0, width: 50, height: 50 },
        { x: 0, y: 50, width: 100, height: 50 }
    ]);
});

test("rows splits the height into equal horizontal bands", () => {
    assert.deepEqual(computeTiling(2, "rows"), [
        { x: 0, y: 0, width: 100, height: 50 },
        { x: 0, y: 50, width: 100, height: 50 }
    ]);
    assert.deepEqual(computeTiling(3, "rows"), [
        { x: 0, y: 0, width: 100, height: 33.33 },
        { x: 0, y: 33.33, width: 100, height: 33.34 },
        { x: 0, y: 66.67, width: 100, height: 33.33 }
    ]);
});

test("grid with count 4 is a 2x2 layout", () => {
    assert.deepEqual(computeTiling(4, "grid"), [
        { x: 0, y: 0, width: 50, height: 50 },
        { x: 50, y: 0, width: 50, height: 50 },
        { x: 0, y: 50, width: 50, height: 50 },
        { x: 50, y: 50, width: 50, height: 50 }
    ]);
});

test("grid with count 2 is two vertical halves and count 3 has a full-width last row", () => {
    assert.deepEqual(computeTiling(2, "grid"), [
        { x: 0, y: 0, width: 50, height: 100 },
        { x: 50, y: 0, width: 50, height: 100 }
    ]);
    assert.deepEqual(computeTiling(3, "grid"), [
        { x: 0, y: 0, width: 50, height: 50 },
        { x: 50, y: 0, width: 50, height: 50 },
        { x: 0, y: 50, width: 100, height: 50 }
    ]);
});

test("grid with count 5 is 3 cells over 2 cells, each row spanning full width", () => {
    assert.deepEqual(computeTiling(5, "grid"), [
        { x: 0, y: 0, width: 33.33, height: 50 },
        { x: 33.33, y: 0, width: 33.34, height: 50 },
        { x: 66.67, y: 0, width: 33.33, height: 50 },
        { x: 0, y: 50, width: 50, height: 50 },
        { x: 50, y: 50, width: 50, height: 50 }
    ]);
});

test("main-secondary with count 3 defaults to a 65% main pane and two stacked panes", () => {
    assert.deepEqual(computeTiling(3, "main-secondary"), [
        { x: 0, y: 0, width: 65, height: 100 },
        { x: 65, y: 0, width: 35, height: 50 },
        { x: 65, y: 50, width: 35, height: 50 }
    ]);
});

test("main-secondary honours an explicit main ratio", () => {
    assert.deepEqual(computeTiling(2, "main-secondary", { mainRatio: 60 }), [
        { x: 0, y: 0, width: 60, height: 100 },
        { x: 60, y: 0, width: 40, height: 100 }
    ]);
    assert.deepEqual(computeTiling(4, "main-secondary", { mainRatio: 60 }), [
        { x: 0, y: 0, width: 60, height: 100 },
        { x: 60, y: 0, width: 40, height: 33.33 },
        { x: 60, y: 33.33, width: 40, height: 33.34 },
        { x: 60, y: 66.67, width: 40, height: 33.33 }
    ]);
});

test("every layout covers the stage, validates, and is deterministic for counts 1..5", () => {
    for (const layout of LAYOUTS) {
        for (let count = 1; count <= 5; count++) {
            const rects = computeTiling(count, layout);
            assert.equal(rects.length, count, `${layout} count ${count}`);
            assertRoundedTo2dp(rects);
            assertNoOverlaps(rects);
            assertApprox(tilingArea(rects), 1, 0.001);
            assert.deepEqual(validateTiling(rects), { ok: true, problems: [] });
            assert.deepEqual(computeTiling(count, layout), rects);
        }
    }
});

test("no overlaps and full coverage for every layout and counts 1..9", () => {
    for (const layout of LAYOUTS) {
        for (let count = 1; count <= 9; count++) {
            const rects = computeTiling(count, layout);
            assert.equal(rects.length, count, `${layout} count ${count}`);
            assertNoOverlaps(rects);
            assertApprox(tilingArea(rects), 1, 0.001);
            assert.equal(validateTiling(rects).ok, true, `${layout} count ${count}`);
        }
    }
});

test("clampMainRatio clamps to 50..80 and defaults to 65 on NaN", () => {
    assert.equal(clampMainRatio(65), 65);
    assert.equal(clampMainRatio(50), 50);
    assert.equal(clampMainRatio(80), 80);
    assert.equal(clampMainRatio(0), 50);
    assert.equal(clampMainRatio(49.9), 50);
    assert.equal(clampMainRatio(-100), 50);
    assert.equal(clampMainRatio(81), 80);
    assert.equal(clampMainRatio(1000), 80);
    assert.equal(clampMainRatio(Number.POSITIVE_INFINITY), 80);
    assert.equal(clampMainRatio(Number.NEGATIVE_INFINITY), 50);
    assert.equal(clampMainRatio(Number.NaN), 65);
    assert.equal(clampMainRatio(undefined), 65);
    assert.equal(clampMainRatio(null), 65);
    assert.equal(clampMainRatio(65.567), 65.57);
});

test("bad main ratios are clamped inside computeTiling", () => {
    assert.deepEqual(computeTiling(3, "main-secondary", { mainRatio: Number.NaN })[0], {
        x: 0,
        y: 0,
        width: 65,
        height: 100
    });
    assert.equal(computeTiling(3, "main-secondary", { mainRatio: 0 })[0].width, 50);
    assert.equal(computeTiling(3, "main-secondary", { mainRatio: 999 })[0].width, 80);
    assert.equal(computeTiling(3, "main-secondary", { mainRatio: 999 })[1].x, 80);
    for (const bad of [Number.NaN, -5, 0, 10, 500]) {
        const rects = computeTiling(4, "main-secondary", { mainRatio: bad });
        assertApprox(tilingArea(rects), 1, 0.001);
        assert.equal(validateTiling(rects).ok, true);
    }
});

test("tilingArea sums width*height/10000", () => {
    assert.equal(tilingArea([]), 0);
    assert.equal(tilingArea([{ x: 0, y: 0, width: 50, height: 50 }]), 0.25);
    assert.equal(
        tilingArea([
            { x: 0, y: 0, width: 100, height: 50 },
            { x: 0, y: 50, width: 100, height: 50 }
        ]),
        1
    );
});

test("rectsOverlap treats touching edges and corners as non-overlapping", () => {
    const left = { x: 0, y: 0, width: 50, height: 100 };
    assert.equal(rectsOverlap(left, { x: 50, y: 0, width: 50, height: 100 }), false);
    assert.equal(rectsOverlap(left, { x: 50, y: 100, width: 50, height: 50 }), false);
    assert.equal(rectsOverlap(left, { x: 0, y: 100, width: 50, height: 50 }), false);
    assert.equal(rectsOverlap(left, { x: 60, y: 0, width: 10, height: 10 }), false);
    assert.equal(rectsOverlap(left, { x: 49.99, y: 0, width: 50, height: 100 }), true);
    assert.equal(rectsOverlap(left, { x: 10, y: 10, width: 10, height: 10 }), true);
    assert.equal(rectsOverlap(left, { x: 25, y: 50, width: 50, height: 50 }), true);
});

test("validateTiling accepts generated tilings and an empty array", () => {
    assert.deepEqual(validateTiling([]), { ok: true, problems: [] });
    assert.deepEqual(validateTiling(computeTiling(5, "grid")), { ok: true, problems: [] });
});

test("validateTiling reports bounds, size, finite, and overlap problems", () => {
    const outOfBounds = validateTiling([{ x: 90, y: 0, width: 20, height: 10 }]);
    assert.equal(outOfBounds.ok, false);
    assert.ok(outOfBounds.problems.some((problem) => /out of bounds/.test(problem)));

    const negative = validateTiling([{ x: -1, y: 0, width: 10, height: 10 }]);
    assert.equal(negative.ok, false);
    assert.ok(negative.problems.some((problem) => /out of bounds/.test(problem)));

    const zeroSize = validateTiling([{ x: 0, y: 0, width: 0, height: 10 }]);
    assert.equal(zeroSize.ok, false);
    assert.ok(zeroSize.problems.some((problem) => /non-positive/.test(problem)));

    const negativeSize = validateTiling([{ x: 0, y: 0, width: 10, height: -5 }]);
    assert.equal(negativeSize.ok, false);
    assert.ok(negativeSize.problems.some((problem) => /non-positive/.test(problem)));

    const nonFinite = validateTiling([{ x: 0, y: 0, width: Number.NaN, height: 10 }]);
    assert.equal(nonFinite.ok, false);
    assert.ok(nonFinite.problems.some((problem) => /non-finite/.test(problem)));

    const overlapping = validateTiling([
        { x: 0, y: 0, width: 60, height: 100 },
        { x: 50, y: 0, width: 50, height: 100 }
    ]);
    assert.equal(overlapping.ok, false);
    assert.ok(overlapping.problems.some((problem) => /overlap/.test(problem)));

    const touching = validateTiling([
        { x: 0, y: 0, width: 50, height: 100 },
        { x: 50, y: 0, width: 50, height: 100 }
    ]);
    assert.deepEqual(touching, { ok: true, problems: [] });
});
