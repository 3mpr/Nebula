// External destinations open through the Nebula browser workspace, which
// only accepts absolute HTTP(S) URLs (see webUrl in browserData.ts).
export function browserDestUrl(lang: string, href: string): string {
	const locale = lang === 'jp' ? 'jp' : 'en_US';
	return `/${locale}/browser/?url=${encodeURIComponent(href)}`;
}

// First-party app sections (currently only the AI chat page) also open in the
// workspace, as a root-relative destination the workspace resolves against
// its own origin and loads in a plain same-origin tab — never proxied.
// No origin is baked in, so static/SVG hosting keeps working.
export function appBrowserUrl(lang: string, path: string): string {
	if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\')) {
		throw new Error('App destinations must be root-relative paths.');
	}
	const locale = lang === 'jp' ? 'jp' : 'en_US';
	return `/${locale}/browser/?url=${encodeURIComponent(`/${locale}${path}`)}`;
}
