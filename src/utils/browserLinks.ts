import { browserLinkDestination } from './browserLink';

// Superfission is the browser: external links never escape to a real new
// tab. On standalone first-party pages a plain click on an external (or
// workspace deep-link) anchor navigates this tab to the Superfission
// browser workspace with that destination. Inside the workspace itself
// the workspace element handles clicks (opening a workspace tab); inside
// an embedded first-party iframe the click is posted to the parent
// workspace, which opens a workspace tab. Modifier/middle clicks keep
// their native behavior as an escape hatch on standalone pages.
export function initSuperfissionBrowserLinks(win: Window = window): void {
	const holder = win as Window & { __sfBrowserLinksInit?: boolean };
	if (holder.__sfBrowserLinksInit) return;
	holder.__sfBrowserLinksInit = true;

	win.document.addEventListener('click', (event) => {
		if (event.defaultPrevented || event.button !== 0) return;
		if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
		const target = event.target as Element | null;
		const anchor = target?.closest?.<HTMLAnchorElement>('a[href]');
		if (!anchor || anchor.hasAttribute('download')) return;
		// Inside the workspace the workspace capture handler owns links.
		if (anchor.closest('nebula-browser')) return;
		const dest = browserLinkDestination(anchor.href, win.location.origin);
		if (!dest) return;
		event.preventDefault();
		try {
			if (win.self !== win.top) {
				// Embedded first-party page: ask the parent workspace to
				// open a browser-in-browser tab.
				win.parent.postMessage({ type: 'superfission-open-tab', url: dest }, win.location.origin);
				return;
			}
		} catch {
			// Cross-origin parents are never expected here; fall through
			// to same-tab workspace navigation.
		}
		const locale = /^\/jp\//.test(win.location.pathname) ? 'jp' : 'en_US';
		try {
			win.location.assign(`/${locale}/browser/?url=${encodeURIComponent(dest)}`);
		} catch {
			win.location.href = `/${locale}/browser/?url=${encodeURIComponent(dest)}`;
		}
	});
}
