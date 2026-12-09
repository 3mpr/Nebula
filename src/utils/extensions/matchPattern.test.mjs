import assert from 'node:assert/strict';
import test from 'node:test';

const { parseMatchPattern, matchPattern, matchesAnyPattern } =
	await import('./matchPattern.ts');

test('parseMatchPattern parses scheme, host, and path', () => {
	assert.deepEqual(parseMatchPattern('*://*/*'), {
		scheme: '*',
		host: '*',
		path: '/*'
	});
	assert.deepEqual(parseMatchPattern('https://*.example.com/foo*'), {
		scheme: 'https',
		host: '*.example.com',
		path: '/foo*'
	});
	assert.deepEqual(parseMatchPattern('https://example.com/foo/bar.html'), {
		scheme: 'https',
		host: 'example.com',
		path: '/foo/bar.html'
	});
	assert.deepEqual(parseMatchPattern('chrome-extension://abcdefgh/*'), {
		scheme: 'chrome-extension',
		host: 'abcdefgh',
		path: '/*'
	});
	// The file scheme has no host part.
	assert.deepEqual(parseMatchPattern('file:///foo*'), {
		scheme: 'file',
		host: '',
		path: '/foo*'
	});
	// Scheme and host are normalized to lowercase; the path is preserved.
	assert.deepEqual(parseMatchPattern('HTTPS://EXAMPLE.COM/Foo*'), {
		scheme: 'https',
		host: 'example.com',
		path: '/Foo*'
	});
	assert.deepEqual(parseMatchPattern('http://localhost:8080/*'), {
		scheme: 'http',
		host: 'localhost:8080',
		path: '/*'
	});
});

test('parseMatchPattern parses top-level <all_urls>; an <all_urls> host is rejected', () => {
	assert.deepEqual(parseMatchPattern('<all_urls>'), {
		scheme: '*',
		host: '<all_urls>',
		path: '/*'
	});
	// <all_urls> in host position is invalid (only the bare pattern works).
	assert.equal(parseMatchPattern('*://<all_urls>/*'), null);
	assert.equal(parseMatchPattern('https://<all_urls>/*'), null);
});

test('<all_urls> matches every permitted scheme', () => {
	for (const url of [
		'http://example.com/',
		'https://example.com/path?q=1',
		'ftp://files.example.com/readme.txt',
		'file:///etc/hosts',
		'chrome-extension://abcdefghijklmnop/page.html',
		'ws://example.com/socket',
		'wss://example.com/socket'
	]) {
		assert.equal(matchPattern('<all_urls>', url), true, url);
	}
	for (const url of [
		'javascript:alert(1)',
		'data:text/html,<h1>x</h1>',
		'about:blank',
		'chrome://extensions/',
		'view-source:https://example.com/',
		'',
		'not a url',
		'/relative/path',
		'example.com/path'
	]) {
		assert.equal(matchPattern('<all_urls>', url), false, url);
	}
});

test('*://*/* matches http and https on any host and path only', () => {
	const pattern = '*://*/*';
	for (const url of [
		'http://example.com/',
		'https://sub.example.co.uk/a/b?x=1',
		'http://example.com:8080/foo',
		'https://127.0.0.1/admin'
	]) {
		assert.equal(matchPattern(pattern, url), true, url);
	}
	for (const url of [
		'ftp://example.com/file',
		'file:///foo',
		'ws://example.com/chat',
		'wss://example.com/chat',
		'chrome-extension://abcdefgh/page.html',
		'http://'
	]) {
		assert.equal(matchPattern(pattern, url), false, url);
	}
});

test('an <all_urls> host is invalid and matches nothing', () => {
	for (const pattern of ['*://<all_urls>/*', 'https://<all_urls>/*']) {
		for (const url of [
			'https://anything.example/page',
			'https://other.example/page',
			'http://example.com/page',
			'ftp://example.com/file'
		]) {
			assert.equal(matchPattern(pattern, url), false, `${pattern} vs ${url}`);
		}
	}
	// The bare <all_urls> pattern is unchanged and still matches.
	assert.equal(matchPattern('<all_urls>', 'https://anything.example/page'), true);
});

test('https://*.example.com/* matches the host and its subdomains', () => {
	const pattern = 'https://*.example.com/*';
	for (const url of [
		'https://example.com/',
		'https://www.example.com/',
		'https://a.b.example.com/deep/path',
		'https://EXAMPLE.com/page',
		'https://example.com:8443/page'
	]) {
		assert.equal(matchPattern(pattern, url), true, url);
	}
	for (const url of [
		'https://badexample.com/',
		'https://example.com.evil.com/',
		'https://example.org/',
		'https://www.example.org/',
		'http://www.example.com/'
	]) {
		assert.equal(matchPattern(pattern, url), false, url);
	}
});

