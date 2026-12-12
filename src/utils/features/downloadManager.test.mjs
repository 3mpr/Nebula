import assert from 'node:assert/strict';
import test from 'node:test';

const {
	DANGEROUS_EXTENSIONS,
	createDownload,
	formatBytes,
	isDangerousFilename,
	isValidDownloadUrl,
	parseDownloads,
	progressPercent,
	recordProgress,
	sanitizeFilename,
	transitionDownload,
	uniqueFilename,
} = await import('./downloadManager.ts');

function makeItem(overrides = {}) {
	return {
		id: 'dl-1',
		filename: 'report.pdf',
		url: 'https://example.com/report.pdf',
		totalBytes: 100,
		receivedBytes: 0,
		state: 'queued',
		startedAt: 1000,
		endedAt: null,
		dangerous: false,
		...overrides,
	};
}

// --- sanitizeFilename -------------------------------------------------------

test('sanitizeFilename strips path separators and traversal', () => {
	assert.equal(sanitizeFilename('../../etc/passwd'), 'passwd');
	assert.equal(sanitizeFilename('..\\..\\evil.exe'), 'evil.exe');
	assert.equal(sanitizeFilename('a/b/c.txt'), 'c.txt');
	assert.equal(sanitizeFilename('/var/tmp/file.pdf'), 'file.pdf');
	assert.equal(sanitizeFilename('a/b/'), 'b');
	assert.equal(sanitizeFilename('..'), 'download');
	assert.equal(sanitizeFilename('/'), 'download');
});

test('sanitizeFilename strips control chars and illegal chars', () => {
	assert.equal(sanitizeFilename('a\u0000b\u001fc\u007fd.txt'), 'abcd.txt');
	assert.equal(sanitizeFilename('a<b>:c.pdf'), 'a_b__c.pdf');
	assert.equal(sanitizeFilename('a"b|c?d*e.pdf'), 'a_b_c_d_e.pdf');
});

test('sanitizeFilename strips leading dots and surrounding whitespace', () => {
	assert.equal(sanitizeFilename('...hidden.txt'), 'hidden.txt');
	assert.equal(sanitizeFilename('  report.pdf  '), 'report.pdf');
	assert.equal(sanitizeFilename('....pdf'), 'pdf');
	assert.equal(sanitizeFilename('report.pdf.'), 'report.pdf');
});

test('sanitizeFilename falls back to "download" for empty/non-string', () => {
	assert.equal(sanitizeFilename(''), 'download');
	assert.equal(sanitizeFilename('   '), 'download');
	assert.equal(sanitizeFilename('...'), 'download');
	assert.equal(sanitizeFilename(null), 'download');
	assert.equal(sanitizeFilename(undefined), 'download');
	assert.equal(sanitizeFilename(42), 'download');
});

test('sanitizeFilename caps at 180 chars preserving the extension', () => {
	const long = sanitizeFilename(`${'a'.repeat(200)}.pdf`);
	assert.equal(long.length, 180);
	assert.ok(long.endsWith('.pdf'));
	assert.equal(long, `${'a'.repeat(176)}.pdf`);

	const noExt = sanitizeFilename('b'.repeat(250));
	assert.equal(noExt.length, 180);
	assert.equal(noExt, 'b'.repeat(180));

	const multiDot = sanitizeFilename(`${'a'.repeat(200)}.tar.gz`);
	assert.equal(multiDot.length, 180);
	assert.ok(multiDot.endsWith('.gz'));
});

// --- uniqueFilename ---------------------------------------------------------

test('uniqueFilename returns sanitized name when free', () => {
	assert.equal(uniqueFilename('report.pdf', []), 'report.pdf');
	assert.equal(uniqueFilename('../report.pdf', new Set()), 'report.pdf');
});

test('uniqueFilename increments " (n)" before the extension', () => {
	assert.equal(uniqueFilename('report.pdf', ['report.pdf']), 'report (1).pdf');
	assert.equal(
		uniqueFilename('report.pdf', new Set(['report.pdf', 'report (1).pdf'])),
		'report (2).pdf',
	);
	assert.equal(uniqueFilename('file', ['file']), 'file (1)');
});

test('uniqueFilename splits on the last dot only (archive.tar.gz)', () => {
	assert.equal(
		uniqueFilename('archive.tar.gz', ['archive.tar.gz']),
		'archive.tar (1).gz',
	);
});

test('uniqueFilename increments past (9) and is case-sensitive', () => {
	const taken = ['report.pdf'];
	for (let n = 1; n <= 9; n++) taken.push(`report (${n}).pdf`);
	assert.equal(uniqueFilename('report.pdf', taken), 'report (10).pdf');
	// Decision: exact, case-sensitive comparison.
	assert.equal(uniqueFilename('Report.pdf', ['report.pdf']), 'Report.pdf');
});

