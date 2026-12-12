import assert from "node:assert/strict";
import test from "node:test";
import {
    DEFAULT_GESTURES,
    matchGesture,
    isGesturePrefix,
    longestMatchingPrefix,
    parseGestureBindings,
    pointsToDirections,
    resolveGesture
} from "./mouseGestures.ts";

const pt = (x, y) => ({ x, y });

test("straight lines emit each direction (screen coords: y down)", () => {
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(30, 0)]), ["R"]);
    assert.deepEqual(pointsToDirections([pt(30, 0), pt(0, 0)]), ["L"]);
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(0, 30)]), ["D"]);
    assert.deepEqual(pointsToDirections([pt(0, 30), pt(0, 0)]), ["U"]);
});

test("threshold not reached yields no directions; partial tail is ignored", () => {
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(10, 0)]), []);
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(23, 0)]), []);
    // Right segment qualifies, trailing 10px up segment does not.
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(30, 0), pt(30, 10)]), ["R"]);
    // Exactly at the threshold qualifies (>=).
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(24, 0)]), ["R"]);
});

test("distance accumulates from the anchor, not per-step", () => {
    // Each step is only 10px, but from the anchor the trail reaches 30px.
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(10, 0), pt(20, 0), pt(30, 0)]), ["R"]);
    // Custom thresholds are honored.
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(12, 0)], 10), ["R"]);
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(12, 0)], 20), []);
});

test("diagonal strokes use the dominant axis; ties go horizontal", () => {
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(30, 10)]), ["R"]);
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(10, 30)]), ["D"]);
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(-30, 10)]), ["L"]);
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(-10, -30)]), ["U"]);
    // |dx| === |dy| resolves horizontally (deterministic tie-break).
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(20, 20)]), ["R"]);
    assert.deepEqual(pointsToDirections([pt(0, 0), pt(-20, 20)]), ["L"]);
});

test("zigzag strokes produce multi-direction sequences", () => {
    const udl = [pt(0, 100), pt(0, 70), pt(0, 100), pt(-30, 100)];
    assert.deepEqual(pointsToDirections(udl), ["U", "D", "L"]);
    const rd = [pt(0, 0), pt(30, 0), pt(30, 30)];
    assert.deepEqual(pointsToDirections(rd), ["R", "D"]);
});

test("consecutive duplicates collapse, non-consecutive repeats survive", () => {
    // One long rightward drag emits R once, however many anchor resets.
    const longRight = [pt(0, 0), pt(30, 0), pt(60, 0), pt(90, 0), pt(120, 0)];
    assert.deepEqual(pointsToDirections(longRight), ["R"]);
    const rightLeftRight = [pt(0, 0), pt(30, 0), pt(0, 0), pt(30, 0)];
    assert.deepEqual(pointsToDirections(rightLeftRight), ["R", "L", "R"]);
});

test("malformed or short trails yield no directions", () => {
    for (const bad of [
        null,
        undefined,
        "nope",
        {},
        [],
        [pt(0, 0)],
        [pt(0, 0), { x: Number.NaN, y: 0 }],
        [pt(0, 0), { x: 30 }],
        [null, pt(30, 0)],
        [{ x: "30", y: 0 }, pt(0, 0)],
        [pt(0, 0), { x: Infinity, y: 0 }]
    ]) {
        assert.deepEqual(pointsToDirections(bad), []);
    }
});

test("invalid thresholds fall back to the 24px default", () => {
    for (const bad of [Number.NaN, 0, -5, Infinity]) {
        assert.deepEqual(pointsToDirections([pt(0, 0), pt(30, 0)], bad), ["R"]);
        assert.deepEqual(pointsToDirections([pt(0, 0), pt(10, 0)], bad), []);
    }
});

