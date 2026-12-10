import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { join } from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { emitStaticRouteFormats, parseStaticFormats } from './staticFormats.ts';

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'nebula-static-formats-'));
    mkdirSync(join(root, 'en_US', 'games'), { recursive: true });
    const svg = (route) => `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><body xmlns="http://www.w3.org/1999/xhtml"><a href="./en_US/games/index.svg">Games</a><a href="./favicon.svg">Icon</a></body></foreignObject><script><![CDATA[(function(){var entry="index.svg";var route=/index\.(?:html|svg)$/;})()]]></script></svg>`;
    writeFileSync(join(root, 'index.svg'), svg('root'));
    writeFileSync(join(root, 'en_US', 'games', 'index.svg'), svg('games'));
    return root;
}

test('the supported static format set is explicit and rejects partial typos', () => {
    assert.deepEqual(parseStaticFormats('svgz, svg.gz xml xhtml xsl svg'), ['svgz', 'svg.gz', 'xml', 'xhtml', 'xsl', 'svg']);
    assert.throws(() => parseStaticFormats('svg xmlz'), /Invalid STATIC_FORMATS value: xmlz/);
});

test('each static route emits SVGZ, SVG.GZ, XML, SVG, XHTML, and XSL variants', () => {
    const root = fixture();
    try {
        const result = emitStaticRouteFormats(root);
        assert.equal(result.routes.length, 2);
        assert.equal(result.files.length, 12);
        for (const route of result.routes) {
            const base = join(root, route.slice(0, -'svg'.length));
            const compressed = readFileSync(`${base}svgz`);
            assert.deepEqual(compressed, readFileSync(`${base}svg.gz`));
            const source = gunzipSync(compressed).toString();
            assert.match(source, /index\.svgz/);
            assert.doesNotMatch(source, /blank-screen/);
            for (const format of ['xml', 'svg', 'xhtml', 'xsl']) {
                const output = readFileSync(`${base}${format}`, 'utf8');
                assert.match(output, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
                assert.match(output, new RegExp(`index\\.${format}`));
                assert.doesNotMatch(output, /index\.svgz/);
                assert.doesNotMatch(output, /blank-screen/);
                assert.doesNotMatch(output, /href="\.\/favicon\.(?:svgz|xml|xhtml|xsl)"/);
                const dom = new JSDOM(output, { contentType: 'image/svg+xml' });
                assert.equal(dom.window.document.documentElement.localName, 'svg');
                dom.window.close();
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('partial builds can emit one requested format without deleting other outputs', () => {
    const root = fixture();
    try {
        emitStaticRouteFormats(root, ['xml']);
        assert.ok(readFileSync(join(root, 'index.xml')));
        assert.throws(() => readFileSync(join(root, 'index.svgz')));
        assert.match(readFileSync(join(root, 'index.svg'), 'utf8'), /index\.svg/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('a production static build contains every requested route format', { skip: !process.env.STATIC_DIST }, () => {
    const root = process.env.STATIC_DIST;
    const expectedFormats = parseStaticFormats(process.env.STATIC_EXPECTED_FORMATS || process.env.STATIC_FORMATS);
    const routes = [];
    const visit = (directory) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) visit(path);
            else if (entry.name === 'index.svg') routes.push(path.slice(root.length + 1, -'.svg'.length));
        }
    };
    visit(root);
    assert.equal(routes.length, 27, 'all localized and root SVG routes should have format mirrors');
    for (const route of routes) {
        for (const format of expectedFormats) {
            const output = readFileSync(join(root, `${route}.${format}`));
            assert.ok(output.length > 0, `${route}.${format} is empty`);
            if (format === 'svgz' || format === 'svg.gz') continue;
            const text = output.toString();
            assert.match(text, new RegExp(`index\\.${format}`), `${route}.${format} has no matching route links`);
            const dom = new JSDOM(text, { contentType: 'image/svg+xml' });
            assert.equal(dom.window.document.documentElement.localName, 'svg');
            dom.window.close();
        }
        if (expectedFormats.includes('svgz') && expectedFormats.includes('svg.gz')) {
            assert.deepEqual(
                readFileSync(join(root, `${route}.svgz`)),
                readFileSync(join(root, `${route}.svg.gz`)),
                `${route}.svg.gz must mirror ${route}.svgz byte-for-byte`
            );
        }
    }
});