test('exact host patterns match only that host', () => {
	const pattern = 'https://example.com/*';
	for (const url of [
		'https://example.com/foo',
		'https://example.com:8443/foo',
		'https://EXAMPLE.COM/foo',
		'https://example.com./foo'
	]) {
		assert.equal(matchPattern(pattern, url), true, url);
	}
	for (const url of [
		'https://www.example.com/foo',
		'https://example.com.evil.com/foo',
		'https://other.com/foo',
		'http://example.com/foo'
	]) {
		assert.equal(matchPattern(pattern, url), false, url);
	}
	assert.equal(matchPattern('http://localhost/*', 'http://localhost/app'), true);
	assert.equal(matchPattern('http://localhost/*', 'http://127.0.0.1/app'), false);
});

test('explicit ports restrict matching, default ports count as omitted', () => {
	const pattern = 'http://localhost:8080/*';
	assert.equal(matchPattern(pattern, 'http://localhost:8080/api'), true);
	assert.equal(matchPattern(pattern, 'http://localhost:3000/api'), false);
	assert.equal(matchPattern(pattern, 'http://localhost/api'), false);
	assert.equal(matchPattern(pattern, 'http://127.0.0.1:8080/api'), false);

	assert.equal(matchPattern('http://example.com:80/*', 'http://example.com/foo'), true);
	assert.equal(
		matchPattern('https://example.com:443/*', 'https://example.com/foo'),
		true
	);
	assert.equal(
		matchPattern('https://example.com:443/*', 'https://example.com:443/foo'),
		true
	);
	assert.equal(
		matchPattern('https://example.com:*/*', 'https://example.com:8443/foo'),
		true
	);
});

test('IPv6 hosts match exactly', () => {
	assert.deepEqual(parseMatchPattern('http://[::1]/*'), {
		scheme: 'http',
		host: '[::1]',
		path: '/*'
	});
	assert.equal(matchPattern('http://[::1]/*', 'http://[::1]/foo'), true);
	assert.equal(matchPattern('http://[::1]/*', 'http://[::1]:8080/foo'), true);
	assert.equal(matchPattern('http://[::1]/*', 'http://[::2]/foo'), false);
});

test('non-ASCII hosts are canonicalized to punycode', () => {
	assert.deepEqual(parseMatchPattern('https://münchen.de/*'), {
		scheme: 'https',
		host: 'xn--mnchen-3ya.de',
		path: '/*'
	});
	assert.equal(matchPattern('https://münchen.de/*', 'https://münchen.de/foo'), true);
});

test('path globs: * matches zero or more characters', () => {
	assert.equal(matchPattern('https://example.com/foo*', 'https://example.com/foo'), true);
	assert.equal(
		matchPattern('https://example.com/foo*', 'https://example.com/foobar'),
		true
	);
	assert.equal(
		matchPattern('https://example.com/foo*', 'https://example.com/foo/bar/baz'),
		true
	);
	assert.equal(matchPattern('https://example.com/foo*', 'https://example.com/barfoo'), false);
	assert.equal(matchPattern('https://example.com/foo*', 'https://example.com/fo'), false);

	assert.equal(
		matchPattern('https://example.com/*.html', 'https://example.com/page.html'),
		true
	);
	assert.equal(matchPattern('https://example.com/*.html', 'https://example.com/.html'), true);
	assert.equal(
		matchPattern('https://example.com/*.html', 'https://example.com/page.htm'),
		false
	);
	assert.equal(
		matchPattern('https://example.com/*.html', 'https://example.com/page.html/extra'),
		false
	);

	assert.equal(
		matchPattern('https://example.com/foo/*/bar', 'https://example.com/foo/a/bar'),
		true
	);
	assert.equal(
		matchPattern('https://example.com/foo/*/bar', 'https://example.com/foo/a/b/bar'),
		true
	);
	assert.equal(
		matchPattern('https://example.com/foo/*/bar', 'https://example.com/foo/bar'),
		false
	);
	assert.equal(
		matchPattern('https://example.com/foo/*/bar', 'https://example.com/foo/a/baz'),
		false
	);

	assert.equal(
		matchPattern('https://example.com/*foo*bar*', 'https://example.com/xfooybarz'),
		true
	);
	assert.equal(
		matchPattern('https://example.com/*foo*bar*', 'https://example.com/xbarfoo'),
		false
	);
});

