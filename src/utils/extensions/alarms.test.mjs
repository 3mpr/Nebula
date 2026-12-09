import assert from 'node:assert/strict';
import { test } from 'node:test';

// alarms.ts persists to localStorage under this key (see STORAGE_KEY) and
// mirrors it in memory; seed/inspect that key directly. The fake storage
// must be installed before the module is imported (it loads at init).
const STORAGE_KEY = 'superfission-ext-alarms';
const backing = new Map();
globalThis.localStorage = {
	getItem: (key) => (backing.has(key) ? backing.get(key) : null),
	setItem: (key, value) => void backing.set(key, String(value)),
	removeItem: (key) => void backing.delete(key),
	clear: () => void backing.clear()
};

const { AlarmScheduler, clearAlarmsForExtension, createAlarm, getAlarm, getAllAlarms } =
	await import('./alarms.ts');

function resetStorage() {
	backing.clear();
}

test('a period-only alarm first fires after one period', async () => {
	resetStorage();
	const before = Date.now();
	await createAlarm('ext-a', 'periodic', { periodInMinutes: 2 });
	const after = Date.now();
	const alarm = await getAlarm('ext-a', 'periodic');
	assert.ok(alarm, 'alarm should be stored');
	assert.equal(alarm.name, 'periodic');
	assert.equal(alarm.periodInMinutes, 2);
	assert.ok(
		alarm.scheduledTime >= before + 120000 - 5 && alarm.scheduledTime <= after + 120000 + 5,
		`scheduledTime ${alarm.scheduledTime} should be ~now + 120000 (window ${before}-${after})`
	);
});

test('a tiny period-only alarm is clamped to the 30s minimum', async () => {
	resetStorage();
	const before = Date.now();
	await createAlarm('ext-a', 'tiny', { periodInMinutes: 0.001 });
	const after = Date.now();
	const alarm = await getAlarm('ext-a', 'tiny');
	assert.ok(alarm);
	// 0.001 minutes = 60ms, clamped up to 30000ms = 0.5 minutes, and the
	// first fire is one (clamped) period out, not 60ms out.
	assert.equal(alarm.periodInMinutes, 0.5);
	assert.ok(
		alarm.scheduledTime >= before + 30000 - 5 && alarm.scheduledTime <= after + 30000 + 5,
		`scheduledTime ${alarm.scheduledTime} should be ~now + 30000`
	);
});

test('getAlarm returns undefined for missing alarms', async () => {
	resetStorage();
	assert.equal(await getAlarm('ext-a', 'nope'), undefined);
	await createAlarm('ext-a', 'present', { delayInMinutes: 1 });
	assert.equal(await getAlarm('ext-a', 'absent'), undefined);
	assert.equal(await getAlarm('ext-other', 'present'), undefined);
	assert.ok(await getAlarm('ext-a', 'present'));
});

test('a NaN delayInMinutes does not store a NaN scheduledTime', async () => {
	resetStorage();
	const before = Date.now();
	await createAlarm('ext-a', 'nan-delay', { delayInMinutes: NaN });
	const after = Date.now();
	const alarm = await getAlarm('ext-a', 'nan-delay');
	assert.ok(alarm, 'the alarm is still created, with a finite time');
	assert.ok(Number.isFinite(alarm.scheduledTime), `scheduledTime must be finite, got ${alarm.scheduledTime}`);
	assert.ok(alarm.scheduledTime >= before - 5 && alarm.scheduledTime <= after + 5);

	// A NaN delay falls back to the period when one is also given.
	const before2 = Date.now();
	await createAlarm('ext-a', 'nan-with-period', {
		delayInMinutes: NaN,
		periodInMinutes: 1
	});
	const alarm2 = await getAlarm('ext-a', 'nan-with-period');
	assert.ok(Number.isFinite(alarm2.scheduledTime));
	assert.ok(alarm2.scheduledTime >= before2 + 60000 - 5);

	// An overflowing delay is a no-op create rather than an infinite time.
	await createAlarm('ext-a', 'overflow', { delayInMinutes: 1e308 });
	assert.equal(await getAlarm('ext-a', 'overflow'), undefined);

	// Nothing in the persisted raw value is NaN/Infinity-shaped either.
	const raw = backing.get(STORAGE_KEY) ?? '';
	assert.doesNotMatch(raw, /NaN|Infinity/);
});

