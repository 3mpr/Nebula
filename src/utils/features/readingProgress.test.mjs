import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	FINISH_THRESHOLD,
	MAX_READING_MINUTES,
	countWords,
	estimateReadingMinutes,
	isReadingUrl,
	minutesLeft,
	normalizeReadingUrl,
	parseReadingProgressList,
	parseReadingProgressMap,
	progressFromScroll,
	pruneFinished,
	recordProgress,
	removeProgress,
	resumeEntryFor,
	sanitizeReadingProgress,
	serializeReadingProgress,
	serializeReadingProgressMap,
	upsertProgress,
} from './readingProgress.ts';

const DAY = 86_400_000;
const NOW = 100 * DAY;
const entry = (overrides = {}) => ({
	url: 'https://example.com/article',
	progress: 0.4,
	updatedAt: 1000,
	finished: false,
	...overrides,
});

// --- URL check ------------------------------------------------------------

test('normalizeReadingUrl accepts http/https, strips fragment, rejects credentials and non-http(s)', () => {
	assert.equal(normalizeReadingUrl('https://example.com/a#sec-2'), 'https://example.com/a');
	assert.equal(normalizeReadingUrl('  http://EXAMPLE.com/A?x=1  '), 'http://example.com/A?x=1');
	assert.equal(isReadingUrl('https://example.com/a'), true);
	for (const bad of [
		'https://user:pass@example.com/a',
		'https://user@example.com/a',
		'javascript:alert(1)',
		'data:text/html,hi',
		'ftp://example.com/a',
		'/relative/path',
		'example.com/no-scheme',
		'',
		'   ',
		null,
		undefined,
		42,
	]) {
		assert.equal(normalizeReadingUrl(bad), null, String(bad));
		assert.equal(isReadingUrl(bad), false, String(bad));
	}
});

// --- progressFromScroll ---------------------------------------------------

test('progressFromScroll maps the scrollable distance to 0..1', () => {
	// Distance = 2000 - 1000 = 1000.
	assert.equal(progressFromScroll(0, 2000, 1000), 0);
	assert.equal(progressFromScroll(250, 2000, 1000), 0.25);
	assert.equal(progressFromScroll(500, 2000, 1000), 0.5);
	assert.equal(progressFromScroll(1000, 2000, 1000), 1);
});

test('progressFromScroll clamps overscroll and negative scroll', () => {
	assert.equal(progressFromScroll(999_999, 2000, 1000), 1);
	assert.equal(progressFromScroll(-50, 2000, 1000), 0);
});

test('progressFromScroll returns 1 when content fits the viewport', () => {
	assert.equal(progressFromScroll(0, 800, 1000), 1);
	assert.equal(progressFromScroll(0, 1000, 1000), 1);
});

test('progressFromScroll is NaN/negative safe', () => {
	assert.equal(progressFromScroll(Number.NaN, 2000, 1000), 0);
	assert.equal(progressFromScroll(100, Number.NaN, 1000), 0);
	assert.equal(progressFromScroll(100, 2000, Number.NaN), 0);
	assert.equal(progressFromScroll(100, 0, 1000), 0);
	assert.equal(progressFromScroll(100, 2000, 0), 0);
	assert.equal(progressFromScroll(100, -5, 1000), 0);
	assert.equal(progressFromScroll(100, 2000, -5), 0);
	assert.equal(progressFromScroll(Infinity, 2000, 1000), 0);
	assert.equal(progressFromScroll(100, Infinity, 1000), 0);
});

// --- Reading-time estimates -----------------------------------------------

test('countWords counts word tokens and ignores bare punctuation', () => {
	assert.equal(countWords(''), 0);
	assert.equal(countWords('--- !!!'), 0);
	assert.equal(countWords("Don't stop — state-of-the-art, 42 times!"), 5);
	assert.equal(countWords('one\ntwo\r\nthree'), 3);
});

