import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import compress from '@playform/compress';
import { JSDOM } from 'jsdom';
import ts from 'typescript';
import { nebulaScrub } from './scrub.ts';
import { protectLiterals, scrubBuffer } from './scrub-pure.ts';
import { emitStaticRouteFormats } from './staticFormats.ts';
import {
	buildLocalizedStaticSvg,
	emitLocalizedRouteSvgs,
	rehostStaticHtmlFiles
} from './svgHost.ts';

// node --import tsx --test build/assetIntegrity.test.mjs
// ASSET_DIST=dist node --import tsx --test --test-name-pattern='built distribution' build/assetIntegrity.test.mjs
// Use ASSET_DIST=dist/client to audit an SSR build's separately served client tree.
const ENTRY = 'Loader.ABCDEFGH.js';
const FORMATS = ['svgz', 'svg.gz', 'xml', 'svg', 'xhtml', 'xsl'];
const REPORTED_CHUNKS = {
	values: 'values.QKqhLOkV.js',
	utils: 'utils.CFOrLOnm.js',
	dist: 'dist.BObCJnNn.js'
};

async function filesIn(root, prefix = '') {
	const files = [];
	for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
		const path = prefix ? `${prefix}/${entry.name}` : entry.name;
		if (entry.isDirectory()) files.push(...await filesIn(root, path));
		else if (entry.isFile()) files.push(path);
	}
	return files;
}

function isLocal(specifier) {
	return specifier && !specifier.startsWith('//') && !/^(?:[a-z][\w+.-]*:|[?#])/i.test(specifier);
}

function hasAstroPath(specifier) {
	return /^(?:\.{1,2}\/|\/)*_astro\//.test(specifier);
}

// Parse actual emitted modules, not the implementation of a build helper. In
// addition to ESM edges, Vite's preload tables contain root-relative _astro
// strings which are not ImportDeclarations and would escape an import-only scan.
function moduleReferences(source, file) {
	const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
	const references = [];
	const add = (specifier, kind, rootRelative = false) => {
		if (isLocal(specifier)) references.push({ source: file, specifier, kind, rootRelative });
	};
	const visit = node => {
		if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
			node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
			const specifier = node.moduleSpecifier.text;
			if (/^[./]/.test(specifier)) add(specifier, 'static import/export');
		}
		if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword &&
			node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
			const specifier = node.arguments[0].text;
			if (/^[./]/.test(specifier)) add(specifier, 'dynamic import');
		}
		if (ts.isStringLiteralLike(node) && hasAstroPath(node.text)) {
			add(node.text, 'asset/preload', node.text.startsWith('_astro/'));
		}
		ts.forEachChild(node, visit);
	};
	visit(parsed);
	return references;
}

async function assetGraph(root) {
	const files = await filesIn(root);
	const inventory = new Set(files);
	const references = [];
	const modules = files.filter(file => file.startsWith('_astro/') && /\.(?:m?js|cjs)$/.test(file));
	for (const file of modules) {
		references.push(...moduleReferences(await readFile(join(root, file), 'utf8'), file));
	}
	for (const file of files.filter(file => !/^(?:client|server)\//.test(file) &&
		/(?:^|\/)index\.(?:html|svg|svgz|svg\.gz|xml|xhtml|xsl)$/.test(file))) {
		const bytes = await readFile(join(root, file));
		const source = /\.(?:svgz|gz)$/.test(file) ? gunzipSync(bytes).toString() : bytes.toString();
		let dom;
		try {
			dom = new JSDOM(source, {
				contentType: file.endsWith('.html') ? 'text/html' : 'image/svg+xml'
			});
		} catch (error) {
			assert.fail(`${file}: ${error.message}`);
		}
		try {
			for (const script of dom.window.document.querySelectorAll('script')) {
				const specifier = script.getAttribute('src') || script.getAttribute('href');
				if (isLocal(specifier) && hasAstroPath(specifier)) {
					references.push({ source: file, specifier, kind: 'script' });
				}
				const type = script.getAttribute('type') || '';
				if (!specifier && /^(?:module|(?:text|application)\/(?:java|ecma)script)?$/i.test(type)) {
					references.push(...moduleReferences(script.textContent, file));
				}
			}
			for (const link of dom.window.document.querySelectorAll('link[rel="modulepreload"]')) {
				const specifier = link.getAttribute('href');
				if (isLocal(specifier)) references.push({ source: file, specifier, kind: 'modulepreload' });
			}
		} finally {
			dom.window.close();
		}
	}
	const missing = references.flatMap(reference => {
		const base = `https://assets.invalid/${reference.rootRelative ? '' : reference.source}`;
		const target = decodeURIComponent(new URL(reference.specifier, base).pathname.slice(1));
		// Compare directory entries rather than access(): macOS can otherwise
		// hide case mismatches which become 404s on Linux and CDNs.
		return inventory.has(target) ? [] : [{ ...reference, target }];
	});
	return { modules, references, missing };
}

async function assertAssetGraph(root) {
	const graph = await assetGraph(root);
	assert.ok(graph.modules.length > 0, 'no emitted _astro JavaScript modules were inspected');
	assert.ok(graph.references.length > 0, 'no local asset references were inspected');
	assert.equal(graph.missing.length, 0, graph.missing.map(({ source, specifier, kind, target }) =>
		`${source}: ${kind} ${JSON.stringify(specifier)} -> missing ${target}`).join('\n'));
	return graph;
}

