import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

// node --test build/modulePreload.test.mjs
// Resolve the Vite/minifier versions actually used by Astro, including pnpm's
// isolated dependencies. Do not load astro.config.ts and its artifact-copy hook.
const requireFromAstro = createRequire(import.meta.resolve('astro'));
const vitePath = requireFromAstro.resolve('vite');
const { build } = await import(pathToFileURL(vitePath).href);
const { minify } = await import(pathToFileURL(createRequire(vitePath).resolve('terser')).href);

function property(object, name) {
	assert.ok(ts.isObjectLiteralExpression(object), `${name} must belong to an object literal`);
	const member = object.properties.find(node => ts.isPropertyAssignment(node) &&
		(ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === name);
	assert.ok(member, `production configuration contains ${name}`);
	return member.initializer;
}

function readProductionExperimentalOptions() {
	const source = readFileSync(new URL('../astro.config.ts', import.meta.url), 'utf8');
	const parsed = ts.createSourceFile('astro.config.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const exported = parsed.statements.find(ts.isExportAssignment)?.expression;
	assert.ok(exported && ts.isCallExpression(exported), 'production config exports defineConfig(...)');
	const expression = property(property(exported.arguments[0], 'vite'), 'experimental');
	// Evaluate only the actual conditional expression with an explicit build
	// mode. Config imports, environment loading and build hooks never execute.
	const compiled = ts.transpileModule(`(STATIC_BUILD) => (${expression.getText(parsed)});`, {
		compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext }
	}).outputText;
	return vm.runInThisContext(compiled, { filename: 'production-preload-options.js', timeout: 1000 });
}

const productionOptions = readProductionExperimentalOptions();
const id = name => `\0preload-fixture:${name}`;
const sources = new Map([
	[id('Loader'), `
		import { value } from 'preload-fixture:values';
		globalThis.preloadFixtureInitial = value;
		globalThis.preloadFixtureLoad = () => import('preload-fixture:dist');
	`],
	[id('dist'), `import { value } from 'preload-fixture:values'; export default value;`],
	[id('values'), `
		import { twice } from 'preload-fixture:utils';
		export const value = twice(globalThis.preloadFixtureInput ?? 21);
	`],
	[id('utils'), 'export function twice(value) { return value * 2; }']
]);

async function buildFixture(experimental) {
	const result = await build({
		configFile: false,
		envFile: false,
		root: fileURLToPath(new URL('../', import.meta.url)),
		publicDir: false,
		base: '/',
		logLevel: 'silent',
		experimental,
		plugins: [{
			name: 'module-preload-regression-fixture',
			resolveId(specifier) {
				if (specifier.startsWith('preload-fixture:')) return `\0${specifier}`;
			},
			load(moduleId) {
				return sources.get(moduleId);
			}
		}],
		build: {
			write: false,
			emptyOutDir: false,
			copyPublicDir: false,
			target: 'esnext',
			minify: false,
			modulePreload: { polyfill: false },
			rolldownOptions: {
				input: { Loader: 'preload-fixture:Loader', values: 'preload-fixture:values', utils: 'preload-fixture:utils' },
				preserveEntrySignatures: 'exports-only',
				output: {
					entryFileNames: '_astro/[name].[hash].js',
					chunkFileNames: '_astro/[name].[hash].js'
				}
			}
		}
	});
	// Minify the real generated helper, not a hand-written substitute. Calling
	// Terser directly avoids spawning workers with the test runner's loaders.
	const chunks = await Promise.all(result.output.filter(file => file.type === 'chunk').map(async chunk => ({
		fileName: chunk.fileName,
		facadeModuleId: chunk.facadeModuleId,
		code: (await minify(chunk.code, { module: true })).code
	})));
	const fileFor = name => {
		const chunk = chunks.find(file => file.facadeModuleId === id(name));
		assert.ok(chunk, `fixture emits a separate ${name} chunk`);
		return chunk.fileName;
	};
	return {
		chunks,
		entryFile: fileFor('Loader'),
		dependencyFiles: ['dist', 'values', 'utils'].map(fileFor)
	};
}

// Serialized into a VM-enabled child process below. Its module loader can only
// load emitted fixture chunks: it performs no network requests or disk writes.
async function executeGeneratedModules({ fixture, root, documentUrl, importMetaResolve }) {
	const emitted = new Map(fixture.chunks.map(chunk => [new URL(chunk.fileName, root).href, chunk.code]));
	const links = [];
	const context = vm.createContext({
		URL,
		Event,
		document: {
			baseURI: documentUrl,
			querySelector() { return null; },
			getElementsByTagName(name) { return name === 'link' ? links : []; },
			createElement(name) {
				if (name !== 'link') throw new Error(`Unexpected generated element: ${name}`);
				let href = '';
				return {
					relList: { supports: value => value === 'modulepreload' },
					get href() { return href; },
					set href(value) { href = new URL(value, documentUrl).href; },
					setAttribute(name, value) { this[name] = value; }
				};
			},
			head: {
				appendChild(link) {
					link.isConnected = true;
					links.push(link);
					return link;
				}
			}
		},
		window: { dispatchEvent() { return true; } }
	});
	const cache = new Map();
	const link = (specifier, importer) => getModule(new URL(specifier, importer.identifier).href);
	function getModule(url) {
		if (cache.has(url)) return cache.get(url);
		if (!emitted.has(url)) throw new Error(`Generated import targets an absent module: ${url}`);
		const module = new vm.SourceTextModule(emitted.get(url), {
			context,
			identifier: url,
			initializeImportMeta(meta) {
				meta.url = url;
				if (importMetaResolve) meta.resolve = specifier => new URL(specifier, url).href;
			},
			async importModuleDynamically(specifier, importer) {
				const dependency = link(specifier, importer);
				if (dependency.status === 'unlinked') await dependency.link(link);
				if (dependency.status === 'linked') await dependency.evaluate();
				return dependency;
			}
		});
		cache.set(url, module);
		return module;
	}
	const entry = getModule(new URL(fixture.entryFile, root).href);
	await entry.link(link);
	await entry.evaluate();
	const lazy = await context.preloadFixtureLoad();
	return {
		initialValue: context.preloadFixtureInitial,
		lazyValue: lazy.default,
		preloads: links.map(link => ({ href: link.href, rel: link.rel, as: link.as }))
	};
}

function executeScenarios(scenarios) {
	// SourceTextModule still needs this flag on supported Node versions. Isolate
	// it here so normal node --test / node --import tsx --test commands work.
	const child = spawnSync(process.execPath, ['--experimental-vm-modules', '--input-type=module', '--eval', `
		import { readFileSync } from 'node:fs';
		import vm from 'node:vm';
		const execute = ${executeGeneratedModules.toString()};
		const results = [];
		for (const scenario of JSON.parse(readFileSync(0, 'utf8'))) results.push(await execute(scenario));
		process.stdout.write(JSON.stringify(results));
	`], {
		input: JSON.stringify(scenarios),
		encoding: 'utf8',
		timeout: 20_000,
		maxBuffer: 1024 * 1024
	});
	assert.ifError(child.error);
	assert.equal(child.status, 0, child.stderr);
	return JSON.parse(child.stdout);
}

const locations = [
	{
		name: 'origin root',
		root: 'https://assets.invalid/',
		documentUrl: 'https://assets.invalid/en_US/settings/misc/index.html'
	},
	{
		name: 'nested package',
		root: 'https://assets.invalid/apps/nebula/',
		documentUrl: 'https://assets.invalid/apps/nebula/jp/settings/misc/index.svg'
	},
	{
		name: 'jsDelivr package with a separate document origin',
		root: 'https://cdn.jsdelivr.net/gh/owner/repo@revision/dist/',
		documentUrl: 'https://shell.invalid/embed/index.svg'
	}
];

test('production URL hook applies only to static client JavaScript assets', () => {
	assert.equal(productionOptions(false), undefined, 'server options retain Vite defaults');
	const { renderBuiltUrl } = productionOptions(true);
	assert.equal(typeof renderBuiltUrl, 'function');
	assert.deepEqual(renderBuiltUrl('_astro/lazy.js', {
		hostType: 'js', type: 'asset', ssr: false
	}), { relative: true });
	for (const context of [
		{ hostType: 'html', type: 'asset', ssr: false },
		{ hostType: 'css', type: 'asset', ssr: false },
		{ hostType: 'js', type: 'public', ssr: false },
		{ hostType: 'js', type: 'asset', ssr: true }
	]) {
		assert.equal(renderBuiltUrl('_astro/lazy.js', context), undefined,
			`leave unrelated URL handling unchanged: ${JSON.stringify(context)}`);
	}
});

test('real minified Vite preloads resolve to emitted chunks after package rehosting', async t => {
	const fixtures = Object.fromEntries(await Promise.all([
		['default', undefined], ['server', productionOptions(false)], ['static', productionOptions(true)]
	].map(async ([mode, options]) => [mode, await buildFixture(options)])));
	const scenarios = Object.entries(fixtures).flatMap(([mode, fixture]) => locations.flatMap(location =>
		[false, true].map(importMetaResolve => ({ mode, fixture, ...location, importMetaResolve }))));
	const results = executeScenarios(scenarios);
	for (const [index, scenario] of scenarios.entries()) {
		const { mode, fixture, name, root, importMetaResolve } = scenario;
		const result = results[index];
		await t.test(`${mode}: ${name}; import.meta.resolve ${importMetaResolve ? 'available' : 'fallback'}`, () => {
			assert.equal(result.initialValue, 42, 'static imports execute');
			assert.equal(result.lazyValue, 42, 'the actual dynamic import executes');
			assert.equal(result.preloads.length, 3, 'preload the dynamic chunk and both shared dependencies');
			for (const preload of result.preloads) {
				assert.equal(preload.rel, 'modulepreload');
				assert.equal(preload.as, 'script');
			}
			const actual = new Set(result.preloads.map(link => link.href));
			assert.equal(actual.size, 3, 'all three dependency targets are distinct');
			const emitted = new Set(fixture.chunks.map(chunk => new URL(chunk.fileName, root).href));
			const originRoot = new URL('/', root).href;
			const expectedBase = mode === 'static' ? root : originRoot;
			assert.deepEqual(actual, new Set(fixture.dependencyFiles.map(file => new URL(file, expectedBase).href)));
			if (mode === 'static' || root === originRoot) {
				for (const url of actual) assert.ok(emitted.has(url), `preload targets an emitted chunk: ${url}`);
			} else {
				// Negative control: the default helper reproduces the exact failure
				// mode, and server builds intentionally retain that base behavior.
				for (const url of actual) assert.ok(!emitted.has(url), `baseline escapes the package: ${url}`);
			}
		});
	}
});
