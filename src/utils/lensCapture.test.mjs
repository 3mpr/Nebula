import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
	LENS_PRESETS,
	buildLensPrompt,
	extractSelectionContext,
	findLensElementAtPoint,
} from './tabCapture.ts';

function rectOf(left, top, width, height) {
	return {
		left,
		top,
		width,
		height,
		right: left + width,
		bottom: top + height,
		x: left,
		y: top,
		toJSON() {
			return this;
		},
	};
}

test('buildLensPrompt combines user prompt, page metadata, extracted text, and image alt labels', () => {
	const result = buildLensPrompt(LENS_PRESETS.solve.prompt, {
		extractedText: 'Solve 2x + 5 = 13',
		imageAlts: ['Algebra diagram'],
		pageTitle: 'Practice Problems',
		pageUrl: 'https://math.example/lesson/1',
	});
	assert.match(result, /Solve or answer/i);
	assert.match(result, /Page: Practice Problems \(math\.example\)/);
	assert.match(result, /Solve 2x \+ 5 = 13/);
	assert.match(result, /Selected image labels: Algebra diagram/);

	// Long extracted text is bounded cleanly.
	const bounded = buildLensPrompt('', { extractedText: 'a'.repeat(5000) });
	assert.match(bounded, /^What is shown in this selection\?/);
	assert.ok(bounded.length < 2200, 'extracted text must be bounded');
});

test('extractSelectionContext captures only visible text and image labels inside the dragged box', () => {
	const dom = new JSDOM(`<!doctype html><html><body>
		<h1 id="inside">Quadratic Formula</h1>
		<p id="outside">Unrelated footer paragraph far away</p>
		<p id="hidden" style="display:none">Hidden secret text</p>
		<script>const ignored = "script text";</script>
		<img id="chart" alt="Parabola graph y = x^2" />
		<img id="other" alt="Sidebar banner" />
	</body></html>`);
	const { document } = dom.window;

	const boxes = new Map([
		[document.getElementById('inside'), rectOf(20, 20, 200, 32)],
		[document.getElementById('outside'), rectOf(20, 420, 260, 24)],
		[document.getElementById('hidden'), rectOf(20, 60, 150, 20)],
		[document.getElementById('chart'), rectOf(20, 70, 180, 120)],
		[document.getElementById('other'), rectOf(500, 70, 120, 120)],
	]);
	for (const [el, box] of boxes) {
		el.getBoundingClientRect = () => box;
	}
	// Provide deterministic Range rects backed by parent element bounds.
	document.createRange = () => {
		let targetNode = null;
		return {
			selectNodeContents(node) {
				targetNode = node;
			},
			setStart() {},
			setEnd() {},
			getBoundingClientRect() {
				return boxes.get(targetNode?.parentElement) ?? rectOf(0, 0, 0, 0);
			},
		};
	};

	const ctx = extractSelectionContext(document, { x: 10, y: 10, width: 250, height: 220 });
	assert.match(ctx.extractedText, /Quadratic Formula/);
	assert.doesNotMatch(ctx.extractedText, /Unrelated footer/);
	assert.doesNotMatch(ctx.extractedText, /Hidden secret/);
	assert.doesNotMatch(ctx.extractedText, /script text/);
	assert.deepEqual(ctx.imageAlts, ['Parabola graph y = x^2']);
	dom.window.close();
});

test('findLensElementAtPoint snaps tap-to-select onto visual media over enclosing containers', () => {
	const dom = new JSDOM(`<!doctype html><html><body>
		<article id="card">
			<img id="photo" alt="Mountain" />
			<p id="caption">Alps peak</p>
		</article>
	</body></html>`);
	const { document } = dom.window;
	const card = document.getElementById('card');
	const photo = document.getElementById('photo');
	card.getBoundingClientRect = () => rectOf(10, 10, 400, 300);
	photo.getBoundingClientRect = () => rectOf(40, 40, 180, 120);
	document.elementsFromPoint = () => [photo, card, document.body, document.documentElement];

	const hit = findLensElementAtPoint(document, 100, 90, 800, 600);
	assert.deepEqual(hit, { x: 36, y: 36, width: 188, height: 128 });
	dom.window.close();
});