test('estimateReadingMinutes ceils words/200, floors at 0, and caps', () => {
	assert.equal(estimateReadingMinutes(0), 0);
	assert.equal(estimateReadingMinutes(-10), 0);
	assert.equal(estimateReadingMinutes(Number.NaN), 0);
	assert.equal(estimateReadingMinutes(''), 0);
	assert.equal(estimateReadingMinutes(199), 1);
	assert.equal(estimateReadingMinutes(200), 1);
	assert.equal(estimateReadingMinutes(201), 2);
	assert.equal(estimateReadingMinutes('word '.repeat(400)), 2);
	assert.equal(estimateReadingMinutes(400, 100), 4);
	assert.equal(estimateReadingMinutes(400, 0), 2, 'invalid wpm falls back to 200');
	assert.equal(estimateReadingMinutes(3_000_000), MAX_READING_MINUTES);
});

test('minutesLeft ceils the remaining words and honours finished', () => {
	assert.equal(minutesLeft({ progress: 0, totalWords: 400 }), 2);
	assert.equal(minutesLeft({ progress: 0.5, totalWords: 400 }), 1);
	assert.equal(minutesLeft({ progress: 0, totalWords: 401 }), 3);
	assert.equal(minutesLeft({ progress: 0.5, totalWords: 401 }), 2);
	assert.equal(minutesLeft({ progress: 0.5, totalWords: 400 }, 100), 2);
	assert.equal(minutesLeft({ progress: 1, totalWords: 10_000 }), 0);
	assert.equal(minutesLeft(null), 0);
	assert.equal(minutesLeft(undefined), 0);
	assert.equal(minutesLeft({ progress: 0.5 }), 0, 'no totalWords -> no estimate');
	assert.equal(minutesLeft({ progress: 0.5, totalWords: 400, finished: true }), 0);
	assert.equal(minutesLeft({ progress: 0.99, totalWords: 100_000 }), 0, 'past threshold -> 0');
	assert.equal(minutesLeft({ progress: 0, totalWords: 100_000_000 }), MAX_READING_MINUTES);
});

// --- recordProgress -------------------------------------------------------

test('recordProgress derives progress/scrollRatio from scroll at injected now', () => {
	const result = recordProgress(
		null,
		{ url: 'https://example.com/a#top', scrollTop: 500, scrollHeight: 2000, viewportHeight: 1000, totalWords: 1200 },
		1234,
	);
	assert.deepEqual(result, {
		url: 'https://example.com/a',
		progress: 0.5,
		scrollRatio: 0.5,
		updatedAt: 1234,
		finished: false,
		totalWords: 1200,
	});
});

test('recordProgress marks finished exactly at the 0.95 threshold', () => {
	assert.equal(FINISH_THRESHOLD, 0.95);
	const below = recordProgress(
		null,
		{ url: 'https://example.com/a', scrollTop: 949, scrollHeight: 2000, viewportHeight: 1000 },
		10,
	);
	assert.equal(below.progress, 0.949);
	assert.equal(below.finished, false);
	const at = recordProgress(
		null,
		{ url: 'https://example.com/a', scrollTop: 950, scrollHeight: 2000, viewportHeight: 1000 },
		10,
	);
	assert.equal(at.progress, 0.95);
	assert.equal(at.finished, true);
	const fit = recordProgress(
		null,
		{ url: 'https://example.com/a', scrollTop: 0, scrollHeight: 400, viewportHeight: 1000 },
		10,
	);
	assert.equal(fit.progress, 1);
	assert.equal(fit.finished, true);
});