// --- URL check --------------------------------------------------------------

test('isValidDownloadUrl accepts http/https without credentials only', () => {
	assert.equal(isValidDownloadUrl('https://example.com/file.pdf'), true);
	assert.equal(isValidDownloadUrl('http://example.com/file.pdf?x=1'), true);
	assert.equal(isValidDownloadUrl(' https://example.com/a '), true);
	assert.equal(isValidDownloadUrl('https://user:pass@example.com/f.pdf'), false);
	assert.equal(isValidDownloadUrl('https://user@example.com/f.pdf'), false);
	assert.equal(isValidDownloadUrl('ftp://example.com/f.pdf'), false);
	assert.equal(isValidDownloadUrl('javascript:alert(1)'), false);
	assert.equal(isValidDownloadUrl('data:text/plain,hi'), false);
	assert.equal(isValidDownloadUrl('not a url'), false);
	assert.equal(isValidDownloadUrl(''), false);
	assert.equal(isValidDownloadUrl(null), false);
	assert.equal(isValidDownloadUrl(42), false);
});

// --- dangerous inference ----------------------------------------------------

test('DANGEROUS_EXTENSIONS contains the spec-listed extensions', () => {
	for (const ext of ['.exe', '.msi', '.dmg', '.pkg', '.sh', '.bat', '.scr', '.jar']) {
		assert.ok(DANGEROUS_EXTENSIONS.includes(ext), ext);
	}
});

test('dangerous flag is inferred from extension (case-insensitive)', () => {
	for (const name of ['setup.exe', 'a.msi', 'a.dmg', 'a.pkg', 'a.sh', 'a.bat', 'a.scr', 'a.jar', 'SETUP.EXE']) {
		assert.equal(isDangerousFilename(name), true, name);
	}
	for (const name of ['report.pdf', 'photo.png', 'archive.zip', 'notes.txt', 'noext']) {
		assert.equal(isDangerousFilename(name), false, name);
	}
});

// --- createDownload ---------------------------------------------------------

test('createDownload builds a queued item deterministically', () => {
	const item = createDownload(
		{ url: 'https://example.com/setup.exe', totalBytes: 2048 },
		1000,
		'id-1',
	);
	assert.deepEqual(item, {
		id: 'id-1',
		filename: 'setup.exe',
		url: 'https://example.com/setup.exe',
		totalBytes: 2048,
		receivedBytes: 0,
		state: 'queued',
		startedAt: 1000,
		endedAt: null,
		dangerous: true,
	});
});

test('createDownload derives and decodes filename from URL when omitted', () => {
	const item = createDownload(
		{ url: 'https://example.com/path/my%20file.pdf?x=1#frag' },
		1000,
		'id-2',
	);
	assert.equal(item.filename, 'my file.pdf');
	assert.equal(item.dangerous, false);
	const bare = createDownload({ url: 'https://example.com/' }, 1000, 'id-3');
	assert.equal(bare.filename, 'download');
});

test('createDownload sanitizes an explicit filename', () => {
	const item = createDownload(
		{ url: 'https://example.com/x', filename: '../../evil.sh' },
		1000,
		'id-4',
	);
	assert.equal(item.filename, 'evil.sh');
	assert.equal(item.dangerous, true);
});

test('createDownload explicit dangerous flag overrides inference', () => {
	assert.equal(
		createDownload(
			{ url: 'https://example.com/setup.exe', dangerous: false },
			1000,
			'id-5',
		).dangerous,
		false,
	);
	assert.equal(
		createDownload(
			{ url: 'https://example.com/report.pdf', dangerous: true },
			1000,
			'id-6',
		).dangerous,
		true,
	);
});

test('createDownload clamps receivedBytes and normalizes totalBytes', () => {
	assert.equal(
		createDownload(
			{ url: 'https://example.com/a.bin', totalBytes: 100, receivedBytes: 999 },
			1000,
			'id-7',
		).receivedBytes,
		100,
	);
	assert.equal(
		createDownload(
			{ url: 'https://example.com/a.bin', totalBytes: 100, receivedBytes: -5 },
			1000,
			'id-8',
		).receivedBytes,
		0,
	);
	assert.equal(
		createDownload(
			{ url: 'https://example.com/a.bin', totalBytes: -1 },
			1000,
			'id-9',
		).totalBytes,
		null,
	);
});

