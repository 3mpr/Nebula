import assert from 'node:assert/strict';
import test from 'node:test';

const { globMatch, contentScriptUrlMatches } =
	await import('./matchGlobs.ts');

test('globMatch: * matches zero or more characters', () => {
	assert.equal(
		globMatch('https://example.com/foo*', 'https://example.com/foo'),
		true
	);
	assert.equal(
		globMatch('https://example.com/foo*', 'https://example.com/foobar'),
		true
	);
	assert.equal(
		globMatch('https://example.com/foo*', 'https://example.com/foo/bar/baz'),
		true
	);
	assert.equal(
		globMatch('https://example.com/foo*', 'https://example.com/barfoo'),
		false
	);
	assert.equal(
		globMatch('https://example.com/foo*', 'https://example.com/fo'),
		false
	);
	// A trailing * absorbs a query string and fragment.
	assert.equal(
		globMatch('https://example.com/foo*', 'https://example.com/foo?x=1#top'),
		true
	);
	// * also matches the empty string in the middle of a pattern.
	assert.equal(
		globMatch('https://example.com/*.html', 'https://example.com/.html'),
		true
	);
	assert.equal(globMatch('*', 'https://example.com/anything?x=1'), true);
	assert.equal(globMatch('**', 'https://example.com/a/b'), true);
	assert.equal(
		globMatch('https://example.com/**', 'https://example.com/a/b/c'),
		true
	);
});

test('globMatch: matching is anchored to the full string', () => {
	// No trailing pathname is allowed past the end of the pattern.
	assert.equal(
		globMatch('https://example.com/foo', 'https://example.com/foobar'),
		false
	);
	assert.equal(
		globMatch('https://example.com/foo', 'https://example.com/foo/bar'),
		false
	);
	assert.equal(
		globMatch('https://example.com/foo', 'https://example.com/foo'),
		true
	);
	// Nothing may precede the start of the pattern either.
	assert.equal(
		globMatch('https://example.com/foo', 'xhttps://example.com/foo'),
		false
	);
	// The '/' before a trailing * is literal.
	assert.equal(
		globMatch('https://example.com/*', 'https://example.com/'),
		true
	);
	// ...but the URL is canonicalized first: a bare host gains a
	// trailing '/', so 'https://example.com' becomes
	// 'https://example.com/' and matches.
	assert.equal(globMatch('https://example.com/*', 'https://example.com'), true);
	// A pattern without wildcard must match the whole URL, query included.
	assert.equal(
		globMatch('https://example.com/foo', 'https://example.com/foo?x=1'),
		false
	);
});

test('globMatch: multiple * wildcards, including across slashes', () => {
	assert.equal(
		globMatch('https://example.com/*.html', 'https://example.com/page.html'),
		true
	);
	assert.equal(
		globMatch('https://example.com/*.html', 'https://example.com/page.htm'),
		false
	);
	assert.equal(
		globMatch(
			'https://example.com/*.html',
			'https://example.com/page.html/extra'
		),
		false
	);

	assert.equal(
		globMatch(
			'https://example.com/foo/*/bar',
			'https://example.com/foo/a/bar'
		),
		true
	);
	// A single * crosses '/' separators.
	assert.equal(
		globMatch(
			'https://example.com/foo/*/bar',
			'https://example.com/foo/a/b/bar'
		),
		true
	);
	assert.equal(
		globMatch('https://example.com/foo/*/bar', 'https://example.com/foo/bar'),
		false
	);
	assert.equal(
		globMatch(
			'https://example.com/foo/*/bar',
			'https://example.com/foo/a/baz'
		),
		false
	);

	assert.equal(
		globMatch(
			'https://example.com/*foo*bar*',
			'https://example.com/xfooybarz'
		),
		true
	);
	assert.equal(
		globMatch('https://example.com/*foo*bar*', 'https://example.com/xbarfoo'),
		false
	);

	// Unlike a match pattern's '*' scheme, a glob '*' matches any scheme.
	assert.equal(globMatch('*://example.com/*', 'ftp://example.com/file'), true);
	assert.equal(
		globMatch('*://*.example.com/*', 'https://www.example.com/foo'),
		true
	);
	assert.equal(
		globMatch('*://*.example.com/*', 'https://a.b.example.com/foo'),
		true
	);
	// The literal '.' before the host suffix is still required.
	assert.equal(
		globMatch('*://*.example.com/*', 'https://example.com/foo'),
		false
	);
	assert.equal(
		globMatch('*://*.example.com/*', 'https://badexample.com/foo'),
		false
	);
});