test('recordProgress keeps monotonic progress but fresh scrollRatio, and reuses previous totalWords', () => {
	const previous = entry({ progress: 0.8, scrollRatio: 0.8, updatedAt: 500, totalWords: 900 });
	const result = recordProgress(
		previous,
		{ url: 'https://example.com/article', scrollTop: 200, scrollHeight: 2000, viewportHeight: 1000 },
		999,
	);
	assert.equal(result.progress, 0.8, 'scrolling up never rewinds progress');
	assert.equal(result.scrollRatio, 0.2);
	assert.equal(result.totalWords, 900);
	assert.equal(result.updatedAt, 999);
	// A previous entry for a different article is ignored entirely.
	const other = recordProgress(
		previous,
		{ url: 'https://example.com/other', scrollTop: 200, scrollHeight: 2000, viewportHeight: 1000 },
		999,
	);
	assert.equal(other.progress, 0.2);
	assert.equal(other.totalWords, undefined);
	// An explicit totalWords overrides the previous one.
	const overridden = recordProgress(
		previous,
		{
			url: 'https://example.com/article',
			scrollTop: 200,
			scrollHeight: 2000,
			viewportHeight: 1000,
			totalWords: 42,
		},
		1000,
	);
	assert.equal(overridden.totalWords, 42);
});

test('recordProgress throws on invalid/credentialed urls and tolerates a bogus now', () => {
	for (const url of ['https://user:pass@example.com/a', 'javascript:alert(1)', '/relative', '']) {
		assert.throws(
			() => recordProgress(null, { url, scrollTop: 0, scrollHeight: 100, viewportHeight: 10 }, 0),
			TypeError,
			url,
		);
	}
	const previous = entry({ updatedAt: 777 });
	const fallback = recordProgress(
		previous,
		{ url: 'https://example.com/article', scrollTop: 0, scrollHeight: 2000, viewportHeight: 1000 },
		Number.NaN,
	);
	assert.equal(fallback.updatedAt, 777);
});

// --- sanitize -------------------------------------------------------------

test('sanitizeReadingProgress clamps, defaults, and recomputes finished', () => {
	assert.deepEqual(
		sanitizeReadingProgress({
			url: 'https://example.com/a#x',
			progress: 1.4,
			scrollRatio: -2,
			updatedAt: 12.9,
			finished: false,
			totalWords: 300.7,
		}),
		{
			url: 'https://example.com/a',
			progress: 1,
			scrollRatio: 0,
			updatedAt: 12,
			finished: true,
			totalWords: 300,
		},
	);
	assert.equal(
		sanitizeReadingProgress(entry({ progress: 0.5, finished: true })).finished,
		false,
		'a stored finished flag cannot contradict progress',
	);
	assert.equal(sanitizeReadingProgress(entry({ progress: 0.99, finished: false })).finished, true);
	assert.deepEqual(sanitizeReadingProgress({ url: 'https://example.com/a', scrollRatio: 0.3 }), {
		url: 'https://example.com/a',
		progress: 0.3,
		scrollRatio: 0.3,
		updatedAt: 0,
		finished: false,
	});
	assert.equal(
		sanitizeReadingProgress(entry({ totalWords: -5 })).totalWords,
		undefined,
		'unusable totalWords is dropped, not fatal',
	);
});

test('sanitizeReadingProgress drops bogus entries', () => {
	for (const bogus of [
		null,
		undefined,
		42,
		'https://example.com/a',
		[],
		{},
		{ url: 'https://example.com/a' },
		{ url: 'https://example.com/a', progress: 'half' },
		{ url: 'https://user:pass@example.com/a', progress: 0.5 },
		{ url: 'javascript:alert(1)', progress: 0.5 },
		{ progress: 0.5 },
	]) {
		assert.equal(sanitizeReadingProgress(bogus), null, JSON.stringify(bogus));
	}
});

// --- upsert / remove ------------------------------------------------------

test('upsertProgress prepends new entries and moves updates to the front without mutating', () => {
	const list = [entry({ url: 'https://example.com/b', progress: 0.1 }), entry()];
	const snapshot = JSON.parse(JSON.stringify(list));
	const added = upsertProgress(list, entry({ url: 'https://example.com/c', progress: 0.2, updatedAt: 5 }));
	assert.deepEqual(
		added.map((item) => item.url),
		['https://example.com/c', 'https://example.com/b', 'https://example.com/article'],
	);
	const updated = upsertProgress(list, entry({ progress: 0.6, updatedAt: 2000 }));
	assert.equal(updated[0].url, 'https://example.com/article');
	assert.equal(updated[0].progress, 0.6);
	assert.deepEqual(list, snapshot, 'input list is never mutated');
});

