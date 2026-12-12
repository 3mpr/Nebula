import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { gunzipSync } from 'node:zlib';
import playformCompress from '@playform/compress';
import { JSDOM, VirtualConsole } from 'jsdom';
import ts from 'typescript';
import * as browserData from '../src/utils/browserData.ts';
import { spaceGamesUrl } from '../src/utils/space-origin.ts';
import * as agentTools from '../src/utils/agentTools.ts';
import * as browserLink from '../src/utils/browserLink.ts';
import * as commandPalette from '../src/utils/features/commandPalette.ts';
import * as customSearchEngines from '../src/utils/features/customSearchEngines.ts';
import * as memorySaver from '../src/utils/features/memorySaver.ts';
import * as toolkitNotes from '../src/utils/features/notes.ts';
import * as toolkitCollections from '../src/utils/features/collections.ts';
import * as sessionSnapshots from '../src/utils/features/sessionSnapshots.ts';
import * as oneTab from '../src/utils/features/oneTab.ts';
import * as downloadManager from '../src/utils/features/downloadManager.ts';
import * as firefoxView from '../src/utils/features/firefoxView.ts';
import * as workspaces from '../src/utils/features/workspaces.ts';
import * as containers from '../src/utils/features/containers.ts';
import * as profiles from '../src/utils/features/profiles.ts';
import * as sitePermissions from '../src/utils/features/sitePermissions.ts';
import * as readingProgress from '../src/utils/features/readingProgress.ts';
import * as privacyReport from '../src/utils/features/privacyReport.ts';
import * as autoTranslateRules from '../src/utils/features/autoTranslateRules.ts';
import * as autofillProfiles from '../src/utils/features/autofillProfiles.ts';
import * as mouseGestures from '../src/utils/features/mouseGestures.ts';
import * as tilingLayouts from '../src/utils/features/tilingLayouts.ts';
import * as taskManager from '../src/utils/features/taskManager.ts';
import * as devtools from '../src/utils/features/devtools.ts';
import * as mediaCapture from '../src/utils/extensions/mediaCapture.ts';
import * as nativeMessaging from '../src/utils/extensions/nativeMessaging.ts';
import * as partitionedCookies from '../src/utils/extensions/partitionedCookies.ts';
import * as streamingMedia from '../src/utils/siteCompat/streamingMedia.ts';
import { nebulaScrub } from './scrub.ts';
import { emitStaticRouteFormats, STATIC_FORMATS } from './staticFormats.ts';
import { buildLocalizedStaticSvg, emitLocalizedRouteSvgs, rehostStaticHtmlFiles } from './svgHost.ts';

// node --import tsx --test build/svgControls.test.mjs
// Read the actual integration options without executing the config's imports,
// environment loading or artifact-copy side effect. Exercise its real compressor.
function property(object, name) {
	assert.ok(ts.isObjectLiteralExpression(object), `${name} belongs to an object literal`);
	const member = object.properties.find(node => ts.isPropertyAssignment(node) &&
		(ts.isIdentifier(node.name) || ts.isStringLiteralLike(node.name)) && node.name.text === name);
	assert.ok(member, `production configuration contains ${name}`);
	return member.initializer;
}

function productionCompression() {
	const source = readFileSync(new URL('../astro.config.ts', import.meta.url), 'utf8');
	const parsed = ts.createSourceFile('astro.config.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
	const exported = parsed.statements.find(ts.isExportAssignment)?.expression;
	assert.ok(exported && ts.isCallExpression(exported), 'production config exports defineConfig(...)');
	const integrations = property(exported.arguments[0], 'integrations');
	assert.ok(ts.isArrayLiteralExpression(integrations));
	const compression = integrations.elements.find(node => ts.isCallExpression(node) &&
		ts.isIdentifier(node.expression) && node.expression.text === 'playformCompress');
	assert.ok(compression, 'production build uses the compressor integration');
	const compiled = ts.transpileModule(`(STATIC_BUILD) => (${compression.arguments[0].getText(parsed)});`, {
		compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext }
	}).outputText;
	const options = vm.runInThisContext(compiled, { filename: 'production-svg-compression.js', timeout: 1000 });
	const order = integrations.elements.map(node => ts.isObjectLiteralExpression(node)
		? property(node, 'name').text : node === compression ? '@playform/compress' : 'other');
	return { options, order };
}

