import assert from "node:assert/strict";
import test from "node:test";
import {
	GITHUB_STRIP_RESPONSE_HEADERS,
	githubIframeAllow,
	isGitHubDownloadUrl,
	isGitHubHost,
	isGitHubOAuthAuthorizeUrl,
	isGitHubRealtimeWebSocketUrl,
	stripGitHubResponseHeaderEntries,
	stripGitHubResponseHeaders,
} from "./github.ts";

test("isGitHubHost matches hosts and URLs, rejects lookalikes", () => {
	assert.equal(isGitHubHost("https://github.com/github/explore"), true);
	assert.equal(isGitHubHost("raw.githubusercontent.com"), true);
	assert.equal(isGitHubHost("https://notgithub.com/"), false);
	assert.equal(isGitHubHost("https://github.com.evil.example/"), false);
	assert.equal(isGitHubHost("https://sub.github.com/"), false);
	assert.equal(isGitHubHost(null), false);
	assert.equal(isGitHubHost(42), false);
});

test("stripGitHubResponseHeaders drops CSP/X-Frame/Permissions-Policy on github.com", () => {
	const pairs = [
		["content-type", "text/html; charset=utf-8"],
		[
			"content-security-policy",
			"default-src 'none'; frame-ancestors 'none'; script-src github.githubassets.com",
		],
		["x-frame-options", "deny"],
		["permissions-policy", "camera=()"],
		["set-cookie", "_gh_sess=abc; HttpOnly"],
		["x-github-request-id", "ABCD:1234"],
	];
	const out = stripGitHubResponseHeaders("https://github.com/login", pairs);
	assert.deepEqual(
		out.map(([name]) => name),
		["content-type", "set-cookie", "x-github-request-id"],
	);
	// Input untouched.
	assert.equal(pairs.length, 6);
});

test("stripGitHubResponseHeaders is case-insensitive and leaves other hosts alone", () => {
	assert.deepEqual(
		stripGitHubResponseHeaders("https://raw.githubusercontent.com/a/b", [
			["Content-Security-Policy", "default-src 'none'; sandbox"],
			["Cross-Origin-Resource-Policy", "cross-origin"],
			["access-control-allow-origin", "*"],
		]).map(([name]) => name),
		["access-control-allow-origin"],
	);
	const other = [["content-security-policy", "default-src 'none'"]];
	assert.deepEqual(stripGitHubResponseHeaders("https://example.com/", other), other);
	assert.ok(GITHUB_STRIP_RESPONSE_HEADERS.includes("content-security-policy"));
});

test("stripGitHubResponseHeaderEntries accepts Headers-like entries", () => {
	const headers = new Headers({
		"content-security-policy": "default-src 'none'",
		"content-type": "text/plain",
	});
	assert.deepEqual(
		stripGitHubResponseHeaderEntries("https://codeload.github.com/x/zip/y", headers),
		[["content-type", "text/plain"]],
	);
});

test("isGitHubDownloadUrl classifies archive/release/raw navigations", () => {
	assert.equal(
		isGitHubDownloadUrl("https://github.com/github/explore/archive/refs/heads/main.zip"),
		true,
	);
	assert.equal(
		isGitHubDownloadUrl("https://github.com/github/explore/zipball/main"),
		true,
	);
	assert.equal(
		isGitHubDownloadUrl("https://github.com/o/r/releases/download/v1/app.zip"),
		true,
	);
	assert.equal(isGitHubDownloadUrl("https://codeload.github.com/github/explore/zip/main"), true);
	assert.equal(isGitHubDownloadUrl("https://github.com/github/explore/blob/main/README.md"), false);
	assert.equal(isGitHubDownloadUrl("https://raw.githubusercontent.com/a/b/main/README.md"), false);
	assert.equal(isGitHubDownloadUrl("not a url"), false);
	assert.equal(isGitHubDownloadUrl(null), false);
});

test("isGitHubRealtimeWebSocketUrl matches alive + tunnel sockets only", () => {
	assert.equal(isGitHubRealtimeWebSocketUrl("wss://alive.github.com/"), true);
	assert.equal(
		isGitHubRealtimeWebSocketUrl("wss://abc.rel.tunnels.api.visualstudio.com/ssh"),
		true,
	);
	assert.equal(isGitHubRealtimeWebSocketUrl("wss://example.com/socket"), false);
	assert.equal(isGitHubRealtimeWebSocketUrl("https://alive.github.com/"), false);
});

test("isGitHubOAuthAuthorizeUrl matches only the authorize endpoint", () => {
	assert.equal(
		isGitHubOAuthAuthorizeUrl("https://github.com/login/oauth/authorize?client_id=x"),
		true,
	);
	assert.equal(isGitHubOAuthAuthorizeUrl("https://github.com/login"), false);
	assert.equal(isGitHubOAuthAuthorizeUrl("https://example.com/login/oauth/authorize"), false);
});

test("githubIframeAllow grants clipboard-write self by default, honors block", () => {
	assert.match(githubIframeAllow(), /clipboard-write 'self'/);
	assert.match(githubIframeAllow(), /clipboard-read 'self'/);
	assert.match(githubIframeAllow(null), /fullscreen 'self'/);
	assert.doesNotMatch(githubIframeAllow(), /camera/);
	assert.match(
		githubIframeAllow({ "clipboard-write": "block", camera: "allow" }),
		/clipboard-write 'none'/,
	);
	assert.match(githubIframeAllow({ camera: "allow" }), /camera 'self'/);
	assert.match(githubIframeAllow({ camera: "ask" }), /camera 'self'/);
});