test('globMatch: characters other than * are literal, not regex', () => {
	// '.' matches only '.'
	assert.equal(
		globMatch('https://example.com/foo.html', 'https://example.com/foo.html'),
		true
	);
	assert.equal(
		globMatch('https://example.com/foo.html', 'https://example.com/fooXhtml'),
		false
	);
	// '?' matches only '?' (query strings are part of the full string)
	assert.equal(
		globMatch('https://example.com/foo?x=*', 'https://example.com/foo?x=1'),
		true
	);
	assert.equal(
		globMatch('https://example.com/foo?x=*', 'https://example.com/fooXx=1'),
		false
	);
	assert.equal(
		globMatch('https://example.com/foo?x=1', 'https://example.com/foo?x=12'),
		false
	);
	// Other regex metacharacters are literal too. The URL is
	// canonicalized (new URL(url).href) before matching, so characters
	// such as '^', '{' and '}' are percent-encoded in the test URL; the
	// pattern must use that percent-encoded form to match itself.
	const special = 'https://example.com/a+b(c)[d]$%5E%7Be%7D|f';
	assert.equal(globMatch(special, special), true);
	// The unencoded form does not match its own canonical href.
	assert.equal(
		globMatch('https://example.com/a+b(c)[d]$^{e}|f', 'https://example.com/a+b(c)[d]$^{e}|f'),
		false
	);
	assert.equal(
		globMatch(special, 'https://example.com/ab(c)[d]$^{e}|f'),
		false
	);
	assert.equal(
		globMatch('https://example.com/hello%20world/*', 'https://example.com/hello%20world/there'),
		true
	);
});

test('globMatch: scheme and host are insensitive, path is sensitive', () => {
	// Case may differ in the pattern...
	assert.equal(
		globMatch('HTTPS://EXAMPLE.COM/foo*', 'https://example.com/foobar'),
		true
	);
	// ...or in the URL...
	assert.equal(
		globMatch('https://example.com/foo*', 'HTTPS://EXAMPLE.COM/foobar'),
		true
	);
	// ...or in both, with mixed case.
	assert.equal(
		globMatch('HtTpS://ExAmPlE.cOm/Foo*', 'hTtPs://eXaMpLe.CoM/FooBar'),
		true
	);
	// The path stays case-sensitive.
	assert.equal(
		globMatch('https://example.com/Foo*', 'https://example.com/foobar'),
		false
	);
	assert.equal(
		globMatch('https://example.com/Foo*', 'https://example.com/FooBar'),
		true
	);
	// The query is part of the path portion, so it is case-sensitive too.
	assert.equal(
		globMatch('https://example.com/foo?Q=*', 'https://example.com/foo?q=1'),
		false
	);
	assert.equal(
		globMatch('https://example.com/foo?Q=*', 'https://example.com/foo?Q=1'),
		true
	);
	// Insensitivity does not blur different schemes or hosts.
	assert.equal(
		globMatch('http://EXAMPLE.com/*', 'https://example.com/foo'),
		false
	);
	assert.equal(
		globMatch('https://EXAMPLE.com/*', 'https://other.com/foo'),
		false
	);
	// Ports belong to the host portion: letters fold, digits must match.
	assert.equal(
		globMatch('http://EXAMPLE.com:8080/*', 'http://example.com:8080/foo'),
		true
	);
	assert.equal(
		globMatch('http://EXAMPLE.com:8080/*', 'http://example.com:9090/foo'),
		false
	);
	// Without a scheme, the segment before the first '/' is the host.
	assert.equal(globMatch('*.EXAMPLE.com/*', 'www.example.com/foo'), true);
	assert.equal(globMatch('EXAMPLE.COM/Foo*', 'example.com/FooBar'), true);
	assert.equal(globMatch('EXAMPLE.COM/Foo*', 'example.com/foobar'), false);
});

