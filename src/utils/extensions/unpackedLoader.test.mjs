import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ExtensionError } from './errors.ts';
import { findMissingExtensionFiles, readUnpackedFiles } from './unpackedLoader.ts';

const MANIFEST = JSON.stringify({
	manifest_version: 3,
	name: 'Fixture',
	version: '1.0.0',
	background: { service_worker: 'sw.js' }
});

function fakeFile(relPath, content = 'x') {
	const name = relPath.split('/').pop() || relPath;
	const file = new File([content], name);
	Object.defineProperty(file, 'webkitRelativePath', { value: relPath });
	return file;
}

function assertThrowsCode(promise, code, messagePattern) {
	return assert.rejects(promise, (error) => {
		assert.ok(error instanceof ExtensionError, `expected ExtensionError, got ${error}`);
		assert.equal(error.code, code);
		if (messagePattern) assert.match(error.message, messagePattern);
		return true;
	});
}

test('a nested folder with a root .DS_Store and an outside README keeps only the extension files', async () => {
	const files = await readUnpackedFiles([
		fakeFile('myext/manifest.json', MANIFEST),
		fakeFile('myext/bg.js', 'console.log(1)'),
		fakeFile('myext/.DS_Store', 'junk-bytes'),
		fakeFile('README.md', 'outside the extension root')
	]);
	assert.deepEqual([...files.keys()].sort(), ['bg.js', 'manifest.json']);
	assert.equal(await files.get('bg.js').text(), 'console.log(1)');
});

test('a capitalized Manifest.json at the root is found and renamed to manifest.json', async () => {
	const atRoot = await readUnpackedFiles([
		fakeFile('Manifest.json', MANIFEST),
		fakeFile('bg.js', 'x')
	]);
	assert.deepEqual([...atRoot.keys()].sort(), ['bg.js', 'manifest.json']);
	assert.equal(await atRoot.get('manifest.json').text(), MANIFEST);

	const nested = await readUnpackedFiles([
		fakeFile('myext/MANIFEST.JSON', MANIFEST),
		fakeFile('myext/bg.js', 'x')
	]);
	assert.deepEqual([...nested.keys()].sort(), ['bg.js', 'manifest.json']);
});

test('.git contents are ignored and do not count toward the file cap', async () => {
	const files = [fakeFile('myext/manifest.json', MANIFEST), fakeFile('myext/bg.js', 'x')];
	// More than the 500-file cap, all inside .git: ignored before counting.
	for (let i = 0; i < 505; i += 1) {
		files.push(fakeFile(`myext/.git/objects/${i}`, 'blob'));
	}
	files.push(fakeFile('myext/.git/config', '[core]'));
	const result = await readUnpackedFiles(files);
	assert.deepEqual([...result.keys()].sort(), ['bg.js', 'manifest.json']);
});

test("source: 'folder' with all-empty relativePaths throws the folder-paths error", async () => {
	// Files-picker style File objects (no webkitRelativePath) lose all
	// folder structure, so a folder pick that reports none is rejected.
	const files = [new File([MANIFEST], 'manifest.json'), new File(['x'], 'bg.js')];
	await assertThrowsCode(
		readUnpackedFiles(files, { source: 'folder' }),
		'invalid-manifest',
		/did not provide folder paths/
	);
});

test("the same basenames load fine from a files pick, and duplicate basenames are rejected", async () => {
	const files = await readUnpackedFiles(
		[new File([MANIFEST], 'manifest.json'), new File(['x'], 'bg.js')],
		{ source: 'files' }
	);
	assert.deepEqual([...files.keys()].sort(), ['bg.js', 'manifest.json']);

	// Two different files sharing a basename collide in a files pick.
	await assertThrowsCode(
		readUnpackedFiles([
			new File([MANIFEST], 'manifest.json'),
			new File(['one'], 'bg.js'),
			new File(['two'], 'bg.js')
		]),
		'invalid-manifest',
		/Duplicate extension file path "bg\.js"/
	);
});

test('a zero-byte manifest is rejected', async () => {
	await assertThrowsCode(
		readUnpackedFiles([
			fakeFile('myext/manifest.json', ''),
			fakeFile('myext/bg.js', 'x')
		]),
		'invalid-manifest',
		/manifest\.json is empty/
	);
});

test('a missing manifest is missing-manifest', async () => {
	await assertThrowsCode(
		readUnpackedFiles([fakeFile('myext/bg.js', 'x')]),
		'missing-manifest',
		/No manifest\.json found/
	);
});

test('findMissingExtensionFiles reports a missing content script and service_worker', () => {
	const manifest = {
		background: { service_worker: 'missing-sw.js' },
		content_scripts: [
			{ matches: ['https://example.com/*'], js: ['present.js', 'missing.js'], css: ['ok.css'] }
		],
		action: { default_popup: 'popup.html' }
	};
	const files = new Map([
		['present.js', new Blob(['x'])],
		['ok.css', new Blob(['x'])],
		['popup.html', new Blob(['x'])]
	]);
	const missing = findMissingExtensionFiles(files, manifest);
	assert.deepEqual(missing, [
		{ field: 'background.service_worker', path: 'missing-sw.js' },
		{ field: 'content_scripts[0].js[1]', path: 'missing.js' }
	]);
});

test('findMissingExtensionFiles passes when every referenced file is present', () => {
	const manifest = {
		background: { service_worker: 'sw.js' },
		content_scripts: [
			{ matches: ['https://example.com/*'], js: ['content.js'], css: ['content.css'] }
		],
		action: { default_popup: 'popup.html' },
		options_page: 'options.html'
	};
	const files = new Map(
		['sw.js', 'content.js', 'content.css', 'popup.html', 'options.html'].map((key) => [
			key,
			new Blob(['x'])
		])
	);
	assert.deepEqual(findMissingExtensionFiles(files, manifest), []);
	// A unique case-insensitive match also counts as present.
	const cased = new Map([['SW.JS', new Blob(['x'])]]);
	assert.deepEqual(
		findMissingExtensionFiles(cased, { background: { service_worker: 'sw.js' } }),
		[]
	);
});

test('a parent-folder pick roots at the folder containing manifest.json', async () => {
	const files = await readUnpackedFiles(
		[
			fakeFile('parent/myext/manifest.json', MANIFEST),
			fakeFile('parent/myext/bg.js', 'x'),
			fakeFile('parent/README.md', 'parent readme')
		],
		{ source: 'folder' }
	);
	assert.deepEqual([...files.keys()].sort(), ['bg.js', 'manifest.json']);
	assert.equal(await files.get('manifest.json').text(), MANIFEST);
});
