import assert from "node:assert/strict";
import test from "node:test";
import {
	CLOUDFLARE_CHALLENGE_ROUTE_TIMEOUT_MS,
	DEFAULT_ROUTE_TIMEOUT_MS,
	cloudflareRouteTimeoutMs,
	isCloudflareChallengeUrl,
	isTurnstileUrl,
} from "./cloudflare.ts";

test("challenge-platform paths on any host get the extended timeout", () => {
	const orchestrate =
		"https://www.example.com/cdn-cgi/challenge-platform/h/g/orchestrate/chl_page/v1?ray=abc";
	assert.equal(isCloudflareChallengeUrl(orchestrate), true);
	assert.equal(cloudflareRouteTimeoutMs(orchestrate), CLOUDFLARE_CHALLENGE_ROUTE_TIMEOUT_MS);
	assert.equal(isCloudflareChallengeUrl("https://www.example.com/cdn-cgi/challenge-platform"), true);
});

test("the Turnstile host gets the extended timeout on any path", () => {
	const api = "https://challenges.cloudflare.com/turnstile/v0/api.js";
	assert.equal(isTurnstileUrl(api), true);
	assert.equal(isCloudflareChallengeUrl(api), true);
	assert.equal(cloudflareRouteTimeoutMs(api), CLOUDFLARE_CHALLENGE_ROUTE_TIMEOUT_MS);
	assert.equal(isTurnstileUrl(new URL(api)), true);
});

test("normal urls keep the base timeout", () => {
	assert.equal(isCloudflareChallengeUrl("https://www.example.com/"), false);
	assert.equal(cloudflareRouteTimeoutMs("https://www.example.com/"), DEFAULT_ROUTE_TIMEOUT_MS);
	assert.equal(cloudflareRouteTimeoutMs("https://www.example.com/", 10000), 10000);
	// A larger caller budget is never lowered.
	assert.equal(cloudflareRouteTimeoutMs("https://www.example.com/", 90000), 90000);
	assert.equal(
		cloudflareRouteTimeoutMs("https://challenges.cloudflare.com/turnstile/v0/api.js", 90000),
		90000,
	);
	assert.equal(
		cloudflareRouteTimeoutMs("https://challenges.cloudflare.com/turnstile/v0/api.js", 10000),
		CLOUDFLARE_CHALLENGE_ROUTE_TIMEOUT_MS,
	);
});

test("lookalike hosts and paths fail closed", () => {
	for (const url of [
		"https://challenges.cloudflare.com.evil.example/turnstile/v0/api.js",
		"https://evilchallenges.cloudflare.com/turnstile/v0/api.js",
		"https://www.example.com/foo/cdn-cgi/challenge-platform/h/g/orchestrate/x",
		"https://www.example.com/cdn-cgi/challenge-platformish/x",
		"https://www.example.com/%2fcdn-cgi/challenge-platform/h/g/orchestrate/x",
	]) {
		assert.equal(isCloudflareChallengeUrl(url), false, url);
		assert.equal(cloudflareRouteTimeoutMs(url), DEFAULT_ROUTE_TIMEOUT_MS, url);
	}
});

test("invalid inputs fall back to the base timeout", () => {
	for (const value of [null, undefined, 42, {}, "", "not a url", "/cdn-cgi/challenge-platform/h/g"]) {
		assert.equal(isCloudflareChallengeUrl(value), false, String(value));
		assert.equal(cloudflareRouteTimeoutMs(value), DEFAULT_ROUTE_TIMEOUT_MS, String(value));
	}
	for (const base of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "60000"]) {
		assert.equal(cloudflareRouteTimeoutMs("https://www.example.com/", base), DEFAULT_ROUTE_TIMEOUT_MS);
	}
});
