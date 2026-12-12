import assert from "node:assert/strict";
import test from "node:test";
import {
	canApplyDnrRequestHeaderOps,
	classifySocialRequest,
	decodeProxiedTargetUrl,
	effectiveDnrResourceType,
	encodeProxiedTargetUrl,
	hasRangeHeader,
	isScramjetQpParam,
	socialSiteOf,
} from "./social.ts";

// Reference Base32 vectors produced independently (RFC 4648, no padding)
// by Python's base64.b32encode for these exact targets.
const VECTORS = [
	["https://x.com/", "NB2HI4DTHIXS66BOMNXW2LY"],
	[
		"https://api.x.com/graphql/abc/HomeTimeline?count=20",
		"NB2HI4DTHIXS6YLQNEXHQLTDN5WS6Z3SMFYGQ4LMF5QWEYZPJBXW2ZKUNFWWK3DJNZST6Y3POVXHIPJSGA",
	],
	[
		"https://www.reddit.com/r/all/.json?limit=25",
		"NB2HI4DTHIXS653XO4XHEZLEMRUXILTDN5WS64RPMFWGYLZONJZW63R7NRUW22LUHUZDK",
	],
];

const PREFIX = "https://nebula.example/study/science/c1/f1/";

test("decodes real Nebula Base32 proxied URLs (the format Scramjet emits)", () => {
	for (const [target, segment] of VECTORS) {
		assert.equal(decodeProxiedTargetUrl(PREFIX + segment), target, segment);
	}
});

test("encoded redirects round-trip through the decoder", () => {
	for (const [target] of VECTORS) {
		const proxied = encodeProxiedTargetUrl(PREFIX, target);
		assert.ok(proxied.startsWith(PREFIX));
		assert.equal(decodeProxiedTargetUrl(proxied), target, proxied);
	}
});

test("Scramjet $QP params in the outer query are stripped, real query survives", () => {
	const [target, segment] = VECTORS[1];
	const withQp = `${PREFIX}${segment}?$fs=same-site&$dest=&$mode=cors&$io=https%3A%2F%2Fx.com`;
	assert.equal(decodeProxiedTargetUrl(withQp), target);
});

test("legacy encodeURIComponent segment format still decodes", () => {
	const target = "https://www.reddit.com/r/all/?sort=top&t=day";
	const legacy = PREFIX + encodeURIComponent(target);
	assert.equal(decodeProxiedTargetUrl(legacy), target);
	assert.equal(decodeProxiedTargetUrl(`${legacy}?token=abc`), `${target}?token=abc`);
});

test("undecodable inputs return null and never throw", () => {
	for (const value of [
		null,
		undefined,
		42,
		"",
		"not a url",
		"https://nebula.example/plain/path",
		`${PREFIX}!!!not-base32!!!`,
		`${PREFIX}NB2HI4DTHIXS66BOMNXW2LYextra`, // valid chars, garbage target
	]) {
		assert.equal(decodeProxiedTargetUrl(value), null, String(value));
	}
});

test("QP param recognition", () => {
	for (const key of ["$fs", "$dest", "$mode", "$cred", "$io", "$csr", "$fakedataurl"]) {
		assert.equal(isScramjetQpParam(key), true, key);
	}
	for (const key of ["token", "$unknown", "fs", ""]) {
		assert.equal(isScramjetQpParam(key), false, key);
	}
});

test("site classification fails closed on lookalike hosts", () => {
	assert.equal(socialSiteOf("https://x.com/home"), "x");
	assert.equal(socialSiteOf("https://api.x.com/1.1/x"), "x");
	assert.equal(socialSiteOf("https://video.twimg.com/x.mp4"), "x");
	assert.equal(socialSiteOf("https://old.reddit.com/r/all/"), "reddit");
	assert.equal(socialSiteOf("https://www.redditstatic.com/x.js"), "reddit");
	assert.equal(socialSiteOf("https://v.redd.it/abc"), "reddit");
	for (const url of [
		"https://x.com.evil.example/",
		"https://notx.com/",
		"https://fakex.com/",
		"https://reddit.com.evil.example/",
		"https://notreddit.com/",
		"https://example.com/",
		"not a url",
	]) {
		assert.equal(socialSiteOf(url), null, url);
	}
});

test("request kinds: GraphQL, MSE media fetch, API, websocket, page", () => {
	assert.deepEqual(
		classifySocialRequest("https://api.x.com/graphql/xyz/HomeTimeline", ""),
		{ site: "x", kind: "graphql" },
	);
	assert.deepEqual(
		classifySocialRequest("https://www.reddit.com/r/all/.json?limit=25", "fetch"),
		{ site: "reddit", kind: "api" },
	);
	// MSE segment fetch: destination "" but on a media host.
	assert.deepEqual(
		classifySocialRequest("https://video.twimg.com/ext_tw_video/1/pl/320x180/vid/seg.ts", ""),
		{ site: "x", kind: "media" },
	);
	assert.deepEqual(classifySocialRequest("https://v.redd.it/abc/DASH_720.mp4", "video"), {
		site: "reddit",
		kind: "media",
	});
	assert.deepEqual(classifySocialRequest("wss://chat-ws.x.com/", ""), {
		site: "x",
		kind: "websocket",
	});
	assert.deepEqual(classifySocialRequest("https://www.reddit.com/", "document"), {
		site: "reddit",
		kind: "page",
	});
	assert.deepEqual(classifySocialRequest("https://example.com/graphql/x", ""), {
		site: null,
		kind: "other",
	});
});

test("effective DNR resource type keeps MSE fetches out of xmlhttprequest", () => {
	assert.equal(
		effectiveDnrResourceType("https://video.twimg.com/x/seg.ts", "", "cors"),
		"media",
	);
	assert.equal(
		effectiveDnrResourceType("https://api.x.com/graphql/xyz/Foo", "", "cors"),
		"xmlhttprequest",
	);
	assert.equal(effectiveDnrResourceType("https://v.redd.it/abc/x.mp4", "video", "no-cors"), "media");
	assert.equal(effectiveDnrResourceType("https://www.reddit.com/", "document", "navigate"), "main_frame");
	assert.equal(effectiveDnrResourceType("https://x.com/", "iframe", "navigate"), "main_frame");
});

test("DNR request-header ops are GET/HEAD only (POST bodies never rebuilt)", () => {
	assert.equal(canApplyDnrRequestHeaderOps("GET"), true);
	assert.equal(canApplyDnrRequestHeaderOps("HEAD"), true);
	assert.equal(canApplyDnrRequestHeaderOps("POST"), false);
	assert.equal(canApplyDnrRequestHeaderOps("post"), false);
	assert.equal(canApplyDnrRequestHeaderOps(null), false);
	assert.equal(canApplyDnrRequestHeaderOps(""), false);
});

test("hasRangeHeader understands Headers, maps, pair lists and records", () => {
	assert.equal(hasRangeHeader(new Headers({ Range: "bytes=0-1023" })), true);
	assert.equal(hasRangeHeader(new Headers({ Accept: "*/*" })), false);
	assert.equal(hasRangeHeader([["range", "bytes=0-1"]]), true);
	assert.equal(hasRangeHeader({ range: "bytes=0-1" }), true);
	assert.equal(hasRangeHeader({}), false);
	assert.equal(hasRangeHeader(null), false);
});