async function fixture(t, chunks = REPORTED_CHUNKS) {
	const root = await mkdtemp(join(tmpdir(), 'nebula-asset-integrity-'));
	t.after(() => rm(root, { recursive: true, force: true }));
	const write = async (file, source) => {
		await mkdir(dirname(join(root, file)), { recursive: true });
		await writeFile(join(root, file), source);
	};
	await write('package.json', '{"type":"module"}');
	await write(`_astro/${chunks.utils}`, 'export function utility(value) { return value * 2; }');
	await write(`_astro/${chunks.values}`, `
		import { utility } from './${chunks.utils}';
		export const value = utility(21);
		export const engine = 'scramjet';
		export const label = 'Epoxy TLS';
	`);
	await write(`_astro/${chunks.dist}`, `
		import { value, engine, label } from './${chunks.values}';
		export const ready = value === 42;
		export { engine, label };
	`);
	await write(`_astro/${ENTRY}`, `
		// A Vite-style entry with static, re-export, lazy and preload edges.
		import { value } from './${chunks.values}';
		export { utility } from './${chunks.utils}';
		export { value };
		export const dependencies = ${JSON.stringify(Object.values(chunks).map(name => `_astro/${name}`))};
		export function load() { return import('./${chunks.dist}'); }
	`);
	const html = `<!doctype html><html><head><link rel="modulepreload" href="/_astro/${chunks.values}"><script type="module" src="/_astro/${ENTRY}"></script></head><body><main>Epoxy TLS</main><a href="/en_US/settings/misc/">Settings</a></body></html>`;
	for (const route of ['en_US', 'en_US/settings/misc', 'jp/settings/misc']) {
		await write(`${route}/index.html`, html);
	}
	await write('index.svg', buildLocalizedStaticSvg(html, 'en_US/index.html', true));
	emitLocalizedRouteSvgs(root);
	rehostStaticHtmlFiles(root);
	return root;
}

async function compressFixture(root) {
	// Run the real post-build compressor on this isolated fixture only. Cache
	// and image work are disabled, so no repository/cache/public files change.
	const integration = compress({
		Path: [root], Cache: false, Logger: 0,
		CSS: false, HTML: true, Image: false, JavaScript: true, SVG: true, JSON: false
	});
	await integration.hooks['astro:build:done']({ dir: pathToFileURL(`${root}/`) });
}

test('display labels remain readable outside asset paths and identifiers', () => {
	const text = 'Libcurl.js, Epoxy TLS, Ultraviolet, Scramjet. (LibCurl) Libcurl! Pulsar; Epoxy.';
	const { guarded, restore } = protectLiterals(text);
	const bytes = Buffer.from(guarded);
	scrubBuffer(bytes, {
		ultraviolet: 'abcdefghijk', scramjet: 'abcdefgh', libcurl: 'abcdefg', epoxy: 'abcde'
	});
	assert.equal(restore(bytes.toString()), text);
});

for (const [name, chunks] of [
	['the reported production hashes', REPORTED_CHUNKS],
	['case-insensitive scrub words in hashes', {
		values: 'values.xbare123.js', utils: 'utils.sCrAm123.js', dist: 'dist.libcurl9.js'
	}],
	['display-label spellings inside hashes', {
		values: 'values.Epoxy123.js', utils: 'utils.Scramjet.js', dist: 'dist.Libcurl_.js'
	}]
]) {
	test(`asset targets survive compression, scrubbing and format emission with ${name}`, async t => {
		const root = await fixture(t, chunks);
		await assertAssetGraph(root);
		await compressFixture(root);
		await assertAssetGraph(root);
		const { vocabulary, replacements } = await nebulaScrub(root, 'asset-integrity-regression');
		assert.ok(replacements > 0, 'fixture must exercise a real vocabulary rewrite');
		emitStaticRouteFormats(root, FORMATS);
		await assertAssetGraph(root);

		// Also use Node's real module loader: a filesystem-only scan must not
		// conceal broken static imports, re-exports or lazy imports at runtime.
		const entry = await import(pathToFileURL(join(root, '_astro', ENTRY)).href);
		assert.equal(entry.value, 42);
		assert.equal(entry.utility(3), 6);
		const lazy = await entry.load();
		assert.equal(lazy.ready, true);
		assert.equal(lazy.engine, vocabulary.scramjet);
		assert.equal(lazy.label, 'Epoxy TLS', 'display labels still remain readable');
		const inventory = new Set(await filesIn(root));
		for (const dependency of entry.dependencies) {
			assert.ok(inventory.has(dependency), `preloaded chunk is absent: ${dependency}`);
		}
	});
}

test('asset audit catches missing lazy and preload-only chunks and exact-case mismatches', async t => {
	const root = await fixture(t);
	await writeFile(join(root, '_astro', ENTRY), `
		export { value } from './${REPORTED_CHUNKS.values}';
		export const load = () => import('./${REPORTED_CHUNKS.dist}');
		export const dependencies = ['_astro/preload.OnlyHash.js'];
		export { utility } from './Utils.CFOrLOnm.js';
	`);
	await rm(join(root, '_astro', REPORTED_CHUNKS.dist));
	const { missing } = await assetGraph(root);
	assert.deepEqual(new Set(missing.map(reference => reference.target)), new Set([
		`_astro/${REPORTED_CHUNKS.dist}`,
		'_astro/preload.OnlyHash.js',
		'_astro/Utils.CFOrLOnm.js'
	]));
	assert.ok(missing.some(reference => reference.kind === 'dynamic import'));
	assert.ok(missing.some(reference => reference.kind === 'asset/preload'));
	assert.ok(missing.some(reference => reference.kind === 'static import/export'));
});

const distribution = process.env.ASSET_DIST || process.env.STATIC_DIST;
test('built distribution contains every local module, preload and route-script target', {
	skip: !distribution
}, async () => {
	await assertAssetGraph(resolve(distribution));
});