test('globMatch: invalid patterns and URLs are safe-false', () => {
	const invalidPatterns = [
		'',
		'   ',
		' https://example.com/*',
		'https://example.com/* ',
		'https://example.com/foo bar*',
		'https://exam ple.com/*',
		'https://example.com/*\t',
		'https://example.com/*\n',
		`https://example.com/${String.fromCharCode(1)}*`,
		'https://example.com\\*'
	];
	for (const pattern of invalidPatterns) {
		assert.doesNotThrow(() =>
			globMatch(pattern, 'https://example.com/foo')
		);
		assert.equal(
			globMatch(pattern, 'https://example.com/foo'),
			false,
			JSON.stringify(pattern)
		);
	}
	// A pattern that is invalid as a glob does not become valid just
	// because the URL contains the same offending characters.
	assert.equal(
		globMatch('https://example.com/foo bar*', 'https://example.com/foo barbaz'),
		false
	);

	const invalidUrls = ['', '   ', 'not a url'];
	for (const url of invalidUrls) {
		assert.doesNotThrow(() => globMatch('*', url));
		assert.equal(globMatch('*', url), false, JSON.stringify(url));
		assert.equal(globMatch('https://example.com/*', url), false);
	}
});

test('globMatch: URLs are canonicalized before matching, so formerly-invalid characters match', () => {
	// new URL(url).href percent-encodes spaces and NUL, strips tabs, and
	// treats a backslash as a path separator; the canonical href has no
	// invalid characters left, so even '*' matches these URLs.
	for (const url of [
		'https://example.com/foo bar',
		'https://example.com/foo\tbar',
		'https://example.com\\foo',
		`https://example.com/${String.fromCharCode(0)}bar`
	]) {
		assert.equal(globMatch('*', url), true, JSON.stringify(url));
	}
	// The canonical forms are what the pattern is matched against.
	assert.equal(globMatch('https://example.com/*', 'https://example.com/foo bar'), true);
	assert.equal(globMatch('https://example.com/foo%20bar', 'https://example.com/foo bar'), true);
	assert.equal(globMatch('https://example.com/foobar', 'https://example.com/foo\tbar'), true);
	assert.equal(globMatch('https://example.com/foo', 'https://example.com\\foo'), true);
	assert.equal(
		globMatch('https://example.com/%00bar', `https://example.com/${String.fromCharCode(0)}bar`),
		true
	);
	// A pattern containing those characters as authored is still invalid.
	assert.equal(globMatch('https://example.com/foo bar*', 'https://example.com/foo barbaz'), false);
});

test('globMatch: junk inputs never throw', () => {
	for (const junk of [null, undefined, 42, {}, [], true]) {
		assert.doesNotThrow(() => globMatch(junk, 'https://example.com/'));
		assert.equal(globMatch(junk, 'https://example.com/'), false);
		assert.doesNotThrow(() => globMatch('https://example.com/*', junk));
		assert.equal(globMatch('https://example.com/*', junk), false);
		assert.doesNotThrow(() => globMatch(junk, junk));
		assert.equal(globMatch(junk, junk), false);
	}
});

test('contentScriptUrlMatches: matches alone (match patterns)', () => {
	const spec = { matches: ['https://*.example.com/*'] };
	// Match-pattern semantics: '*.example.com' includes the bare host.
	assert.equal(contentScriptUrlMatches(spec, 'https://www.example.com/page'), true);
	assert.equal(contentScriptUrlMatches(spec, 'https://example.com/page'), true);
	assert.equal(contentScriptUrlMatches(spec, 'https://other.com/page'), false);
	assert.equal(contentScriptUrlMatches(spec, 'http://www.example.com/page'), false);

	const allUrls = { matches: ['<all_urls>'] };
	assert.equal(contentScriptUrlMatches(allUrls, 'https://example.com/'), true);
	assert.equal(contentScriptUrlMatches(allUrls, 'file:///etc/hosts'), true);
	assert.equal(contentScriptUrlMatches(allUrls, 'javascript:alert(1)'), false);
});

