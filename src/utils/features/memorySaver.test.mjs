import assert from "node:assert/strict";
import test from "node:test";
import {
    DEFAULT_MEMORY_SAVER_OPTIONS,
    MAX_INACTIVE_MINUTES,
    MIN_INACTIVE_MINUTES,
    nextDiscardRunAt,
    sanitizeMemorySaverOptions,
    scoreDiscardCandidate,
    selectDiscardCandidates,
} from "./memorySaver.ts";

const MIN = 60_000;
const NOW = 1_700_000_000_000;

function tab(overrides = {}) {
    return {
        id: "tab",
        lastActiveAt: NOW - 60 * MIN,
        audible: false,
        pinned: false,
        discarded: false,
        isActive: false,
        loading: false,
        ...overrides,
    };
}

test("an old unprotected tab is eligible and scores its inactivity ratio", () => {
    assert.deepEqual(scoreDiscardCandidate(tab(), NOW), {
        eligible: true,
        score: 2,
        reasons: [],
    });
});

test("score grows with inactivity and stays 0 while ineligible", () => {
    const at30 = scoreDiscardCandidate(tab({ lastActiveAt: NOW - 30 * MIN }), NOW);
    const at60 = scoreDiscardCandidate(tab({ lastActiveAt: NOW - 60 * MIN }), NOW);
    const at120 = scoreDiscardCandidate(tab({ lastActiveAt: NOW - 120 * MIN }), NOW);
    assert.equal(at30.score, 1);
    assert.equal(at60.score, 2);
    assert.equal(at120.score, 4);
    assert.ok(at120.score > at60.score && at60.score > at30.score);
    assert.equal(scoreDiscardCandidate(tab({ lastActiveAt: NOW - 29 * MIN }), NOW).score, 0);
});

test("every protected state is never eligible, however old the tab is", () => {
    const cases = [
        [{ isActive: true }, "active"],
        [{ audible: true }, "audible"],
        [{ pinned: true }, "pinned"],
        [{ loading: true }, "loading"],
        [{ discarded: true }, "already-discarded"],
        [{ hasUnsavedInput: true }, "has-unsaved-input"],
    ];
    for (const [overrides, reason] of cases) {
        const result = scoreDiscardCandidate(
            tab({ ...overrides, lastActiveAt: NOW - 10080 * MIN }),
            NOW,
        );
        assert.deepEqual(result, { eligible: false, score: 0, reasons: [reason] }, reason);
    }
});

test("multiple blockers are all reported in a fixed order", () => {
    const result = scoreDiscardCandidate(
        tab({ isActive: true, audible: true, pinned: true, hasUnsavedInput: true }),
        NOW,
    );
    assert.deepEqual(result, {
        eligible: false,
        score: 0,
        reasons: ["active", "audible", "pinned", "has-unsaved-input"],
    });
});

test("tab becomes eligible exactly at the inactiveMinutes boundary", () => {
    const atBoundary = scoreDiscardCandidate(tab({ lastActiveAt: NOW - 30 * MIN }), NOW);
    assert.deepEqual(atBoundary, { eligible: true, score: 1, reasons: [] });

    const oneMsEarly = scoreDiscardCandidate(tab({ lastActiveAt: NOW - 30 * MIN + 1 }), NOW);
    assert.deepEqual(oneMsEarly, {
        eligible: false,
        score: 0,
        reasons: ["recently-active"],
    });

    const custom = { inactiveMinutes: 10 };
    assert.equal(
        scoreDiscardCandidate(tab({ lastActiveAt: NOW - 10 * MIN }), NOW, custom).eligible,
        true,
    );
    assert.deepEqual(
        scoreDiscardCandidate(tab({ lastActiveAt: NOW - 10 * MIN + 1 }), NOW, custom).reasons,
        ["recently-active"],
    );
});

test("a future lastActiveAt counts as just-active, never discardable", () => {
    const result = scoreDiscardCandidate(tab({ lastActiveAt: NOW + 5 * MIN }), NOW);
    assert.deepEqual(result, { eligible: false, score: 0, reasons: ["recently-active"] });
});

