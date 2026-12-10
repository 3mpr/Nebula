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

// Resolve an anchor's href to the destination Superfission should open in
// its own browser workspace, or null when the link should behave normally.
// External HTTP(S) links open through the proxy; same-origin
// /<locale>/browser/?url=… deep links (partner/Discord CTAs) unwrap to
// their ?url= destination (https://…, sf://…, or a root-relative path).
export function browserLinkDestination(href: string, currentOrigin: string): string | null {
	try {
		const url = new URL(href, currentOrigin);
		if (url.protocol === 'sf:') return url.href;
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
		if (url.origin === currentOrigin) {
			// Match root-hosted (/en_US/browser/), CDN-prefixed
			// (/gh/owner/repo@sha/dist/en_US/browser/), and static format
			// variants (/en_US/browser/index.svg, index.xml, index.html).
			if (/(?:^|\/)(?:en_US|jp)\/browser(?:\/(?:index\.[a-z0-9]+)?)?$/i.test(url.pathname)) {
				const dest = url.searchParams.get('url')?.trim();
				return dest || null;
			}
			return null;
		}
		return url.href;
	} catch {
		return null;
	}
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