test("matchGesture is exact-only and returns the binding or null", () => {
    assert.equal(matchGesture("R", DEFAULT_GESTURES)?.action, "forward");
    assert.equal(matchGesture("RD", DEFAULT_GESTURES)?.action, "new-tab");
    assert.equal(matchGesture("UD", DEFAULT_GESTURES)?.action, "close-tab");
    // Prefix of a binding is not a match, and unknown sequences miss.
    assert.equal(matchGesture("RL", DEFAULT_GESTURES)?.action, "reopen-tab");
    assert.equal(matchGesture("LU", DEFAULT_GESTURES), null);
    assert.equal(matchGesture("RDL", DEFAULT_GESTURES), null);
    assert.equal(matchGesture("", DEFAULT_GESTURES), null);
    assert.equal(matchGesture("X", DEFAULT_GESTURES), null);
    // Input is trimmed/uppercased before comparison.
    assert.equal(matchGesture(" rd ", DEFAULT_GESTURES)?.action, "new-tab");
    // Malformed bindings input is tolerated.
    assert.equal(matchGesture("R", null), null);
    assert.equal(matchGesture(null, DEFAULT_GESTURES), null);
    assert.equal(
        matchGesture("R", [
            null,
            { sequence: 42, action: "x" },
            { sequence: "R", action: "forward" }
        ])?.action,
        "forward"
    );
});

test("isGesturePrefix detects strict prefixes for live feedback", () => {
    // R is a strict prefix of RD and RL, U of UD, D of DU.
    assert.equal(isGesturePrefix("R", DEFAULT_GESTURES), true);
    assert.equal(isGesturePrefix("U", DEFAULT_GESTURES), true);
    assert.equal(isGesturePrefix("D", DEFAULT_GESTURES), true);
    // Exact sequences are not strict prefixes of themselves.
    assert.equal(isGesturePrefix("RD", DEFAULT_GESTURES), false);
    assert.equal(isGesturePrefix("UD", DEFAULT_GESTURES), false);
    assert.equal(isGesturePrefix("L", DEFAULT_GESTURES), false);
    // Empty/unknown input is never a live prefix.
    assert.equal(isGesturePrefix("", DEFAULT_GESTURES), false);
    assert.equal(isGesturePrefix("X", DEFAULT_GESTURES), false);
    assert.equal(isGesturePrefix("R", null), false);
    // Custom bindings: UD strictly prefixes UDL; UDL does not prefix itself.
    const custom = [{ sequence: "UDL", action: "custom" }];
    assert.equal(isGesturePrefix("UD", custom), true);
    assert.equal(isGesturePrefix("UDL", custom), false);
});

test("longestMatchingPrefix resolves overshot strokes, first binding wins ties", () => {
    assert.equal(longestMatchingPrefix("RDL", DEFAULT_GESTURES)?.action, "new-tab");
    // Exact matches count as their own longest prefix.
    assert.equal(longestMatchingPrefix("R", DEFAULT_GESTURES)?.action, "forward");
    assert.equal(longestMatchingPrefix("UDL", DEFAULT_GESTURES)?.action, "close-tab");
    assert.equal(longestMatchingPrefix("", DEFAULT_GESTURES), null);
    assert.equal(longestMatchingPrefix("X", DEFAULT_GESTURES), null);
    assert.equal(longestMatchingPrefix("U", [{ sequence: "RD", action: "new-tab" }]), null);
    const dupes = [
        { sequence: "RD", action: "first" },
        { sequence: "RD", action: "second" }
    ];
    assert.equal(longestMatchingPrefix("RDL", dupes)?.action, "first");
});

test("parseGestureBindings sanitizes, validates, dedupes first-wins", () => {
    const parsed = parseGestureBindings([
        { sequence: " rd ", action: " new-tab ", label: " New tab " },
        { sequence: "RD", action: "other" },
        { sequence: "u", action: "scroll-top" },
        { sequence: "X", action: "bad-sequence" },
        { sequence: "", action: "empty-sequence" },
        { sequence: "UDLRUDLRU", action: "nine-chars" },
        { sequence: "L", action: "   " },
        { sequence: "L", action: "back", label: 123 },
        { sequence: "D", action: "x".repeat(65) },
        { sequence: "D", action: "x".repeat(64) },
        null,
        "string-entry",
        42,
        { sequence: "R" },
        { sequence: "RL", action: "reopen-tab", label: "   " }
    ]);
    assert.deepEqual(parsed, [
        { sequence: "RD", action: "new-tab", label: "New tab" },
        { sequence: "U", action: "scroll-top" },
        { sequence: "L", action: "back" },
        { sequence: "D", action: "x".repeat(64) },
        { sequence: "RL", action: "reopen-tab" }
    ]);
});