test('clearAlarmsForExtension purges only that extension (synchronously)', async () => {
	resetStorage();
	await createAlarm('ext-a', 'a1', { delayInMinutes: 1 });
	await createAlarm('ext-a', 'a2', { periodInMinutes: 1 });
	await createAlarm('ext-b', 'b1', { delayInMinutes: 1 });

	clearAlarmsForExtension('ext-a');

	assert.deepEqual(await getAllAlarms('ext-a'), []);
	assert.equal(await getAlarm('ext-a', 'a1'), undefined);
	assert.equal((await getAllAlarms('ext-b')).length, 1);
	assert.equal((await getAlarm('ext-b', 'b1'))?.name, 'b1');

	const persisted = JSON.parse(backing.get(STORAGE_KEY) ?? '[]');
	assert.ok(persisted.every((entry) => entry.extId !== 'ext-a'));
	assert.equal(persisted.length, 1);

	// Clearing again (or an unknown extension) is a harmless no-op.
	clearAlarmsForExtension('ext-a');
	clearAlarmsForExtension('ext-missing');
	assert.equal((await getAllAlarms('ext-b')).length, 1);
});

test('the scheduler fires an overdue seeded alarm on its immediate tick', async () => {
	resetStorage();
	// Seed persistence exactly as alarms.ts stores it:
	// [{ extId, name, scheduledTime, periodMs? }] under STORAGE_KEY.
	backing.set(
		STORAGE_KEY,
		JSON.stringify([
			{ extId: 'ext-seed', name: 'overdue', scheduledTime: Date.now() - 5000 },
			{ extId: 'ext-seed', name: 'future', scheduledTime: Date.now() + 60000 }
		])
	);

	const fired = [];
	const scheduler = new AlarmScheduler((extId, alarm) => {
		fired.push({ extId, alarm });
	});
	try {
		scheduler.start();
		// start() ticks immediately, so the overdue one-shot has fired by now.
		assert.equal(fired.length, 1);
		assert.equal(fired[0].extId, 'ext-seed');
		assert.equal(fired[0].alarm.name, 'overdue');
		assert.ok(fired[0].alarm.scheduledTime < Date.now() - 4000);
		// The one-shot is consumed; the future alarm remains.
		assert.equal(await getAlarm('ext-seed', 'overdue'), undefined);
		assert.ok(await getAlarm('ext-seed', 'future'));
	} finally {
		scheduler.stop();
	}
});

test('the scheduler reschedules a seeded overdue periodic alarm into the future', async () => {
	resetStorage();
	const past = Date.now() - 120000;
	backing.set(
		STORAGE_KEY,
		JSON.stringify([
			{ extId: 'ext-seed', name: 'periodic', scheduledTime: past, periodMs: 60000 }
		])
	);

	const fired = [];
	const scheduler = new AlarmScheduler((extId, alarm) => {
		fired.push({ extId, alarm });
	});
	try {
		scheduler.start();
		assert.equal(fired.length, 1);
		assert.equal(fired[0].alarm.name, 'periodic');
		assert.equal(fired[0].alarm.periodInMinutes, 1);
		const next = await getAlarm('ext-seed', 'periodic');
		assert.ok(next, 'periodic alarm is rescheduled, not consumed');
		assert.ok(next.scheduledTime > Date.now(), `next fire ${next.scheduledTime} should be in the future`);
		assert.ok(next.scheduledTime <= Date.now() + 60000);
	} finally {
		scheduler.stop();
	}
});