test('contentScriptUrlMatches: include_globs alone (globs)', () => {
	const spec = { include_globs: ['https://example.com/foo*'] };
	assert.equal(
		contentScriptUrlMatches(spec, 'https://example.com/foobar'),
		true
	);
	assert.equal(contentScriptUrlMatches(spec, 'https://example.com/bar'), false);

	const withEmptyMatches = { matches: [], include_globs: ['https://example.com/foo*'] };
	assert.equal(
		contentScriptUrlMatches(withEmptyMatches, 'https://example.com/foobar'),
		true
	);

	// Glob semantics differ from match patterns: the '.' before the host
	// suffix is literal, so the bare host does not match '*.example.com'.
	const hostGlob = { include_globs: ['https://*.example.com/*'] };
	assert.equal(
		contentScriptUrlMatches(hostGlob, 'https://www.example.com/page'),
		true
	);
	assert.equal(
		contentScriptUrlMatches(hostGlob, 'https://example.com/page'),
		false
	);

	// Scheme/host case folding applies to include_globs as well.
	const upper = { include_globs: ['HTTPS://EXAMPLE.COM/Foo*'] };
	assert.equal(
		contentScriptUrlMatches(upper, 'https://example.com/FooBar'),
		true
	);
	assert.equal(
		contentScriptUrlMatches(upper, 'https://example.com/foobar'),
		false
	);
});

test('contentScriptUrlMatches: matches and include_globs are alternatives', () => {
	const spec = {
		matches: ['https://a.example/*'],
		include_globs: ['https://b.example/foo*']
	};
	// Included by a match pattern only.
	assert.equal(contentScriptUrlMatches(spec, 'https://a.example/x'), true);
	// Included by a glob only.
	assert.equal(contentScriptUrlMatches(spec, 'https://b.example/foobar'), true);
	// Included by neither.
	assert.equal(contentScriptUrlMatches(spec, 'https://b.example/other'), false);
	assert.equal(contentScriptUrlMatches(spec, 'https://c.example/x'), false);
});

test('contentScriptUrlMatches: exclude_matches removes inclusions', () => {
	const spec = {
		matches: ['https://*.example.com/*'],
		exclude_matches: [
			'https://example.com/admin*',
			'https://*.example.com/private*'
		]
	};
	assert.equal(contentScriptUrlMatches(spec, 'https://www.example.com/page'), true);
	assert.equal(contentScriptUrlMatches(spec, 'https://example.com/page'), true);
	assert.equal(
		contentScriptUrlMatches(spec, 'https://example.com/admin/users'),
		false
	);
	assert.equal(
		contentScriptUrlMatches(spec, 'https://docs.example.com/private-notes'),
		false
	);
	assert.equal(contentScriptUrlMatches(spec, 'https://other.com/page'), false);

	// An exclude match pattern also blocks a glob inclusion.
	const globSpec = {
		include_globs: ['https://example.com/*'],
		exclude_matches: ['https://example.com/foo*']
	};
	assert.equal(contentScriptUrlMatches(globSpec, 'https://example.com/foo'), false);
	assert.equal(contentScriptUrlMatches(globSpec, 'https://example.com/bar'), true);
});

test('contentScriptUrlMatches: exclude_globs removes inclusions', () => {
	const spec = {
		matches: ['https://example.com/*'],
		exclude_globs: ['https://example.com/private*', '*://example.com/admin*']
	};
	assert.equal(contentScriptUrlMatches(spec, 'https://example.com/page'), true);
	assert.equal(
		contentScriptUrlMatches(spec, 'https://example.com/private-notes'),
		false
	);
	assert.equal(
		contentScriptUrlMatches(spec, 'https://example.com/adminpage'),
		false
	);

	// An exclude glob also blocks a match-pattern inclusion, with the
	// query treated as literal glob text.
	const querySpec = {
		matches: ['https://example.com/*'],
		exclude_globs: ['https://example.com/foo?x=*']
	};
	assert.equal(
		contentScriptUrlMatches(querySpec, 'https://example.com/foo?x=1'),
		false
	);
	assert.equal(
		contentScriptUrlMatches(querySpec, 'https://example.com/foo?y=1'),
		true
	);
});