test("parseGestureBindings rejects non-arrays and caps output at 64", () => {
    for (const bad of [null, undefined, "RD", {}, 42]) {
        assert.deepEqual(parseGestureBindings(bad), []);
    }
    const alphabet = "UDLR";
    const sequenceFor = (value) => {
        let rest = value;
        let sequence = "";
        for (let digit = 0; digit < 4; digit += 1) {
            sequence = alphabet[rest % 4] + sequence;
            rest = Math.floor(rest / 4);
        }
        return sequence;
    };
    const many = Array.from({ length: 70 }, (_, i) => ({
        sequence: sequenceFor(i),
        action: `action-${i}`
    }));
    const capped = parseGestureBindings(many);
    assert.equal(capped.length, 64);
    assert.equal(capped[0].sequence, "UUUU");
    assert.equal(capped[63].sequence, sequenceFor(63));
});

test("default gestures are valid, unique, and round-trip through the parser", () => {
    assert.deepEqual(
        DEFAULT_GESTURES.map((binding) => [binding.sequence, binding.action]),
        [
            ["U", "scroll-top"],
            ["D", "scroll-bottom"],
            ["L", "back"],
            ["R", "forward"],
            ["RD", "new-tab"],
            ["RL", "reopen-tab"],
            ["DU", "reload"],
            ["UD", "close-tab"]
        ]
    );
    // No duplicate sequences and no duplicate actions: no conflicts.
    assert.equal(new Set(DEFAULT_GESTURES.map((b) => b.sequence)).size, DEFAULT_GESTURES.length);
    assert.equal(new Set(DEFAULT_GESTURES.map((b) => b.action)).size, DEFAULT_GESTURES.length);
    for (const binding of DEFAULT_GESTURES) {
        assert.match(binding.sequence, /^[UDLR]{1,8}$/);
        assert.ok(binding.action.length > 0 && binding.action.length <= 64);
        assert.equal(matchGesture(binding.sequence, DEFAULT_GESTURES), binding);
    }
    assert.deepEqual(parseGestureBindings(DEFAULT_GESTURES), DEFAULT_GESTURES);
});

test("resolveGesture combines sequence, exact binding, and prefix state", () => {
    const rd = [pt(0, 0), pt(30, 0), pt(30, 30)];
    assert.deepEqual(resolveGesture(rd, DEFAULT_GESTURES), {
        sequence: "RD",
        binding: { sequence: "RD", action: "new-tab" },
        isPrefix: false
    });
    // R exactly matches forward but could still grow into RD/RL.
    assert.deepEqual(resolveGesture([pt(0, 0), pt(30, 0)], DEFAULT_GESTURES), {
        sequence: "R",
        binding: { sequence: "R", action: "forward" },
        isPrefix: true
    });
    // Unknown complete stroke: sequence reported, no binding.
    const lu = [pt(30, 0), pt(0, 0), pt(0, -30)];
    assert.deepEqual(resolveGesture(lu, DEFAULT_GESTURES), {
        sequence: "LU",
        binding: null,
        isPrefix: false
    });
    // Empty/short/malformed trails resolve to an empty, unmatched gesture.
    for (const bad of [[], [pt(0, 0)], [pt(0, 0), pt(5, 0)], null]) {
        assert.deepEqual(resolveGesture(bad, DEFAULT_GESTURES), {
            sequence: "",
            binding: null,
            isPrefix: false
        });
    }
    // Custom threshold flows through to recognition.
    assert.deepEqual(resolveGesture([pt(0, 0), pt(12, 0)], DEFAULT_GESTURES, 10), {
        sequence: "R",
        binding: { sequence: "R", action: "forward" },
        isPrefix: true
    });
});