test('createDownload throws TypeError for invalid or credentialed URLs', () => {
	for (const url of [
		'javascript:alert(1)',
		'data:text/plain,hi',
		'ftp://example.com/f.pdf',
		'https://user:pass@example.com/f.pdf',
		'not a url',
		'',
	]) {
		assert.throws(
			() => createDownload({ url }, 1000, 'bad'),
			TypeError,
			url,
		);
	}
});

// --- transitions ------------------------------------------------------------

test('every legal transition succeeds', () => {
	const legal = [
		['queued', 'start', 'active'],
		['active', 'pause', 'paused'],
		['paused', 'resume', 'active'],
		['queued', 'complete', 'complete'],
		['active', 'complete', 'complete'],
		['paused', 'complete', 'complete'],
		['queued', 'cancel', 'cancelled'],
		['active', 'cancel', 'cancelled'],
		['paused', 'cancel', 'cancelled'],
		['queued', 'fail', 'failed'],
		['active', 'fail', 'failed'],
		['paused', 'fail', 'failed'],
	];
	for (const [from, event, to] of legal) {
		const item = makeItem({ state: from });
		const next = transitionDownload(item, event, 2000);
		assert.equal(next?.state, to, `${from} --${event}--> ${to}`);
		assert.equal(item.state, from, 'original must not be mutated');
	}
});

test('every illegal transition returns null (incl. all terminal states)', () => {
	const states = ['queued', 'active', 'paused', 'complete', 'cancelled', 'failed'];
	const events = ['start', 'pause', 'resume', 'complete', 'cancel', 'fail'];
	const legalKeys = new Set([
		'queued:start', 'active:pause', 'paused:resume',
		'queued:complete', 'active:complete', 'paused:complete',
		'queued:cancel', 'active:cancel', 'paused:cancel',
		'queued:fail', 'active:fail', 'paused:fail',
	]);
	for (const state of states) {
		for (const event of events) {
			const result = transitionDownload(makeItem({ state }), event, 2000);
			if (legalKeys.has(`${state}:${event}`)) {
				assert.notEqual(result, null, `${state}:${event} should be legal`);
			} else {
				assert.equal(result, null, `${state}:${event} should be illegal`);
			}
		}
	}
	assert.equal(transitionDownload(makeItem(), 'explode', 2000), null);
	assert.equal(transitionDownload(null, 'start', 2000), null);
	assert.equal(transitionDownload(makeItem({ state: 'bogus' }), 'start', 2000), null);
});

test('terminal transitions stamp endedAt; non-terminal clear it', () => {
	assert.equal(transitionDownload(makeItem({ state: 'active' }), 'complete', 2000).endedAt, 2000);
	assert.equal(transitionDownload(makeItem({ state: 'paused' }), 'cancel', 3000).endedAt, 3000);
	assert.equal(transitionDownload(makeItem({ state: 'queued' }), 'fail', 4000).endedAt, 4000);
	const resumed = transitionDownload(
		makeItem({ state: 'paused', endedAt: 999 }),
		'resume',
		2000,
	);
	assert.equal(resumed.endedAt, null);
	assert.equal(transitionDownload(makeItem(), 'start', 2000).endedAt, null);
});

test('complete preserves receivedBytes (does not force-fill to total)', () => {
	const next = transitionDownload(
		makeItem({ state: 'active', receivedBytes: 40, totalBytes: 100 }),
		'complete',
		2000,
	);
	assert.equal(next.receivedBytes, 40);
});

// --- recordProgress / progressPercent ---------------------------------------

test('recordProgress increases, never decreases, and clamps to total', () => {
	const item = makeItem({ receivedBytes: 40, totalBytes: 100 });
	assert.equal(recordProgress(item, 60).receivedBytes, 60);
	assert.equal(recordProgress(item, 10).receivedBytes, 40);
	assert.equal(recordProgress(item, 999).receivedBytes, 100);
	assert.equal(recordProgress(item, -5).receivedBytes, 40);
	assert.equal(recordProgress(item, Number.NaN).receivedBytes, 40);
	assert.equal(recordProgress(item, 60.9).receivedBytes, 60);
	assert.equal(item.receivedBytes, 40, 'original must not be mutated');
});

test('recordProgress is unbounded above when total is unknown', () => {
	const item = makeItem({ receivedBytes: 40, totalBytes: null });
	assert.equal(recordProgress(item, 9999).receivedBytes, 9999);
});

test('recordProgress leaves terminal items unchanged', () => {
	for (const state of ['complete', 'cancelled', 'failed']) {
		const item = makeItem({ state, receivedBytes: 40 });
		const next = recordProgress(item, 90);
		assert.equal(next.receivedBytes, 40, state);
		assert.notEqual(next, item);
	}
});

