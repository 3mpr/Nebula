// External destinations open through the Superfission browser workspace, which
// only accepts absolute HTTP(S) URLs (see webUrl in browserData.ts).
export function browserDestUrl(lang: string, href: string): string {
	const locale = lang === 'jp' ? 'jp' : 'en_US';
	return `/${locale}/browser/?url=${encodeURIComponent(href)}`;
}

// Internal Superfission pages have sf:// addresses inside the workspace:
// sf://ai, sf://games, sf://catalog, sf://settings, … Deep links carry the
// sf:// destination in ?url= and the workspace resolves it package-relative.
export function sfDestUrl(lang: string, route: string): string {
	const locale = lang === 'jp' ? 'jp' : 'en_US';
	return `/${locale}/browser/?url=${encodeURIComponent(`sf://${route}`)}`;
}

// First-party app sections also open in the workspace as root-relative
// destinations resolved against the workspace document — never proxied.
export function appBrowserUrl(lang: string, path: string): string {
	if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
		throw new Error('App destinations must be root-relative paths.');
	}
	const locale = lang === 'jp' ? 'jp' : 'en_US';
	return `/${locale}/browser/?url=${encodeURIComponent(`/${locale}${path}`)}`;
}
