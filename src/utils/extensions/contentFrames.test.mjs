import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
	enumerateSameOriginFrames,
	frameUrlForMatching,
	scheduleByPhase
} from "./contentFrames.ts";

test("enumerateSameOriginFrames walks nested iframes in DFS order with top=0", () => {
	const dom = new JSDOM(
		`<!doctype html><html><body>
			<iframe id="a" srcdoc="<html><body><iframe id='child' srcdoc='<p>nested</p>'></iframe></body></html>"></iframe>
			<iframe id="b" srcdoc="<p>hi</p>"></iframe>
		</body></html>`,
		{ url: "https://example.com/top" }
	);
	try {
		const topWin = dom.window;
		const topDoc = dom.window.document;
		const frameA = topDoc.getElementById("a");
		// Manually populate nested child inside jsdom's blank iframe doc
		// (jsdom does not auto-parse srcdoc subdocuments).
		const child = frameA.contentDocument.createElement("iframe");
		frameA.contentDocument.body.appendChild(child);

		const frames = enumerateSameOriginFrames({
			window: topWin,
			document: topDoc,
			url: "https://example.com/top"
		});
		assert.equal(frames.length, 4);
		assert.equal(frames[0].frameId, 0);
		assert.equal(frames[0].isTop, true);
		assert.equal(frames[0].url, "https://example.com/top");
		assert.equal(frames[1].frameId, 1);
		assert.equal(frames[1].url, "about:srcdoc");
		assert.equal(frames[2].frameId, 2);
		assert.equal(frames[2].url, "about:blank");
		assert.equal(frames[3].frameId, 3);
		assert.equal(frames[3].url, "about:srcdoc");
	} finally {
		dom.window.close();
	}
});

test("frameUrlForMatching inherits parent URL for blank/srcdoc frames only when matchAboutBlank is true", () => {
	assert.equal(
		frameUrlForMatching({ url: "about:blank" }, "https://example.com/page", true),
		"https://example.com/page"
	);
	assert.equal(
		frameUrlForMatching({ url: "about:srcdoc#top" }, "https://example.com/page", true),
		"https://example.com/page"
	);
	assert.equal(
		frameUrlForMatching({ url: "about:blank" }, "https://example.com/page", false),
		"about:blank"
	);
	assert.equal(
		frameUrlForMatching({ url: "https://other.example/x" }, "https://example.com/page", true),
		"https://other.example/x"
	);
});

test("scheduleByPhase runs document_start -> document_end -> document_idle in order and awaits idle", async () => {
	const order = [];
	const results = await scheduleByPhase([
		{ runAt: "document_idle", run: () => { order.push("idle-1"); return "i1"; } },
		{ runAt: "document_end", run: () => { order.push("end-1"); return "e1"; } },
		{ runAt: "document_start", run: () => { order.push("start-1"); return "s1"; } },
		{ runAt: "document_end", run: () => { order.push("end-2"); return "e2"; } },
		{ runAt: "document_start", run: () => { order.push("start-2"); return "s2"; } }
	]);
	assert.deepEqual(order, ["start-1", "start-2", "end-1", "end-2", "idle-1"]);
	assert.deepEqual(results, ["s1", "s2", "e1", "e2", "i1"]);
});