test('paths without wildcards match exactly, are case-sensitive, and ignore fragments', () => {
	const pattern = 'https://example.com/foo/bar';
	assert.equal(matchPattern(pattern, 'https://example.com/foo/bar'), true);
	assert.equal(matchPattern(pattern, 'https://example.com/foo/bar#section'), true);
	assert.equal(matchPattern(pattern, 'https://example.com/foo/bar/'), false);
	assert.equal(matchPattern(pattern, 'https://example.com/foo'), false);
	assert.equal(matchPattern('https://example.com/Foo*', 'https://example.com/foo'), false);
	assert.equal(matchPattern('https://example.com/Foo*', 'https://example.com/FooBar'), true);
	assert.equal(matchPattern('https://example.com/', 'https://example.com'), true);
	assert.equal(matchPattern('https://example.com/', 'https://example.com/other'), false);
	assert.equal(
		matchPattern('https://example.com/hello%20world/*', 'https://example.com/hello%20world/there'),
		true
	);
});

test('path globs match against path plus query string', () => {
	assert.equal(
		matchPattern('https://example.com/foo*', 'https://example.com/foo?x=1'),
		true
	);
	assert.equal(
		matchPattern('https://example.com/foo?x=*', 'https://example.com/foo?x=1'),
		true
	);
	assert.equal(
		matchPattern('https://example.com/foo?x=*', 'https://example.com/foo?y=1'),
		false
	);
	assert.equal(matchPattern('https://example.com/foo?x=*', 'https://example.com/foo'), false);
	// Without a trailing *, a query string makes the path differ.
	assert.equal(matchPattern('https://example.com/foo', 'https://example.com/foo?x=1'), false);
});

test('non-http schemes: ftp, file, chrome-extension, ws, and wss', () => {
	// ftp
	assert.equal(matchPattern('ftp://example.com/*', 'ftp://example.com/file.txt'), true);
	assert.equal(matchPattern('ftp://example.com/*', 'http://example.com/file.txt'), false);
	assert.equal(matchPattern('ftp://example.com/*', 'ftp://other.com/file.txt'), false);

	// file: empty host, wildcard host, and localhost host all match local files.
	assert.equal(matchPattern('file:///foo*', 'file:///foo/bar.txt'), true);
	assert.equal(matchPattern('file:///foo*', 'file:///foo'), true);
	assert.equal(matchPattern('file:///foo*', 'file:///bar'), false);
	assert.equal(matchPattern('file:///*', 'file:///anything/deep'), true);
	assert.equal(matchPattern('file://*/*', 'file:///anything/deep'), true);
	assert.equal(matchPattern('file://localhost/etc/*', 'file:///etc/hosts'), true);
	assert.equal(matchPattern('file:///*', 'https://example.com/foo'), false);

	// chrome-extension
	assert.equal(
		matchPattern('chrome-extension://abcdefgh/*', 'chrome-extension://abcdefgh/page.html'),
		true
	);
	assert.equal(
		matchPattern('chrome-extension://abcdefgh/*', 'chrome-extension://xyzxyzxy/page.html'),
		false
	);
	assert.equal(
		matchPattern('chrome-extension://*/*', 'chrome-extension://anything/page.html'),
		true
	);
	assert.equal(
		matchPattern('chrome-extension://*/*', 'https://example.com/page.html'),
		false
	);

	// ws / wss are distinct schemes and are not matched by a * scheme.
	assert.equal(matchPattern('ws://example.com/*', 'ws://example.com/chat'), true);
	assert.equal(matchPattern('ws://example.com/*', 'wss://example.com/chat'), false);
	assert.equal(matchPattern('wss://example.com/*', 'wss://example.com/chat'), true);
	assert.equal(matchPattern('wss://example.com/*', 'ws://example.com/chat'), false);
});

test('exclude-style usage: matches minus exclude_matches', () => {
	const matches = ['https://*.example.com/*'];
	const excludeMatches = [
		'https://example.com/admin/*',
		'https://*.example.com/private*'
	];
	const shouldRun = url =>
		matchesAnyPattern(matches, url) && !matchesAnyPattern(excludeMatches, url);

	assert.equal(shouldRun('https://www.example.com/page'), true);
	assert.equal(shouldRun('https://example.com/page'), true);
	assert.equal(shouldRun('https://example.com/admin/users'), false);
	assert.equal(shouldRun('https://docs.example.com/private-notes'), false);
	assert.equal(shouldRun('https://other.com/page'), false);
	assert.equal(shouldRun('http://www.example.com/page'), false);
	// With no exclusions, matchesAnyPattern([]) is false and the match stands.
	assert.equal(
		matchesAnyPattern(matches, 'https://www.example.com/page') &&
			!matchesAnyPattern([], 'https://www.example.com/page'),
		true
	);
});