test('upsertProgress merge: latest wins fields, max progress is preserved', () => {
	const stored = [entry({ progress: 0.8, scrollRatio: 0.8, updatedAt: 200, totalWords: 1000 })];
	// Newer, lower scroll position: progress stays at the max, ratio is fresh.
	const newerLower = upsertProgress(stored, entry({ progress: 0.3, scrollRatio: 0.3, updatedAt: 300 }))[0];
	assert.equal(newerLower.progress, 0.8);
	assert.equal(newerLower.scrollRatio, 0.3);
	assert.equal(newerLower.updatedAt, 300);
	assert.equal(newerLower.totalWords, 1000, 'falls back to the other entry');
	// Older (stale) write with a lower position changes nothing but the merge.
	const olderLower = upsertProgress(stored, entry({ progress: 0.3, scrollRatio: 0.3, updatedAt: 100 }))[0];
	assert.equal(olderLower.progress, 0.8);
	assert.equal(olderLower.scrollRatio, 0.8);
	assert.equal(olderLower.updatedAt, 200);
	// Older write that reached further still raises progress/finished.
	const olderFurther = upsertProgress(
		stored,
		entry({ progress: 0.97, scrollRatio: 0.97, updatedAt: 100 }),
	)[0];
	assert.equal(olderFurther.progress, 0.97);
	assert.equal(olderFurther.finished, true);
	assert.equal(olderFurther.scrollRatio, 0.8, 'latest entry still owns scrollRatio');
});

test('upsertProgress ignores invalid entries; removeProgress removes by normalized url', () => {
	const list = [entry(), entry({ url: 'https://example.com/b' })];
	assert.deepEqual(upsertProgress(list, { url: 'javascript:x', progress: 1, updatedAt: 1, finished: true }), [
		entry(),
		entry({ url: 'https://example.com/b' }),
	]);
	assert.deepEqual(removeProgress(list, 'https://example.com/b#frag'), [entry()]);
	assert.deepEqual(removeProgress(list, 'https://example.com/missing'), list);
	assert.deepEqual(removeProgress(list, 'not a url'), list);
});

// --- pruneFinished --------------------------------------------------------

test('pruneFinished drops only finished entries older than the window (cutoff kept)', () => {
	const finishedOld = entry({ url: 'https://example.com/old', progress: 1, updatedAt: NOW - 31 * DAY });
	const finishedCutoff = entry({ url: 'https://example.com/cutoff', progress: 0.96, updatedAt: NOW - 30 * DAY });
	const finishedRecent = entry({ url: 'https://example.com/recent', progress: 1, updatedAt: NOW - DAY });
	const unfinishedAncient = entry({ url: 'https://example.com/ancient', progress: 0.2, updatedAt: 0 });
	const list = [finishedOld, finishedCutoff, finishedRecent, unfinishedAncient];
	assert.deepEqual(pruneFinished(list, 30, NOW), [
		sanitizeReadingProgress(finishedCutoff),
		sanitizeReadingProgress(finishedRecent),
		sanitizeReadingProgress(unfinishedAncient),
	]);
	// keepDays = 0 prunes every finished entry stamped before now.
	assert.deepEqual(pruneFinished(list, 0, NOW), [sanitizeReadingProgress(unfinishedAncient)]);
	// A non-finite now prunes nothing (injected-time contract).
	assert.equal(pruneFinished(list, 30, Number.NaN).length, 4);
});

// --- resumeEntryFor -------------------------------------------------------

