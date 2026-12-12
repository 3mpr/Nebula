import assert from "node:assert/strict";
import test from "node:test";
import {
	DEFAULT_ROUTE_TIMEOUT_MS,
	YOUTUBE_IFRAME_ALLOW,
	applyYouTubeIframePermissions,
	isGoogleVideoHost,
	isYouTubeFamilyUrl,
	isYouTubeHost,
	isYouTubeMediaRequest,
	youtubeDocumentResponseHeaders,
	youtubeRouteTimeoutMs,
} from "./youtube.ts";

test("youtube hosts: apex, subdomains, nocookie and short host", () => {
	for (const url of [
		"https://www.youtube.com/watch?v=dQw4w9WgXcQ",
		"https://youtube.com/",
		"https://m.youtube.com/watch?v=x",
		"https://music.youtube.com/",
		"https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
		"https://youtu.be/dQw4w9WgXcQ",
	]) {
		assert.equal(isYouTubeHost(url), true, url);
		assert.equal(isYouTubeFamilyUrl(url), true, url);
	}
});

test("googlevideo hosts: rr* edge hostnames and apex", () => {
	for (const url of [
		"https://rr1---sn-bvvbaxivnuxqjvhj5nu-n4vs.googlevideo.com/videoplayback?expire=1",
		"https://googlevideo.com/videoplayback",
	]) {
		assert.equal(isGoogleVideoHost(url), true, url);
		assert.equal(isYouTubeFamilyUrl(url), true, url);
		assert.equal(isYouTubeHost(url), false, url);
	}
});

test("lookalike hosts fail closed", () => {
	for (const url of [
		"https://youtube.com.evil.example/watch",
		"https://evilyoutube.com/watch",
		"https://www.youtube.com.evil.example/",
		"https://googlevideo.com.evil.example/videoplayback",
		"https://evilgooglevideo.com/videoplayback",
		"https://notyoutube-nocookie.com/embed/x",
		"https://example.com/",
	]) {
		assert.equal(isYouTubeFamilyUrl(url), false, url);
	}
	for (const value of [null, undefined, 42, {}, "", "not a url", "/watch?v=x"]) {
		assert.equal(isYouTubeFamilyUrl(value), false, String(value));
	}
});

test("media requests: googlevideo segments never race the route timeout", () => {
	const segment =
		"https://rr1---sn-abc123.googlevideo.com/videoplayback?id=o-123&itag=137";
	assert.equal(isYouTubeMediaRequest(segment), true);
	assert.equal(youtubeRouteTimeoutMs(segment), null);
	assert.equal(youtubeRouteTimeoutMs(new URL(segment)), null);
	assert.equal(
		youtubeRouteTimeoutMs(
			"https://rr2---sn-xyz.googlevideo.com/videoplayback?itag=140",
			90000,
		),
		null,
		"media requests are not raced even with a larger base budget",
	);
});

test("media requests: Range header or video/audio destination", () => {
	assert.equal(
		isYouTubeMediaRequest({
			url: "https://www.youtube.com/watch?v=x",
			headers: new Headers({ range: "bytes=0-1048575" }),
		}),
		true,
	);
	assert.equal(
		isYouTubeMediaRequest({
			url: "https://www.youtube-nocookie.com/embed/x",
			destination: "video",
		}),
		true,
	);
	// Range/media-element loads are media fetches on any host.
	assert.equal(
		isYouTubeMediaRequest({
			url: "https://example.com/movie.mp4",
			headers: [["Range", "bytes=1024-"]],
		}),
		true,
	);
	assert.equal(
		isYouTubeMediaRequest({ url: "https://example.com/a.mp3", destination: "audio" }),
		true,
	);
	// A bare YouTube document URL carries no media signal by itself.
	assert.equal(isYouTubeMediaRequest("https://www.youtube.com/watch?v=x"), false);
	assert.equal(
		isYouTubeMediaRequest({ url: "https://www.youtube.com/watch?v=x" }),
		false,
	);
	assert.equal(
		isYouTubeMediaRequest({
			url: "https://www.youtube.com/",
			destination: "document",
			headers: new Headers(),
		}),
		false,
	);
});

