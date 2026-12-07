import assert from 'node:assert/strict';
import test from 'node:test';

const { chooseWispServer, resolveDefaultWisp } =
	await import('./wispDefault.ts').catch(() => ({}));

test('first visits use the configured default on static and server deployments', () => {
	assert.equal(typeof chooseWispServer, 'function');
	assert.equal(chooseWispServer(null), 'default');
});

test('saved WISP choices retain their behavior', () => {
	assert.equal(typeof chooseWispServer, 'function');
	assert.equal(chooseWispServer('custom'), 'custom');
	assert.equal(chooseWispServer('default'), 'default');
	assert.equal(chooseWispServer('generated'), 'generated');
});

test('a reachable core WISP is used without changing the saved selection', async () => {
	const saved = [];
	const probed = [];
	const url = await resolveDefaultWisp(
		'ws://localhost:8080/wisp/',
		async value => {
			probed.push(value);
			return true;
		},
		async () => {
			throw new Error('should not generate');
		},
		choice => saved.push(choice)
	);
	assert.equal(url, 'ws://localhost:8080/wisp/');
	assert.deepEqual(probed, ['ws://localhost:8080/wisp/']);
	assert.deepEqual(saved, []);
});

test('a failed core WISP selects and persists a validated generated server', async () => {
	const saved = [];
	const url = await resolveDefaultWisp(
		'ws://localhost:8080/wisp/',
		async () => false,
		async () => 'wss://generated.example/wisp/',
		choice => saved.push(choice)
	);
	assert.equal(url, 'wss://generated.example/wisp/');
	assert.deepEqual(saved, ['generated']);
});

test('a failed generation leaves the saved choice unchanged', async () => {
	const saved = [];
	await assert.rejects(
		resolveDefaultWisp(
			'ws://localhost:8080/wisp/',
			async () => false,
			async () => {
				throw new Error('no live generated wisp server found');
			},
			choice => saved.push(choice)
		),
		/no live generated wisp server found/
	);
	assert.deepEqual(saved, []);
});