test("hasForms and ephemeral alone do not protect or boost a tab", () => {
    const plain = scoreDiscardCandidate(tab(), NOW);
    const marked = scoreDiscardCandidate(tab({ hasForms: true, ephemeral: true }), NOW);
    assert.deepEqual(marked, plain);
});

test("disabled saver makes every tab ineligible", () => {
    const options = { enabled: false };
    assert.deepEqual(scoreDiscardCandidate(tab(), NOW, options), {
        eligible: false,
        score: 0,
        reasons: ["disabled"],
    });
    assert.deepEqual(selectDiscardCandidates([tab()], NOW, options), []);
    assert.equal(nextDiscardRunAt([tab({ lastActiveAt: NOW - 5 * MIN })], NOW, options), null);
});

test("options passed to scoring are sanitized (clamped threshold applies)", () => {
    // inactiveMinutes 1 is clamped up to the 5-minute minimum.
    const recent = tab({ lastActiveAt: NOW - 3 * MIN });
    assert.deepEqual(scoreDiscardCandidate(recent, NOW, { inactiveMinutes: 1 }).reasons, [
        "recently-active",
    ]);
    const boundary = tab({ lastActiveAt: NOW - 5 * MIN });
    assert.equal(scoreDiscardCandidate(boundary, NOW, { inactiveMinutes: 1 }).eligible, true);
});

test("selectDiscardCandidates orders by score desc, oldest first, skipping ineligible", () => {
    const inputs = [
        tab({ id: "31m", lastActiveAt: NOW - 31 * MIN }),
        tab({ id: "pinned-old", pinned: true, lastActiveAt: NOW - 9999 * MIN }),
        tab({ id: "120m", lastActiveAt: NOW - 120 * MIN }),
        tab({ id: "recent", lastActiveAt: NOW - 5 * MIN }),
        tab({ id: "60m", lastActiveAt: NOW - 60 * MIN }),
    ];
    const selected = selectDiscardCandidates(inputs, NOW);
    assert.deepEqual(
        selected.map((entry) => entry.id),
        ["120m", "60m", "31m"],
    );
    // Subset of the original objects, and the input array is left untouched.
    assert.equal(selected[0], inputs[2]);
    assert.deepEqual(
        inputs.map((entry) => entry.id),
        ["31m", "pinned-old", "120m", "recent", "60m"],
    );
});

test("selectDiscardCandidates caps the result at maxCount", () => {
    const inputs = [
        tab({ id: "a", lastActiveAt: NOW - 40 * MIN }),
        tab({ id: "b", lastActiveAt: NOW - 90 * MIN }),
        tab({ id: "c", lastActiveAt: NOW - 60 * MIN }),
    ];
    assert.deepEqual(
        selectDiscardCandidates(inputs, NOW, undefined, 2).map((entry) => entry.id),
        ["b", "c"],
    );
    assert.deepEqual(selectDiscardCandidates(inputs, NOW, undefined, 0), []);
    assert.deepEqual(selectDiscardCandidates(inputs, NOW, undefined, -1), []);
    assert.deepEqual(
        selectDiscardCandidates(inputs, NOW).map((entry) => entry.id),
        ["b", "c", "a"],
    );
});

test("nextDiscardRunAt returns when the soonest recent tab crosses the threshold", () => {
    const inputs = [
        tab({ id: "10m", lastActiveAt: NOW - 10 * MIN }),
        tab({ id: "25m", lastActiveAt: NOW - 25 * MIN }),
        tab({ id: "5m", lastActiveAt: NOW - 5 * MIN }),
    ];
    assert.equal(nextDiscardRunAt(inputs, NOW), NOW + 5 * MIN);
    assert.equal(
        nextDiscardRunAt([tab({ lastActiveAt: NOW - 4 * MIN })], NOW, { inactiveMinutes: 10 }),
        NOW + 6 * MIN,
    );
});

test("nextDiscardRunAt ignores protected tabs and reports immediate runs", () => {
    const inputs = [
        tab({ id: "pinned", pinned: true, lastActiveAt: NOW - 29 * MIN }),
        tab({ id: "clean", lastActiveAt: NOW - 10 * MIN }),
    ];
    assert.equal(nextDiscardRunAt(inputs, NOW), NOW + 20 * MIN);
    // Already eligible: run now, not at the (past) crossing time.
    assert.equal(nextDiscardRunAt([tab({ lastActiveAt: NOW - 120 * MIN })], NOW), NOW);
});

