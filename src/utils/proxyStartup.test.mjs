import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

test('installed controller bundles target the pinned Scramjet runtime', () => {
    const require = createRequire(import.meta.url);
    const packageFor = name => JSON.parse(readFileSync(new URL('../package.json', pathToFileURL(require.resolve(`${name}/path`))), 'utf8'));
    const controller = packageFor('@mercuryworkshop/scramjet-controller');
    const runtime = packageFor('@mercuryworkshop/scramjet');
    const app = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    assert.equal(controller.devDependencies['@mercuryworkshop/scramjet'], runtime.version,
        'the controller must be built for the installed runtime, not just satisfy its wildcard peer dependency');
    assert.equal(app.dependencies['@mercuryworkshop/scramjet-controller'], controller.version);
    assert.equal(app.dependencies['@mercuryworkshop/scramjet'], runtime.version);
    const api = readFileSync(new URL('./controller.api.js', pathToFileURL(require.resolve('@mercuryworkshop/scramjet-controller'))), 'utf8');
    assert.ok(api.includes(runtime.version), 'verify the distributed API bundle, not only package metadata');
});

const loader = readFileSync(new URL('../components/settings/Loader.astro', import.meta.url), 'utf8');
const start = loader.indexOf('const sw = new SW();');
const end = loader.indexOf('window.client = new BareCompatibleClient(transport);', start);
assert.ok(start > 0 && end > start, 'locate the real loader startup, not a duplicate implementation');
const startup = ts.transpile(`(async () => {
${loader.slice(start, end).replaceAll('import("@mercuryworkshop/epoxy-transport")', 'loadTransport("epoxy")')
    .replaceAll('import("@mercuryworkshop/libcurl-transport")', 'loadTransport("libcurl")')}
return { serviceWorker, transportType, transport, wispUrl };
})()`, { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext });

function deferred() {
    let resolve, reject;
    const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

function harness(selection = 'libcurl') {
    const worker = deferred();
    const scripts = deferred();
    const endpoint = deferred();
    const module = deferred();
    const calls = [];
    class Transport {
        constructor(options) { this.options = options; calls.push('construct transport'); }
    }
    const result = vm.runInNewContext(startup, {
        Promise,
        SW: class { constructor() { calls.push('worker'); } getSWInfo() { return worker.promise; } },
        defaultStore: { getVal: async key => { calls.push(`read ${key}`); return key === 'transport' ? selection : 'generated'; } },
        SettingsVals: { proxy: { wispServer: 'wisp', transport: { key: 'transport' } } },
        resolveWispServer: key => { calls.push(`endpoint ${key}`); return endpoint.promise; },
        loadTransport: type => { calls.push(`import ${type}`); return module.promise; },
        // Identity stub: startup must still import only the selected
        // transport; the fallback endpoint is created lazily on failure.
        wrapTransportWithFallback: primary => primary,
        loadProxyScripts: () => { calls.push('scripts'); return scripts.promise; },
    });
    return { worker, scripts, endpoint, module, calls, Transport, result };
}

for (const [selection, expected] of [['epoxy', 'epoxy'], ['libcurl', 'libcurl'], [null, 'libcurl'], ['unknown', 'libcurl']]) {
    test(`startup overlaps independent work and imports only ${expected} for ${selection}`, async () => {
        const h = harness(selection);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(h.calls, ['worker', 'read wisp', 'read transport', 'scripts', 'endpoint generated', `import ${expected}`]);
        h.module.resolve({ default: h.Transport });
        h.endpoint.resolve('wss://example.test/wisp/');
        h.worker.resolve({ serviceWorker: 'owned-worker' });
        let settled = false;
        void h.result.then(() => { settled = true; });
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(settled, false, 'controller creation must still wait for scripts');
        h.scripts.resolve();
        const ready = await h.result;
        assert.equal(ready.serviceWorker, 'owned-worker');
        assert.equal(ready.transportType, selection);
        assert.equal(ready.transport.options.wisp, 'wss://example.test/wisp/');
        assert.equal(h.calls.filter(call => call.startsWith('import ')).length, 1);
    });
}

for (const dependency of ['worker', 'scripts', 'endpoint', 'module']) {
    test(`startup propagates ${dependency} failure without constructing a transport`, async () => {
        const h = harness();
        const checked = assert.rejects(h.result, /startup failed/);
        await new Promise(resolve => setImmediate(resolve));
        h[dependency].reject(new Error('startup failed'));
        await checked;
        assert.equal(h.calls.includes('construct transport'), false);
    });
}