const production = productionCompression();
const component = readFileSync(new URL('../src/components/BrowserWorkspace.astro', import.meta.url), 'utf8');
const markup = component.match(/<nebula-browser\b[^>]*>[\s\S]*?<\/nebula-browser>/)?.[0];
assert.ok(markup, 'the regression uses the real workspace light DOM');
// The fixture embeds raw component markup without an Astro compile pass, so
// swap the Logo component for an inline placeholder SVG (the real build
// compiles it; logo artwork itself is covered by the production build).
const fixtureMarkup = markup.replaceAll('<Logo />', '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4h16v16H4z" /></svg>');
const css = component.match(/<style\b[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? '';
const workspace = ts.transpileModule(readFileSync(new URL('../src/utils/browserWorkspace.ts', import.meta.url), 'utf8'), {
	compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
}).outputText;

function html() {
	return `<!doctype html><html><head><title>Browser controls regression</title>
<link id="stylesheet" rel="stylesheet" href="/_astro/workspace.css" data-style>
<style>body[data-theme="light"]{color:#202124;background:#fff}
body[data-theme="dark"]{color:#e8eaed;background:#202124}
@media(prefers-color-scheme:dark){body{color-scheme:dark}}
</style><script type="module" src="/_astro/workspace.js" crossorigin></script></head>
<body class="dark" data-theme="dark">
<nav id="navbar" data-nav aria-label="Main navigation"><a href="/en_US/browser/">Browser</a></nav>
<svg id="controls-icon" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" focusable="false"><defs><clipPath id="controls-clip"><rect width="16" height="16" /></clipPath></defs><path clip-path="url(#controls-clip)" d="M2 8h12M8 2v12" fill="none" stroke="currentColor" /></svg>
${fixtureMarkup}
<script id="bootstrap-payload" type="text/plain">startup-payload</script>
<script>${workspace}\nexports.defineBrowserWorkspace();</script>
</body></html>`;
}

const routes = ['index.svg', 'en_US/browser/index.svg', 'jp/browser/index.svg'];

async function pipeline(svgOption) {
	const root = mkdtempSync(join(tmpdir(), 'nebula-svg-controls-'));
	try {
		for (const locale of ['en_US', 'jp']) {
			mkdirSync(join(root, locale, 'browser'), { recursive: true });
			writeFileSync(join(root, locale, 'browser/index.html'), html());
		}
		writeFileSync(join(root, 'index.svg'), buildLocalizedStaticSvg(html(), 'en_US/browser/index.html', true));
		assert.equal(emitLocalizedRouteSvgs(root).length, 2);
		rehostStaticHtmlFiles(root);
		// Astro externalizes this component's large stylesheet. Inlining it here
		// would make SVGO fail on pseudo-elements and mask its destructive pass.
		mkdirSync(join(root, '_astro'));
		writeFileSync(join(root, '_astro/workspace.css'), css);
		writeFileSync(join(root, '_astro/workspace.js'), 'globalThis.svgControlsModuleLoaded = true;\n');
		// The pipeline also has real JavaScript to compress and a vocabulary token
		// to scrub, so this is not a no-op stand-in for either production stage.
		mkdirSync(join(root, 'scram'));
		writeFileSync(join(root, 'scram/probe.js'), 'globalThis.svgControlsProbe = "scram";\n');
		const sources = new Map(routes.map(route => [route, readFileSync(join(root, route), 'utf8')]));
		const options = production.options(true);
		if (svgOption !== undefined) options.SVG = svgOption;
		const compressor = playformCompress({ ...options, Cache: false, Logger: 0 });
		const dir = pathToFileURL(`${root}/`);
		await compressor.hooks['astro:config:done']({ config: { outDir: dir } });
		await compressor.hooks['astro:build:done']({ dir });
		assert.equal(readFileSync(join(root, '_astro/workspace.css'), 'utf8'), css, 'component theme CSS remains intact');
		const compressed = new Map(routes.map(route => [route, readFileSync(join(root, route), 'utf8')]));
		const scrub = await nebulaScrub(root, 'svg-controls-regression');
		assert.ok(scrub.replacements > 0, 'the real vocabulary scrub ran');
		const formats = emitStaticRouteFormats(root, [...STATIC_FORMATS]);
		assert.equal(formats.files.length, routes.length * STATIC_FORMATS.length);
		return { root, sources, compressed, close: () => rmSync(root, { recursive: true, force: true }) };
	} catch (error) {
		rmSync(root, { recursive: true, force: true });
		throw error;
	}
}

function canonicalRoutes(value, format) {
	const extension = format === 'svg.gz' ? 'svgz' : format;
	return value.replaceAll(`index.${extension}`, 'index.svg')
		.replaceAll(`(?:html|${extension})`, '(?:html|svg)');
}

function documentSnapshot(source, format = 'svg') {
	const dom = new JSDOM(source, { contentType: 'application/xml' });
	try {
		const document = dom.window.document;
		const body = document.querySelector('foreignObject > body');
		assert.ok(body, 'XML contains the XHTML application body');
		assert.equal(body.namespaceURI, 'http://www.w3.org/1999/xhtml');
		assert.equal(document.getElementById('controls-icon').namespaceURI, 'http://www.w3.org/2000/svg');
		assert.equal(document.getElementById('controls-clip').namespaceURI, 'http://www.w3.org/2000/svg');
		const elements = [body, ...body.querySelectorAll('*')].map(element => ({
			name: element.localName,
			namespace: element.namespaceURI,
			attributes: Array.from(element.attributes, attribute =>
				[attribute.name, canonicalRoutes(attribute.value, format)]).sort(([a], [b]) => a.localeCompare(b))
		}));
		return {
			elements,
			styles: Array.from(document.querySelectorAll('style'), element => element.textContent),
			payload: document.getElementById('bootstrap-payload').textContent,
			bootstrap: canonicalRoutes(document.querySelector('svg > script').textContent, format)
		};
	} finally {
		dom.window.close();
	}
}

const settle = async () => { for (let index = 0; index < 40; index++) await Promise.resolve(); };

async function startWorkspace(xml, route) {
	const errors = [];
	const virtualConsole = new VirtualConsole();
	virtualConsole.on('jsdomError', error => errors.push(error));
	const dom = new JSDOM(xml, {
		contentType: 'application/xml', runScripts: 'outside-only', virtualConsole,
		url: `https://cdn.example/gh/owner/repo@revision/dist/${route.replace(/svg$/, 'xml')}`
	});
	const { window } = dom;
	const state = { errors, reads: [], writes: [], frames: [], navigations: [], intervals: new Set() };
	let nextInterval = 0;
	window.setInterval = () => { const id = ++nextInterval; state.intervals.add(id); return id; };
	window.clearInterval = id => state.intervals.delete(id);
	const runtime = {
		frames: state.frames, config: { codec: { decode: decodeURIComponent } },
		async wait() {},
		createFrame(element) {
			const frame = { controller: runtime, element, prefix: '/study/science/', go: url => state.navigations.push(url) };
			state.frames.push(frame);
			return frame;
		}
	};
	const dependencies = {
		'./storage': { defaultStore: {
			async getVal(key) { state.reads.push(key); return null; },
			async setVal(_key, value) { state.writes.push(value); }
		} },
		'./values': {
			SearchEngines: { ddg: 'https://duckduckgo.com/?q=%s' },
			SettingsVals: { proxy: { searchEngine: 'searchEngine' } }
		},
		'./proxyContext-ready': { waitForProxyController: async () => runtime },
		'./tabCapture': { captureTabImage: async () => 'data:image/jpeg;base64,AAAA' },
		'./browserLink': browserLink,
		'./agentTools': agentTools,
		'./space-origin': { spaceGamesUrl },
		'astro:env/client': { SPACE_ORIGIN: '' },
		'./browserData': browserData,
		'./features/commandPalette': commandPalette,
		'./features/customSearchEngines': customSearchEngines,
		'./features/memorySaver': memorySaver,
		'./features/notes': toolkitNotes,
		'./features/collections': toolkitCollections,
		'./features/sessionSnapshots': sessionSnapshots,
		'./features/oneTab': oneTab,
		'./features/downloadManager': downloadManager,
		'./features/firefoxView': firefoxView,
		'./features/workspaces': workspaces,
		'./features/containers': containers,
		'./features/profiles': profiles,
		'./features/sitePermissions': sitePermissions,
		'./features/readingProgress': readingProgress,
		'./features/privacyReport': privacyReport,
		'./features/autoTranslateRules': autoTranslateRules,
		'./features/autofillProfiles': autofillProfiles,
		'./features/mouseGestures': mouseGestures,
		'./features/tilingLayouts': tilingLayouts,
		'./features/taskManager': taskManager,
		'./features/devtools': devtools,
		'./extensions/mediaCapture': mediaCapture,
		'./extensions/nativeMessaging': nativeMessaging,
		'./extensions/partitionedCookies': partitionedCookies,
		'./siteCompat/streamingMedia': streamingMedia
	};
	const context = dom.getInternalVMContext();
	context.Error = Error;
	context.exports = {};
	context.require = name => {
		assert.ok(name in dependencies, `Unexpected workspace dependency ${name}`);
		return dependencies[name];
	};
	try {
		// Execute the final XML's actual SVG bootstrap. It creates the XHTML
		// document facade and defines/starts the real workspace custom element.
		vm.runInContext(window.document.querySelector('svg > script').textContent, context);
		await settle();
		const root = window.document.querySelector('nebula-browser');
		assert.ok(root instanceof window.customElements.get('nebula-browser'), 'XML custom element upgrades');
		return {
			state, window, root,
			query: selector => root.querySelector(selector),
			async click(action) { root.querySelector(`[data-action="${action}"]`).click(); await settle(); },
			close() { root.remove(); window.close(); }
		};
	} catch (error) {
		window.close();
		throw error;
	}
}

test('production preserves executable SVG documents while retaining other compression stages', () => {
	for (const staticBuild of [false, true]) {
		const options = production.options(staticBuild);
		assert.equal(options.SVG, false);
		assert.equal(options.CSS, false);
		for (const type of ['HTML', 'Image', 'JavaScript']) assert.equal(options[type], true, type);
	}
	const stages = ['nebula-svg-bootloader', '@playform/compress', 'nebula-scrub', 'nebula-static-formats'];
	const positions = stages.map(name => production.order.indexOf(name));
	assert.ok(positions.every(position => position >= 0));
	assert.deepEqual(positions, [...positions].sort((a, b) => a - b), 'mirrors are emitted only after compression and scrubbing');
});

test('negative control: default SVG optimization drops XHTML hooks and leaves startup waiting silently', async () => {
	const fixture = await pipeline(true);
	let app;
	try {
		const route = 'en_US/browser/index.svg';
		const source = fixture.sources.get(route);
		assert.match(source, /data-tabs=""/);
		assert.match(source, /data-restore=""[^>]*hidden=""/);
		const xml = readFileSync(join(fixture.root, route.replace(/svg$/, 'xml')), 'utf8');
		const dom = new JSDOM(xml, { contentType: 'application/xml' });
		try {
			for (const hook of ['data-tabs', 'data-restore', 'data-library', 'data-stage']) {
				assert.equal(dom.window.document.querySelector(`[${hook}]`), null, `${hook} was stripped by real SVGO defaults`);
			}
			assert.equal(dom.window.document.querySelector('[hidden]'), null, 'closed-panel visibility was stripped');
		} finally { dom.window.close(); }
		app = await startWorkspace(xml, route);
		assert.deepEqual(app.state.reads, ['browserWorkspace']);
		assert.equal(app.root.querySelectorAll('[role="tab"]').length, 0, 'startup never finds its required hooks');
		assert.equal(app.state.intervals.size, 0);
		assert.deepEqual(app.state.errors, [], 'a silent startup failure is not a successful launch');
	} finally { app?.close(); fixture.close(); }
});

test('production pipeline keeps every DOM attribute, theme, icon and bootstrap through all final formats', async t => {
	const fixture = await pipeline();
	try {
		for (const route of routes) {
			await t.test(route, async () => {
				const source = fixture.sources.get(route);
				assert.equal(fixture.compressed.get(route), source, 'the real compressor leaves app SVGs byte-for-byte intact');
				const expected = documentSnapshot(source);
				for (const format of STATIC_FORMATS) {
					const bytes = readFileSync(join(fixture.root, route.replace(/svg$/, format)));
					const output = (format === 'svgz' || format === 'svg.gz' ? gunzipSync(bytes) : bytes).toString();
					assert.deepEqual(documentSnapshot(output, format), expected,
						`${route} -> ${format} preserves all data hooks, hidden, IDs, ARIA, namespaces, styles and scripts`);
				}
				const xml = readFileSync(join(fixture.root, route.replace(/svg$/, 'xml')), 'utf8');
				const app = await startWorkspace(xml, route);
				try {
					assert.deepEqual(app.state.errors, []);
					assert.deepEqual(app.state.reads, ['browserWorkspace']);
					assert.deepEqual(app.state.navigations, []);
					assert.deepEqual(app.state.writes, []);
					assert.equal(app.state.intervals.size, 1);
					assert.equal(app.root.querySelectorAll('[role="tab"]').length, 1, 'workspace actually starts');
					assert.equal(app.query('[data-restore]').hidden, true);
					assert.equal(app.query('[data-library]').hidden, true);
					assert.ok(app.window.document.getElementById('navbar'));
					assert.ok(app.window.document.getElementById('workspace-stage'));
					const module = app.window.document.querySelector('script[type="module"]');
					assert.ok(module.hasAttribute('crossorigin'), 'generated module bootstrap keeps its attributes');
					assert.equal(new URL(module.src).href, 'https://cdn.example/gh/owner/repo@revision/dist/_astro/workspace.js');
					await app.click('new-tab');
					assert.equal(app.root.querySelectorAll('[role="tab"]').length, 2, 'delegated controls work after XML loading');
					app.query('[data-address]').value = 'https://working.example/';
					app.query('[data-address-form]').dispatchEvent(new app.window.Event('submit', { bubbles: true, cancelable: true }));
					await settle();
					assert.deepEqual(app.state.navigations, ['https://working.example/']);
					assert.equal(app.query('iframe').namespaceURI, 'http://www.w3.org/1999/xhtml');
					assert.equal(app.query('[data-empty]').hidden, true);
					await app.click('bookmarks');
					assert.equal(app.query('[data-library]').hidden, false);
					assert.equal(app.query('[data-action="bookmarks"]').getAttribute('aria-expanded'), 'true');
					await app.click('close-library');
					assert.equal(app.query('[data-library]').hidden, true);
					assert.deepEqual(app.state.errors, []);
				} finally { app.close(); }
			});
		}
	} finally { fixture.close(); }
});