test('resumeEntryFor returns the unfinished entry for a url, else null', () => {
	const list = [
		entry({ progress: 0.4 }),
		entry({ url: 'https://example.com/done', progress: 1 }),
		entry({ url: 'https://example.com/b', progress: 0.1 }),
	];
	assert.equal(resumeEntryFor('https://example.com/article#part', list).progress, 0.4);
	assert.equal(resumeEntryFor('https://example.com/done', list), null, 'finished is not resumable');
	assert.equal(resumeEntryFor('https://example.com/missing', list), null);
	assert.equal(resumeEntryFor('javascript:alert(1)', list), null);
	assert.equal(resumeEntryFor('https://example.com/article', []), null);
});

// --- serialize / parse roundtrip ------------------------------------------

test('serialize/parse roundtrips a sanitized list', () => {
	const list = [
		entry({ progress: 0.4, scrollRatio: 0.4, totalWords: 1200 }),
		entry({ url: 'https://example.com/b', progress: 1, updatedAt: 42 }),
		entry({ url: 'https://example.com/c', progress: 0, updatedAt: 7 }),
	];
	const json = serializeReadingProgress(list);
	assert.equal(typeof json, 'string');
	assert.deepEqual(parseReadingProgressList(json), list.map((item) => sanitizeReadingProgress(item)));
});

test('map serialize/parse roundtrips through a url-keyed Record', () => {
	const list = [entry(), entry({ url: 'https://example.com/b', progress: 0.9, updatedAt: 5 })];
	const map = parseReadingProgressMap(serializeReadingProgressMap(list));
	assert.ok(map instanceof Map);
	assert.deepEqual(map.get('https://example.com/article'), sanitizeReadingProgress(entry()));
	assert.deepEqual(map.get('https://example.com/b'), sanitizeReadingProgress(list[1]));
	assert.deepEqual(parseReadingProgressList(serializeReadingProgressMap(list)), [
		sanitizeReadingProgress(entry()),
		sanitizeReadingProgress(list[1]),
	]);
});

test('parse accepts arrays, single entries, Records, and Maps; dedupes by normalized url', () => {
	const fromRecord = parseReadingProgressList({
		'https://example.com/a': { progress: 0.4, updatedAt: 5 },
		'https://example.com/b': { url: 'https://example.com/b', progress: 0.2, updatedAt: 6 },
	});
	assert.deepEqual(fromRecord, [
		{ url: 'https://example.com/a', progress: 0.4, updatedAt: 5, finished: false },
		{ url: 'https://example.com/b', progress: 0.2, updatedAt: 6, finished: false },
	]);
	assert.deepEqual(parseReadingProgressList(entry()), [sanitizeReadingProgress(entry())]);
	assert.deepEqual(
		parseReadingProgressList(new Map([['https://example.com/a', { progress: 0.7, updatedAt: 3 }]])),
		[{ url: 'https://example.com/a', progress: 0.7, updatedAt: 3, finished: false }],
	);
	// Duplicate urls (fragment variants) merge: max progress, latest fields.
	const deduped = parseReadingProgressList([
		entry({ url: 'https://example.com/a#one', progress: 0.3, scrollRatio: 0.3, updatedAt: 200 }),
		entry({ url: 'https://example.com/a#two', progress: 0.6, scrollRatio: 0.6, updatedAt: 100 }),
	]);
	assert.equal(deduped.length, 1);
	assert.equal(deduped[0].url, 'https://example.com/a');
	assert.equal(deduped[0].progress, 0.6);
	assert.equal(deduped[0].scrollRatio, 0.3);
	assert.equal(deduped[0].updatedAt, 200);
});

test('parse drops bogus stored data instead of throwing', () => {
	for (const raw of ['', '   ', 'not json', '{broken', '42', 'null', null, undefined, 42, true]) {
		assert.deepEqual(parseReadingProgressList(raw), [], String(raw));
	}
	assert.deepEqual(
		parseReadingProgressList([
			entry(),
			{ url: 'https://user:pass@example.com/a', progress: 0.5 },
			{ url: 'https://example.com/no-progress' },
			'junk',
			null,
		]),
		[sanitizeReadingProgress(entry())],
	);
	assert.equal(serializeReadingProgress([]), '[]');
});
