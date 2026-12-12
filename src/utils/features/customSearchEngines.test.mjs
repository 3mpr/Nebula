import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
	BUILT_IN_SEARCH_ENGINES,
	buildSearchUrl,
	mergeWithBuiltIns,
	parseKeywordQuery,
	parseSearchEngines,
	resolveKeywordSearch,
	sanitizeSearchEngine,
	searchEngineHomepageUrl,
	searchEngineSuggestions,
} from './customSearchEngines.ts';

test('built-in engines are valid and cover g/ddg/bing/yt/wiki', () => {
	assert.deepEqual(
		BUILT_IN_SEARCH_ENGINES.map((engine) => engine.keyword),
		['g', 'ddg', 'bing', 'yt', 'wiki']
	);
	assert.deepEqual(BUILT_IN_SEARCH_ENGINES[0], {
		keyword: 'g',
		name: 'Google',
		urlTemplate: 'https://www.google.com/search?q=%s',
	});
	for (const engine of BUILT_IN_SEARCH_ENGINES) {
		assert.deepEqual(sanitizeSearchEngine(engine), engine, engine.keyword);
		assert.ok(buildSearchUrl(engine, 'cats'), engine.keyword);
	}
	assert.deepEqual(parseSearchEngines(BUILT_IN_SEARCH_ENGINES), [
		...BUILT_IN_SEARCH_ENGINES,
	]);
});

test('parseKeywordQuery splits the first token and lowercases the keyword', () => {
	assert.deepEqual(parseKeywordQuery('yt cats and dogs'), {
		keyword: 'yt',
		query: 'cats and dogs',
	});
	assert.deepEqual(parseKeywordQuery('  YT\tCats   &  Dogs  '), {
		keyword: 'yt',
		query: 'Cats   &  Dogs',
	});
	assert.deepEqual(parseKeywordQuery('yt'), { keyword: 'yt', query: '' });
	assert.deepEqual(parseKeywordQuery('g cats'), { keyword: 'g', query: 'cats' });
	assert.equal(parseKeywordQuery(''), null);
	assert.equal(parseKeywordQuery('   '), null);
	assert.equal(parseKeywordQuery('example.com cats'), null);
	assert.equal(parseKeywordQuery('yt! cats'), null);
});

test('resolve encodes spaces, &, and other reserved characters in the query', () => {
	const youtube = resolveKeywordSearch('yt cats & dogs', BUILT_IN_SEARCH_ENGINES);
	assert.equal(youtube.engine.keyword, 'yt');
	assert.equal(youtube.query, 'cats & dogs');
	assert.equal(
		youtube.url,
		'https://www.youtube.com/results?search_query=cats%20%26%20dogs'
	);

	const google = resolveKeywordSearch('g a+b?c=d', BUILT_IN_SEARCH_ENGINES);
	assert.equal(google.url, 'https://www.google.com/search?q=a%2Bb%3Fc%3Dd');

	const engine = BUILT_IN_SEARCH_ENGINES[0];
	assert.equal(
		buildSearchUrl(engine, 'cats & dogs'),
		'https://www.google.com/search?q=cats%20%26%20dogs'
	);
	assert.equal(buildSearchUrl(engine, ''), null);
	assert.equal(buildSearchUrl(engine, '   '), null);
});