test('progressPercent returns null for unknown/zero totals', () => {
	assert.equal(progressPercent(makeItem({ totalBytes: null, receivedBytes: 50 })), null);
	assert.equal(progressPercent(makeItem({ totalBytes: 0, receivedBytes: 0 })), null);
});

test('progressPercent clamps to 0..100', () => {
	assert.equal(progressPercent(makeItem({ totalBytes: 100, receivedBytes: 0 })), 0);
	assert.equal(progressPercent(makeItem({ totalBytes: 100, receivedBytes: 50 })), 50);
	assert.equal(progressPercent(makeItem({ totalBytes: 100, receivedBytes: 250 })), 100);
	assert.equal(progressPercent(makeItem({ totalBytes: 100, receivedBytes: -10 })), 0);
	assert.ok(Math.abs(progressPercent(makeItem({ totalBytes: 3, receivedBytes: 1 })) - 33.33333333333333) < 1e-9);
});

// --- parseDownloads ---------------------------------------------------------

test('parseDownloads returns [] for non-arrays and drops bogus entries', () => {
	assert.deepEqual(parseDownloads(null), []);
	assert.deepEqual(parseDownloads(undefined), []);
	assert.deepEqual(parseDownloads({}), []);
	assert.deepEqual(parseDownloads('nope'), []);
	assert.deepEqual(parseDownloads(42), []);
	assert.deepEqual(
		parseDownloads([
			null,
			42,
			'string',
			[],
			{},
			{ id: 7, url: 'https://example.com/a.pdf' },
			{ id: 'x' },
			{ id: 'y', url: 'ftp://example.com/a.pdf' },
			{ id: 'z', url: 'https://user:pass@example.com/a.pdf' },
			{ id: '', url: 'https://example.com/a.pdf' },
		]),
		[],
	);
});

test('parseDownloads sanitizes valid entries', () => {
	const [item] = parseDownloads([
		{
			id: ' a ',
			filename: '../../evil.exe',
			url: ' https://example.com/evil.exe ',
			totalBytes: '100',
			receivedBytes: -3,
			state: 'bogus',
			startedAt: 'soon',
			endedAt: 999,
		},
	]);
	assert.deepEqual(item, {
		id: 'a',
		filename: 'evil.exe',
		url: 'https://example.com/evil.exe',
		totalBytes: null,
		receivedBytes: 0,
		state: 'queued',
		startedAt: 0,
		endedAt: null,
		dangerous: true,
	});
});

test('parseDownloads keeps terminal endedAt, clamps bytes, honors explicit dangerous', () => {
	const [done, safe] = parseDownloads([
		{
			id: 'done',
			filename: 'a.pdf',
			url: 'https://example.com/a.pdf',
			totalBytes: 100,
			receivedBytes: 999,
			state: 'complete',
			startedAt: 10,
			endedAt: 20,
		},
		{
			id: 'safe',
			filename: 'setup.exe',
			url: 'https://example.com/setup.exe',
			totalBytes: null,
			receivedBytes: 5,
			state: 'active',
			startedAt: 10,
			dangerous: false,
		},
	]);
	assert.equal(done.receivedBytes, 100);
	assert.equal(done.endedAt, 20);
	assert.equal(safe.dangerous, false);
	assert.equal(safe.endedAt, null);
});

test('parseDownloads derives filename, dedupes by id (first wins), caps at 200', () => {
	const parsed = parseDownloads([
		{ id: 'dup', url: 'https://example.com/first.pdf' },
		{ id: 'dup', url: 'https://example.com/second.pdf' },
	]);
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0].filename, 'first.pdf');

	const many = Array.from({ length: 250 }, (_, i) => ({
		id: `id-${i}`,
		url: `https://example.com/file-${i}.pdf`,
	}));
	const capped = parseDownloads(many);
	assert.equal(capped.length, 200);
	assert.equal(capped[0].id, 'id-0');
	assert.equal(capped[199].id, 'id-199');
});

// --- formatBytes ------------------------------------------------------------

test('formatBytes boundaries (1024-based, 1dp trimmed)', () => {
	const cases = [
		[0, '0 B'],
		[1, '1 B'],
		[512, '512 B'],
		[1023, '1023 B'],
		[1024, '1 KB'],
		[1536, '1.5 KB'],
		[10240, '10 KB'],
		[1048575, '1 MB'],
		[1048576, '1 MB'],
		[1073741824, '1 GB'],
		[1610612736, '1.5 GB'],
		[5368709120, '5 GB'],
		[1099511627776, '1024 GB'],
		[-5, '0 B'],
		[Number.NaN, '0 B'],
		[Number.POSITIVE_INFINITY, '0 B'],
	];
	for (const [input, expected] of cases) {
		assert.equal(formatBytes(input), expected, `formatBytes(${input})`);
	}
});
