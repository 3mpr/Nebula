import { gzipSync } from 'node:zlib';
import {
	existsSync,
	readFileSync,
	readdirSync,
	writeFileSync
} from 'node:fs';
import { join, relative, sep } from 'node:path';

export const STATIC_FORMATS = [
	'svgz',
	'svg.gz',
	'xml',
	'svg',
	'xhtml',
	'xsl'
] as const;

export type StaticFormat = (typeof STATIC_FORMATS)[number];

const ROUTE_EXTENSION = /index\.(?:svgz|svg|xml|xhtml|xsl)\b/g;
const ROUTE_PATTERN = /\(\?:html\|(?:svgz|svg|xml|xhtml|xsl)\)/g;

/** Parse STATIC_FORMATS while rejecting typos that would silently produce a partial build. */
export function parseStaticFormats(value = process.env.STATIC_FORMATS): StaticFormat[] {
	if (!value?.trim()) return [...STATIC_FORMATS];
	const requested = value
		.split(/[\s,]+/)
		.filter(Boolean)
		.filter((format, index, formats) => formats.indexOf(format) === index);
	const invalid = requested.filter(
		(format): format is string => !(STATIC_FORMATS as readonly string[]).includes(format)
	);
	if (invalid.length > 0) {
		throw new Error(
			`Invalid STATIC_FORMATS value: ${invalid.join(', ')}. ` +
			`Expected one or more of ${STATIC_FORMATS.join(', ')}`
		);
	}
	return requested as StaticFormat[];
}

function routeSvgFiles(distDirectory: string): string[] {
	const routes: string[] = [];
	const visit = (directory: string) => {
		for (const entry of readdirSync(directory, { withFileTypes: true })) {
			const absolute = join(directory, entry.name);
			if (entry.isDirectory()) {
				visit(absolute);
			} else if (entry.isFile() && entry.name === 'index.svg') {
				routes.push(absolute);
			}
		}
	};
	visit(distDirectory);
	return routes.sort();
}

function rewriteRouteFormat(source: string, format: string): string {
	return source
		// Route links and the generated navigation entry point are both named
		// index.<format>. Do not rewrite unrelated assets such as favicon.svg.
		.replace(ROUTE_EXTENSION, `index.${format}`)
		// The SVG navigation shim also contains a route-extension regexp.
		.replace(ROUTE_PATTERN, `(?:html|${format})`);
}

function withBlankScreen(svg: string): string {
	if (svg.includes('id="blank-screen"')) return svg;
	const overlay = `
  <rect xmlns="http://www.w3.org/2000/svg" id="blank-screen" x="0" y="0" width="100%" height="100%" fill="#ffffff"/>
  <script xmlns="http://www.w3.org/2000/svg"><![CDATA[
(function () {
  var blank = document.getElementById("blank-screen");
  if (!blank) return;
  setTimeout(function () {
    if (blank.parentNode) blank.parentNode.removeChild(blank);
  }, 5000);
})();
  ]]></script>`;
	const closingTag = /<\/svg>\s*$/i;
	if (!closingTag.test(svg)) throw new Error('Static SVG route has no closing </svg> element');
	return svg.replace(closingTag, `${overlay}\n</svg>`);
}

function generatedDocument(sourceSvgz: string, format: Exclude<StaticFormat, 'svgz' | 'svg.gz'>): Buffer {
	const content = rewriteRouteFormat(sourceSvgz, format);
	return Buffer.from(
		`<?xml version="1.0" encoding="UTF-8"?>\n` +
			`<!-- Generated from the matching compressed SVG source by Superfission's static format builder. Do not edit by hand. -->` +
			content,
		'utf8'
	);
}

export interface StaticFormatBuildResult {
	formats: StaticFormat[];
	routes: string[];
	files: string[];
}

/**
 * Emit alternate static route formats from the final, scrubbed SVG routes.
 *
 * The compressed SVGZ document is the canonical source for every alternate
 * extension. This keeps each format's internal navigation self-contained and
 * makes `.svg.gz` an exact byte-for-byte mirror of `.svgz`.
 */
export function emitStaticRouteFormats(
	distDirectory: string,
	formats = parseStaticFormats()
): StaticFormatBuildResult {
	if (!existsSync(distDirectory)) throw new Error(`Static output directory does not exist: ${distDirectory}`);
	const routes = routeSvgFiles(distDirectory);
	if (routes.length === 0) throw new Error(`No static index.svg routes found in ${distDirectory}`);
	const files: string[] = [];

	for (const route of routes) {
		const routeSvg = withBlankScreen(readFileSync(route, 'utf8'));
		const sourceSvgz = rewriteRouteFormat(routeSvg, 'svgz');
		const routeBase = route.slice(0, -'svg'.length);

		for (const format of formats) {
			const destination = format === 'svgz'
				? `${routeBase}svgz`
				: format === 'svg.gz'
					? `${routeBase}svg.gz`
					: `${routeBase}${format}`;
			const bytes = format === 'svgz' || format === 'svg.gz'
				? gzipSync(Buffer.from(sourceSvgz, 'utf8'), { level: 9, mtime: 0 })
				: generatedDocument(sourceSvgz, format);
			writeFileSync(destination, bytes);
			files.push(relative(distDirectory, destination).split(sep).join('/'));
		}
	}

	return { formats, routes: routes.map(route => relative(distDirectory, route).split(sep).join('/')), files };
}