test('keyword-only input resolves to the pre-query base URL', () => {
	const youtube = resolveKeywordSearch('yt', BUILT_IN_SEARCH_ENGINES);
	assert.equal(youtube.query, '');
	assert.equal(youtube.url, 'https://www.youtube.com/results');

	assert.equal(
		resolveKeywordSearch('g', BUILT_IN_SEARCH_ENGINES).url,
		'https://www.google.com/search'
	);
	assert.equal(
		resolveKeywordSearch('ddg', BUILT_IN_SEARCH_ENGINES).url,
		'https://duckduckgo.com/'
	);
	assert.equal(
		resolveKeywordSearch('wiki', BUILT_IN_SEARCH_ENGINES).url,
		'https://en.wikipedia.org/w/index.php'
	);
	assert.equal(
		searchEngineHomepageUrl(BUILT_IN_SEARCH_ENGINES[0]),
		'https://www.google.com/search'
	);

	const pathEngines = parseSearchEngines([
		{
			keyword: 'ex',
			name: 'Example',
			urlTemplate: 'https://example.com/wiki/%s',
		},
		{
			keyword: 'lang',
			name: 'Lang',
			urlTemplate: 'https://example.com/search?lang=en&q=%s',
		},
	]);
	assert.equal(
		resolveKeywordSearch('ex', pathEngines).url,
		'https://example.com/wiki/'
	);
	// Query parameters before %s are cut at the first "?".
	assert.equal(
		resolveKeywordSearch('lang', pathEngines).url,
		'https://example.com/search'
	);
});

test('unknown keywords do not resolve, uppercase keywords do', () => {
	assert.equal(resolveKeywordSearch('nope cats', BUILT_IN_SEARCH_ENGINES), null);
	assert.equal(resolveKeywordSearch('ytcats', BUILT_IN_SEARCH_ENGINES), null);
	assert.equal(resolveKeywordSearch('', BUILT_IN_SEARCH_ENGINES), null);
	assert.equal(resolveKeywordSearch('!!! cats', BUILT_IN_SEARCH_ENGINES), null);

	const upper = resolveKeywordSearch('YT Cats', BUILT_IN_SEARCH_ENGINES);
	assert.equal(upper.engine.keyword, 'yt');
	assert.equal(upper.query, 'Cats');
	assert.equal(
		upper.url,
		'https://www.youtube.com/results?search_query=Cats'
	);
	assert.equal(
		resolveKeywordSearch('Wiki cats', BUILT_IN_SEARCH_ENGINES).engine.keyword,
		'wiki'
	);
});

test('custom engines override built-ins with the same keyword', () => {
	const merged = mergeWithBuiltIns([
		{
			keyword: 'YT',
			name: 'My Tube',
			urlTemplate: 'https://tube.example/search?q=%s',
		},
		{
			keyword: 'ex',
			name: 'Example',
			urlTemplate: 'https://example.com/?q=%s',
		},
	]);
	assert.equal(merged.length, 6);
	assert.deepEqual(merged[0], {
		keyword: 'yt',
		name: 'My Tube',
		urlTemplate: 'https://tube.example/search?q=%s',
	});
	assert.equal(merged.filter((engine) => engine.keyword === 'yt').length, 1);
	assert.equal(
		resolveKeywordSearch('yt cats', merged).url,
		'https://tube.example/search?q=cats'
	);
	// Untouched built-ins are still appended.
	assert.ok(merged.some((engine) => engine.keyword === 'g'));
	assert.ok(merged.some((engine) => engine.keyword === 'wiki'));
});