test("non-media requests keep the sanitized base timeout", () => {
	assert.equal(youtubeRouteTimeoutMs("https://www.youtube.com/"), DEFAULT_ROUTE_TIMEOUT_MS);
	assert.equal(youtubeRouteTimeoutMs("https://example.com/", 10000), 10000);
	assert.equal(youtubeRouteTimeoutMs("https://example.com/", 90000), 90000);
	for (const base of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "60000", null]) {
		assert.equal(
			youtubeRouteTimeoutMs("https://example.com/", base),
			DEFAULT_ROUTE_TIMEOUT_MS,
			String(base),
		);
	}
	for (const value of [null, undefined, 42, {}, "", "not a url"]) {
		assert.equal(youtubeRouteTimeoutMs(value), DEFAULT_ROUTE_TIMEOUT_MS, String(value));
	}
});

test("document headers: credentialless isolation, framing and CSP stripped", () => {
	const upstream = new Headers({
		"x-frame-options": "SAMEORIGIN",
		"content-security-policy": "require-trusted-types-for 'script'",
		"content-security-policy-report-only": "img-src https:",
		"permissions-policy": "ch-ua-arch=*",
		"cross-origin-opener-policy": "same-origin-allow-popups",
		"content-type": "text/html; charset=utf-8",
	});
	const out = youtubeDocumentResponseHeaders(upstream);
	assert.equal(out.get("x-frame-options"), null);
	assert.equal(out.get("content-security-policy"), null);
	assert.equal(out.get("content-security-policy-report-only"), null);
	assert.equal(out.get("permissions-policy"), null);
	assert.equal(out.get("cross-origin-opener-policy"), "same-origin");
	assert.equal(out.get("cross-origin-embedder-policy"), "credentialless");
	// Unrelated headers survive, and the input is never mutated.
	assert.equal(out.get("content-type"), "text/html; charset=utf-8");
	assert.equal(upstream.get("x-frame-options"), "SAMEORIGIN");
	assert.equal(upstream.get("cross-origin-embedder-policy"), null);
});

test("document headers accept pairs and records, tolerate junk", () => {
	const fromPairs = youtubeDocumentResponseHeaders([
		["X-Frame-Options", "DENY"],
		["Server", "ESF"],
	]);
	assert.equal(fromPairs.get("x-frame-options"), null);
	assert.equal(fromPairs.get("server"), "ESF");
	assert.equal(fromPairs.get("cross-origin-embedder-policy"), "credentialless");

	const fromRecord = youtubeDocumentResponseHeaders({ "X-Frame-Options": "DENY" });
	assert.equal(fromRecord.get("x-frame-options"), null);

	for (const junk of [null, undefined, 42]) {
		const out = youtubeDocumentResponseHeaders(junk);
		assert.equal(out.get("cross-origin-opener-policy"), "same-origin");
		assert.equal(out.get("cross-origin-embedder-policy"), "credentialless");
	}
});

test("iframe permissions: allow string covers player features", () => {
	for (const feature of ["autoplay", "encrypted-media", "picture-in-picture", "fullscreen"]) {
		assert.ok(YOUTUBE_IFRAME_ALLOW.includes(feature), feature);
	}
	const iframe = {};
	applyYouTubeIframePermissions(iframe);
	assert.equal(iframe.allow, YOUTUBE_IFRAME_ALLOW);
	assert.equal(iframe.allowFullscreen, true);
	// Nullish / non-element inputs are no-ops, not throws.
	applyYouTubeIframePermissions(null);
	applyYouTubeIframePermissions(undefined);
	applyYouTubeIframePermissions("iframe");
});
