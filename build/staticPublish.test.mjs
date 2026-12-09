import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

// Exercise the workflow's actual shell blocks without a build, dependency
// install, or commit/push. All filesystem/staging fixtures live outside the repo.
const workflow = await readFile(new URL('../.github/workflows/static-build.yml', import.meta.url), 'utf8');

function step(name) {
	const header = `      - name: ${name}\n`;
	const start = workflow.indexOf(header);
	assert.notEqual(start, -1, `missing workflow step: ${name}`);
	const end = workflow.indexOf('\n      - name:', start + header.length);
	return workflow.slice(start, end === -1 ? undefined : end);
}

function script(name) {
	const block = step(name).split('        run: |\n')[1];
	assert.ok(block, `missing shell block: ${name}`);
	return block.split('\n').map(line => {
		if (!line) return '';
		assert.ok(line.startsWith('          '), `unexpected shell indentation: ${line}`);
		return line.slice(10);
	}).join('\n');
}

function run(command, args, cwd, env = {}) {
	return spawnSync(command, args, {
		cwd,
		env: { ...process.env, ...env },
		encoding: 'utf8'
	});
}

function succeeds(result) {
	assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

async function write(root, file, contents = 'fixture\n') {
	await mkdir(dirname(join(root, file)), { recursive: true });
	await writeFile(join(root, file), contents);
}

async function fixture(t) {
	const root = await mkdtemp(join(tmpdir(), 'nebula-static-publish-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const checkout = join(root, 'checkout');
	const runnerTemp = join(root, 'runner');
	const artifact = join(runnerTemp, 'nebula-static');
	await mkdir(checkout);
	await mkdir(artifact, { recursive: true });
	await write(checkout, 'source/keep.txt', 'user source\n');
	await write(checkout, 'dist/_astro/BrowserWorkspace.e1CYdppt.js', 'old entry\n');
	await write(checkout, 'dist/client/_astro/stale.js', 'old SSR client\n');
	await write(checkout, 'dist/removed-route/index.html', 'old route\n');
	await write(checkout, 'dist/index.html', 'old root\n');
	return { root, checkout, runnerTemp, artifact };
}

async function validArtifact(artifact) {
	for (const file of ['index.html', 'index.svg', 'en_US/browser/index.html', 'jp/browser/index.html']) {
		await write(artifact, file, `new ${file}\n`);
	}
	await write(artifact, '_astro/BrowserWorkspace.current.js', 'new entry\n');
	await write(artifact, '.generated-marker', 'hidden generated file\n');
}

async function inventory(root, prefix = '') {
	const files = [];
	for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
		const path = join(prefix, entry.name);
		if (entry.isDirectory()) files.push(...await inventory(root, path));
		else files.push(path);
	}
	return files.sort();
}

const replace = script('Validate and replace generated dist directory');
const checkCurrent = script('Check artifact is still current');
const commit = script('Commit generated dist directory');

test('publication downloads separately, serializes writers, and stages only generated dist', () => {
	assert.match(step('Upload static site artifact'), /include-hidden-files: true/);
	assert.match(step('Download built static site'), /path: \$\{\{ runner\.temp \}\}\/nebula-static/);
	assert.match(step('Checkout built revision'), /ref: \$\{\{ github\.sha \}\}/);
	assert.match(workflow, /concurrency:\n      group: static-dist-\$\{\{ github\.ref \}\}\n      cancel-in-progress: false/);
	for (const name of ['Download built static site', 'Validate and replace generated dist directory', 'Commit generated dist directory']) {
		assert.match(step(name), /if: steps\.current\.outputs\.publish == 'true'/);
	}
	assert.match(script('Build all static formats'), /rm -rf -- dist\n/);
	assert.match(commit, /git add --force --all -- dist\n/);
	assert.match(commit, /git push origin HEAD:main\s*$/);
	assert.doesNotMatch(commit, /git (?:push[^\n]*--force|rebase|reset)/);
	assert.match(workflow, /run: node --test build\/staticPublish\.test\.mjs/);
	assert.equal(workflow.match(/- 'pnpm-workspace\.yaml'/g)?.length, 1);
});

test('every main push can replace a stale run and manual main builds can repair publication', () => {
	const push = workflow.split('  push:\n')[1].split('  pull_request:\n')[0];
	assert.match(push, /branches:\n      - main/);
	assert.doesNotMatch(push, /^    paths(?:-ignore)?:/m);
	assert.match(workflow, /^    if: \(github\.event_name == 'push' \|\| github\.event_name == 'workflow_dispatch'\) && github\.ref == 'refs\/heads\/main'$/m);
	assert.match(commit, /git commit -m "chore: update generated static dist \[skip ci\]"/);
});

test('artifact sync deletes old hashes, SSR client trees and removed routes without touching source', async t => {
	const { checkout, runnerTemp, artifact } = await fixture(t);
	await validArtifact(artifact);
	// Equal-size/timestamp files must not retain old bytes after synchronization.
	await write(checkout, 'dist/same-size.js', 'old bytes\n');
	await write(artifact, 'same-size.js', 'new bytes\n');
	const timestamp = new Date('2026-01-01T00:00:00Z');
	await utimes(join(checkout, 'dist/same-size.js'), timestamp, timestamp);
	await utimes(join(artifact, 'same-size.js'), timestamp, timestamp);
	succeeds(run('git', ['init', '--quiet'], checkout));
	succeeds(run('git', ['add', '--force', '--all', '--', 'dist'], checkout));
	succeeds(run('bash', ['-e', '-o', 'pipefail', '-c', replace], checkout, { RUNNER_TEMP: runnerTemp }));
	assert.deepEqual(await inventory(join(checkout, 'dist')), await inventory(artifact));
	assert.equal(await readFile(join(checkout, 'dist/same-size.js'), 'utf8'), 'new bytes\n');
	assert.equal(await readFile(join(checkout, 'source/keep.txt'), 'utf8'), 'user source\n');
	// Use the exact staging command, but never execute the workflow's commit/push.
	const stage = commit.split('\n').find(line => line.startsWith('git add '));
	succeeds(run('bash', ['-e', '-c', stage], checkout));
	const staged = run('git', ['ls-files', '--cached'], checkout);
	succeeds(staged);
	assert.deepEqual(staged.stdout.trim().split('\n').sort(), (await inventory(artifact)).map(file => `dist/${file}`));
});

for (const invalid of ['empty', 'missing route', 'missing JavaScript', 'client', 'server', 'dist', 'symlink']) {
	test(`rejects ${invalid} artifact before modifying the existing dist`, async t => {
		const { root, checkout, runnerTemp, artifact } = await fixture(t);
		if (invalid !== 'empty') await validArtifact(artifact);
		if (invalid === 'missing route') await rm(join(artifact, 'jp/browser/index.html'));
		if (invalid === 'missing JavaScript') await rm(join(artifact, '_astro'), { recursive: true });
		if (['client', 'server', 'dist'].includes(invalid)) await write(artifact, `${invalid}/stale.js`);
		if (invalid === 'symlink') {
			await write(root, 'outside.txt');
			await symlink(join(root, 'outside.txt'), join(artifact, 'outside-link'));
		}
		const before = await inventory(join(checkout, 'dist'));
		const result = run('bash', ['-e', '-o', 'pipefail', '-c', replace], checkout, { RUNNER_TEMP: runnerTemp });
		assert.notEqual(result.status, 0);
		assert.match(result.stdout, /::error::/);
		assert.deepEqual(await inventory(join(checkout, 'dist')), before);
		assert.equal(await readFile(join(checkout, 'dist/index.html'), 'utf8'), 'old root\n');
	});
}

test('refuses a symlink dist target without changing files outside generated output', async t => {
	const { root, checkout, runnerTemp, artifact } = await fixture(t);
	await validArtifact(artifact);
	await rename(join(checkout, 'dist'), join(root, 'outside-dist'));
	await symlink(join(root, 'outside-dist'), join(checkout, 'dist'));
	const result = run('bash', ['-e', '-o', 'pipefail', '-c', replace], checkout, { RUNNER_TEMP: runnerTemp });
	assert.notEqual(result.status, 0);
	assert.match(result.stdout, /Refusing to replace a non-directory dist target/);
	assert.equal(await readFile(join(root, 'outside-dist/index.html'), 'utf8'), 'old root\n');
});

// A shell function models remote refs without network access or any commits.
// Unexpected commands fail, so stale runs cannot accidentally reach staging/push.
const fakeGit = `
git() {
  case "$*" in
    'fetch --no-tags origin main') return 0 ;;
    'rev-parse HEAD') printf '%s\\n' "$TEST_HEAD_SHA" ;;
    'rev-parse refs/remotes/origin/main') printf '%s\\n' "$TEST_MAIN_SHA" ;;
    *) echo "unexpected git command: $*" >&2; return 99 ;;
  esac
}
`;

for (const [name, head, main, expected, status] of [
	['current artifact', 'built', 'built', 'publish=true\n', 0],
	['outdated artifact', 'built', 'newer', 'publish=false\n', 0],
	['rewritten main', 'built', 'unrelated', 'publish=false\n', 0],
	['wrong checkout', 'wrong', 'built', '', 1]
]) {
	test(`freshness guard handles ${name}`, async t => {
		const { root, checkout } = await fixture(t);
		const output = join(root, 'github-output');
		await writeFile(output, '');
		const result = run('bash', ['-e', '-o', 'pipefail', '-c', fakeGit + checkCurrent], checkout, {
			GITHUB_SHA: 'built', GITHUB_OUTPUT: output, TEST_HEAD_SHA: head, TEST_MAIN_SHA: main
		});
		assert.equal(result.status, status, `${result.stdout}\n${result.stderr}`);
		assert.equal(await readFile(output, 'utf8'), expected);
	});
}

test('a main update during download is rejected again before staging or committing', async t => {
	const { checkout } = await fixture(t);
	const result = run('bash', ['-e', '-o', 'pipefail', '-c', fakeGit + commit], checkout, {
		GITHUB_SHA: 'built', TEST_MAIN_SHA: 'newer'
	});
	succeeds(result);
	assert.match(result.stdout, /skipping publication/);
});