test('matchesAnyPattern matches any valid pattern and skips invalid ones', () => {
	const patterns = ['https://a.example/*', 'https://b.example/*'];
	assert.equal(matchesAnyPattern(patterns, 'https://a.example/x'), true);
	assert.equal(matchesAnyPattern(patterns, 'https://b.example/x'), true);
	assert.equal(matchesAnyPattern(patterns, 'https://c.example/x'), false);
	assert.equal(matchesAnyPattern([], 'https://a.example/x'), false);
	assert.equal(
		matchesAnyPattern(['foo://bad.example/*', 'https://b.example/*'], 'https://b.example/x'),
		true
	);
	assert.equal(matchesAnyPattern(['not a pattern'], 'https://b.example/x'), false);
	assert.equal(matchesAnyPattern(patterns, 'not a url'), false);
});

test('invalid patterns return null/false', () => {
	const invalidPatterns = [
		'',
		'   ',
		' https://example.com/*',
		'example.com/*',
		'://example.com/*',
		'https:example.com/*',
		'https:/example.com/*',
		'https//example.com/*',
		'https://example.com',
		'https://*.example.com',
		'https://',
		'https:///foo',
		'*:///*',
		'foo://example.com/*',
		'javascript://example.com/*',
		'chrome://extensions/*',
		'data://example.com/*',
		'about://example.com/*',
		'htp://example.com/*',
		'http*://example.com/*',
		'https://exam ple.com/*',
		'https://*example.com/*',
		'https://exam*ple.com/*',
		'https://foo.*.example.com/*',
		'https://*./*',
		'https://example..com/*',
		'https://.example.com/*',
		'https://-example.com/*',
		'https://example-.com/*',
		'https://999.999.999.999/*',
		'https://example.123/*',
		'https://user:pass@example.com/*',
		'https://example.com:99999/*',
		'https://example.com:abc/*',
		'https://example.com:/*',
		'https://example.com:80:90/*',
		'https://[::1/*',
		'https://example.com/*#fragment',
		'https://example.com\\*',
		'<ALL_URLS>',
		'<all_urls>://example.com/*',
		`https://example.com/${String.fromCharCode(0)}*`
	];
	for (const pattern of invalidPatterns) {
		assert.equal(parseMatchPattern(pattern), null, pattern);
		assert.equal(matchPattern(pattern, 'https://example.com/foo'), false, pattern);
	}
});

test('a plain space in the path portion is valid', () => {
	// Chromium tolerates a space in a pattern path (only the
	// scheme/host portion rejects whitespace), so these parse.
	assert.deepEqual(parseMatchPattern('https://example.com/* '), {
		scheme: 'https',
		host: 'example.com',
		path: '/* '
	});
	assert.deepEqual(parseMatchPattern('https://example.com/foo bar*'), {
		scheme: 'https',
		host: 'example.com',
		path: '/foo bar*'
	});
	assert.notEqual(parseMatchPattern('https://example.com/* '), null);
	assert.notEqual(parseMatchPattern('https://example.com/foo bar*'), null);
});

test('invalid inputs never throw', () => {
	for (const junk of [null, undefined, 42, {}, [], true]) {
		assert.doesNotThrow(() => parseMatchPattern(junk));
		assert.equal(parseMatchPattern(junk), null);
		assert.doesNotThrow(() => matchPattern(junk, 'https://example.com/'));
		assert.equal(matchPattern(junk, 'https://example.com/'), false);
		assert.doesNotThrow(() => matchPattern('https://example.com/*', junk));
		assert.equal(matchPattern('https://example.com/*', junk), false);
		assert.doesNotThrow(() => matchPattern(junk, junk));
		assert.equal(matchPattern(junk, junk), false);
	}
	for (const junkPatterns of [null, undefined, 42, 'https://example.com/*', {}]) {
		assert.doesNotThrow(() => matchesAnyPattern(junkPatterns, 'https://example.com/'));
		assert.equal(matchesAnyPattern(junkPatterns, 'https://example.com/'), false);
	}
	assert.equal(
		matchesAnyPattern([null, 'https://example.com/*'], 'https://example.com/foo'),
		true
	);
});