test('invalid templates and entries are dropped', () => {
	const parsed = parseSearchEngines([
		{
			keyword: 'a1',
			name: 'No placeholder',
			urlTemplate: 'https://example.com/search?q=foo',
		},
		{
			keyword: 'a2',
			name: 'Script',
			urlTemplate: 'javascript:alert(%s)',
		},
		{
			keyword: 'a3',
			name: 'Credentials',
			urlTemplate: 'https://user:pass@example.com/?q=%s',
		},
		{
			keyword: 'a4',
			name: 'User only',
			urlTemplate: 'https://user@example.com/?q=%s',
		},
		{
			keyword: 'a5',
			name: 'FTP',
			urlTemplate: 'ftp://example.com/?q=%s',
		},
		{
			keyword: 'a6',
			name: 'Relative',
			urlTemplate: '/search?q=%s',
		},
		{
			keyword: 'a7',
			name: 'Space in template',
			urlTemplate: 'https://example.com/search?q=%s extra',
		},
		{ keyword: '-bad', name: 'Bad keyword', urlTemplate: 'https://example.com/?q=%s' },
		{ keyword: 'bad!', name: 'Bad keyword', urlTemplate: 'https://example.com/?q=%s' },
		{ keyword: 'a'.repeat(17), name: 'Long keyword', urlTemplate: 'https://example.com/?q=%s' },
		{ keyword: 'long', name: 'x'.repeat(49), urlTemplate: 'https://example.com/?q=%s' },
		{ keyword: 'noname', name: '   ', urlTemplate: 'https://example.com/?q=%s' },
		{ keyword: 'missing' },
		null,
		'nope',
		42,
		[],
		{
			keyword: 'ok',
			name: 'OK',
			urlTemplate: 'https://example.com/?q=%s',
		},
	]);
	assert.deepEqual(parsed, [
		{ keyword: 'ok', name: 'OK', urlTemplate: 'https://example.com/?q=%s' },
	]);

	// Plain http (including localhost) is allowed; every %s is replaced.
	const local = parseSearchEngines([
		{
			keyword: 'dev',
			name: 'Local',
			urlTemplate: 'http://localhost:3000/search?a=%s&b=%s',
		},
	]);
	assert.equal(local.length, 1);
	assert.equal(
		buildSearchUrl(local[0], 'cats & dogs'),
		'http://localhost:3000/search?a=cats%20%26%20dogs&b=cats%20%26%20dogs'
	);
});

test('parse sanitizes, dedupes first-wins, caps at 50, and accepts JSON', () => {
	const parsed = parseSearchEngines([
		{
			keyword: 'EX',
			name: '  Example   Search  ',
			urlTemplate: '  https://example.com/?q=%s  ',
		},
		{
			keyword: 'ex',
			name: 'Duplicate',
			urlTemplate: 'https://dupe.example/?q=%s',
		},
	]);
	assert.deepEqual(parsed, [
		{
			keyword: 'ex',
			name: 'Example Search',
			urlTemplate: 'https://example.com/?q=%s',
		},
	]);

	const many = Array.from({ length: 60 }, (_, i) => ({
		keyword: `k${i}`,
		name: `Engine ${i}`,
		urlTemplate: 'https://example.com/?q=%s',
	}));
	const capped = parseSearchEngines(many);
	assert.equal(capped.length, 50);
	assert.equal(capped.at(-1).keyword, 'k49');

	assert.deepEqual(parseSearchEngines(null), []);
	assert.deepEqual(parseSearchEngines({}), []);
	assert.deepEqual(parseSearchEngines('not json'), []);
	assert.equal(
		parseSearchEngines(
			JSON.stringify([
				{
					keyword: 'ex',
					name: 'Example',
					urlTemplate: 'https://example.com/?q=%s',
				},
			])
		).length,
		1
	);
});

test('suggestions match prefix-related keywords from the first token', () => {
	const keywordsOf = (input, engines = BUILT_IN_SEARCH_ENGINES) =>
		searchEngineSuggestions(input, engines).map((engine) => engine.keyword);

	assert.deepEqual(keywordsOf('y'), ['yt']);
	assert.deepEqual(keywordsOf('yt cats'), ['yt']);
	assert.deepEqual(keywordsOf('YT'), ['yt']);
	assert.deepEqual(keywordsOf('w'), ['wiki']);
	assert.deepEqual(keywordsOf('wiki cats'), ['wiki']);
	assert.deepEqual(keywordsOf('g'), ['g']);
	assert.deepEqual(keywordsOf('unknown'), []);
	assert.deepEqual(keywordsOf(''), []);
	assert.deepEqual(keywordsOf('   '), []);

	const many = parseSearchEngines(
		Array.from({ length: 8 }, (_, i) => ({
			keyword: `a${i}`,
			name: `A${i}`,
			urlTemplate: 'https://example.com/?q=%s',
		}))
	);
	assert.equal(searchEngineSuggestions('a', many).length, 5);
});