test("nextDiscardRunAt is null when nothing is pending", () => {
    assert.equal(nextDiscardRunAt([], NOW), null);
    assert.equal(
        nextDiscardRunAt(
            [
                tab({ pinned: true, lastActiveAt: NOW - 1 * MIN }),
                tab({ audible: true, lastActiveAt: NOW - 2 * MIN }),
                tab({ discarded: true, lastActiveAt: NOW - 3 * MIN }),
            ],
            NOW,
        ),
        null,
    );
});

test("sanitizeMemorySaverOptions supplies defaults for missing or invalid input", () => {
    const defaults = { inactiveMinutes: 30, enabled: true };
    assert.deepEqual(DEFAULT_MEMORY_SAVER_OPTIONS, defaults);
    assert.deepEqual(sanitizeMemorySaverOptions(undefined), defaults);
    assert.deepEqual(sanitizeMemorySaverOptions(null), defaults);
    assert.deepEqual(sanitizeMemorySaverOptions({}), defaults);
    assert.deepEqual(sanitizeMemorySaverOptions("nope"), defaults);
    assert.deepEqual(sanitizeMemorySaverOptions(42), defaults);
    assert.deepEqual(sanitizeMemorySaverOptions({ inactiveMinutes: "60" }), defaults);
    assert.deepEqual(sanitizeMemorySaverOptions({ inactiveMinutes: Number.NaN }), defaults);
    assert.deepEqual(sanitizeMemorySaverOptions({ inactiveMinutes: Infinity }), defaults);
    assert.deepEqual(sanitizeMemorySaverOptions({ inactiveMinutes: null }), defaults);
});

test("sanitizeMemorySaverOptions clamps inactiveMinutes to 5..1440 inclusive", () => {
    assert.equal(MIN_INACTIVE_MINUTES, 5);
    assert.equal(MAX_INACTIVE_MINUTES, 1440);
    assert.equal(sanitizeMemorySaverOptions({ inactiveMinutes: 1 }).inactiveMinutes, 5);
    assert.equal(sanitizeMemorySaverOptions({ inactiveMinutes: 0 }).inactiveMinutes, 5);
    assert.equal(sanitizeMemorySaverOptions({ inactiveMinutes: -10 }).inactiveMinutes, 5);
    assert.equal(sanitizeMemorySaverOptions({ inactiveMinutes: 9999 }).inactiveMinutes, 1440);
    assert.equal(sanitizeMemorySaverOptions({ inactiveMinutes: 5 }).inactiveMinutes, 5);
    assert.equal(sanitizeMemorySaverOptions({ inactiveMinutes: 1440 }).inactiveMinutes, 1440);
    assert.equal(sanitizeMemorySaverOptions({ inactiveMinutes: 45 }).inactiveMinutes, 45);
});

test("sanitizeMemorySaverOptions accepts only strict booleans for enabled", () => {
    assert.equal(sanitizeMemorySaverOptions({ enabled: false }).enabled, false);
    assert.equal(sanitizeMemorySaverOptions({ enabled: true }).enabled, true);
    assert.equal(sanitizeMemorySaverOptions({ enabled: "false" }).enabled, true);
    assert.equal(sanitizeMemorySaverOptions({ enabled: 0 }).enabled, true);
    assert.equal(sanitizeMemorySaverOptions({ enabled: 1 }).enabled, true);
});

test("sanitizeMemorySaverOptions returns a fresh object and leaves defaults intact", () => {
    const sanitized = sanitizeMemorySaverOptions({ inactiveMinutes: 45 });
    assert.notEqual(sanitized, DEFAULT_MEMORY_SAVER_OPTIONS);
    sanitized.inactiveMinutes = 99;
    assert.equal(DEFAULT_MEMORY_SAVER_OPTIONS.inactiveMinutes, 30);
    assert.ok(Object.isFrozen(DEFAULT_MEMORY_SAVER_OPTIONS));
});