test('contentScriptUrlMatches: no inclusion rule means false', () => {
	const url = 'https://example.com/page';
	assert.equal(contentScriptUrlMatches({}, url), false);
	assert.equal(contentScriptUrlMatches({ matches: [] }, url), false);
	assert.equal(contentScriptUrlMatches({ include_globs: [] }, url), false);
	assert.equal(
		contentScriptUrlMatches({ matches: [], include_globs: [] }, url),
		false
	);
	// Exclusions alone never include anything, matching or not.
	assert.equal(
		contentScriptUrlMatches(
			{ exclude_matches: ['https://other.example/*'] },
			url
		),
		false
	);
	assert.equal(
		contentScriptUrlMatches(
			{ exclude_globs: ['https://other.example/*'] },
			url
		),
		false
	);
	assert.equal(
		contentScriptUrlMatches(
			{ matches: [], exclude_matches: [], exclude_globs: [] },
			url
		),
		false
	);
});

test('contentScriptUrlMatches: invalid entries are skipped, never throw', () => {
	// Invalid inclusion entries do not prevent a later valid one matching.
	assert.equal(
		contentScriptUrlMatches(
			{ matches: ['not a pattern', '', 'https://example.com/*'] },
			'https://example.com/page'
		),
		true
	);
	assert.equal(
		contentScriptUrlMatches(
			{ include_globs: ['', 'https://example.com/foo bar*', 'https://example.com/foo*'] },
			'https://example.com/foobar'
		),
		true
	);
	// All-invalid inclusions match nothing.
	assert.equal(
		contentScriptUrlMatches(
			{ matches: ['not a pattern'], include_globs: [''] },
			'https://example.com/page'
		),
		false
	);
	// Invalid exclusions exclude nothing.
	assert.equal(
		contentScriptUrlMatches(
			{
				matches: ['https://example.com/*'],
				exclude_matches: ['not a pattern', ''],
				exclude_globs: ['   ', 'https://bad url/*']
			},
			'https://example.com/page'
		),
		true
	);
	// A '*' glob includes any valid URL, but not an invalid one.
	assert.equal(
		contentScriptUrlMatches({ include_globs: ['*'] }, 'https://example.com/'),
		true
	);
	assert.equal(contentScriptUrlMatches({ include_globs: ['*'] }, 'not a url'), false);
	assert.equal(contentScriptUrlMatches({ include_globs: ['*'] }, ''), false);
});

test('contentScriptUrlMatches: malformed specs and URLs are safe-false', () => {
	const url = 'https://example.com/page';
	for (const junkSpec of [null, undefined, 42, 'https://example.com/*', [], true]) {
		assert.doesNotThrow(() => contentScriptUrlMatches(junkSpec, url));
		assert.equal(contentScriptUrlMatches(junkSpec, url), false);
	}
	// Non-array rule fields are treated as absent.
	assert.doesNotThrow(() =>
		contentScriptUrlMatches({ matches: 'https://example.com/*' }, url)
	);
	assert.equal(
		contentScriptUrlMatches({ matches: 'https://example.com/*' }, url),
		false
	);
	assert.equal(
		contentScriptUrlMatches({ include_globs: 'https://example.com/*' }, url),
		false
	);
	assert.equal(
		contentScriptUrlMatches({ matches: 42, include_globs: {} }, url),
		false
	);

	const spec = { matches: ['https://example.com/*'], include_globs: ['*'] };
	for (const junkUrl of [null, undefined, 42, {}, [], '', 'not a url']) {
		assert.doesNotThrow(() => contentScriptUrlMatches(spec, junkUrl));
		assert.equal(contentScriptUrlMatches(spec, junkUrl), false);
	}
});
