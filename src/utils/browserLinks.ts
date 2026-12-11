import { browserLinkDestination } from './browserLink';

type AstroNavigateOptions = { history?: 'auto' | 'push' | 'replace' };
type AstroNavigate = (href: string, options?: AstroNavigateOptions) => Promise<void> | void;
type BrowserLinksWindow = Window & {
	__sfBrowserLinksInit?: boolean;
	// Test seam: injected navigate implementations (fake windows in
	// node/jsdom cannot resolve `astro:transitions/client`).
	__sfNavigate?: AstroNavigate;
	__sfAstroNavigate?: AstroNavigate;
};

// Lazily loaded Astro client-router navigate(), cached per window. Loaded
// with a dynamic import inside the handler (never a static top-level
// import) so importing this module outside the Astro/Vite build — e.g.
// node/jsdom tests — still works; failures fall back to location.assign.
const navigateCache = new WeakMap<Window, AstroNavigate>();
const navigateLoads = new WeakMap<Window, Promise<AstroNavigate | null>>();
const navigateUnavailable = new WeakSet<Window>();

function injectedNavigate(win: Window): AstroNavigate | null {
	const holder = win as BrowserLinksWindow;
	const globals = globalThis as unknown as BrowserLinksWindow;
	const fn = holder.__sfNavigate ?? holder.__sfAstroNavigate ?? globals.__sfAstroNavigate ?? globals.__sfNavigate;
	return typeof fn === 'function' ? fn : null;
}

function loadAstroNavigate(win: Window): Promise<AstroNavigate | null> {
	const injected = injectedNavigate(win);
	if (injected) {
		navigateUnavailable.delete(win);
		navigateCache.set(win, injected);
		return Promise.resolve(injected);
	}
	const cached = navigateCache.get(win);
	if (cached) return Promise.resolve(cached);
	if (navigateUnavailable.has(win)) return Promise.resolve(null);
	let pending = navigateLoads.get(win);
	if (!pending) {
		pending = import('astro:transitions/client')
			.then((mod) => {
				const fn = (mod as { navigate?: unknown }).navigate;
				if (typeof fn === 'function') {
					const navigate = fn as AstroNavigate;
					navigateCache.set(win, navigate);
					return navigate;
				}
				navigateUnavailable.add(win);
				return null;
			})
			.catch(() => {
				navigateUnavailable.add(win);
				return null;
			});
		navigateLoads.set(win, pending);
	}
	return pending;
}

function isEmbedded(win: Window): boolean {
	try {
		return win.self !== win.top;
	} catch {
		// An inaccessible top window must be treated as embedded: never
		// navigate this frame away from an unknown parent context.
		return true;
	}
}

function fallbackNavigate(win: Window, url: string): void {
	try {
		win.location.assign(url);
	} catch {
		try {
			win.location.href = url;
		} catch {}
	}
}

function softNavigate(win: Window, url: string, navigate: AstroNavigate): void {
	try {
		const result = navigate(url, { history: 'push' });
		if (result && typeof (result as Promise<void>).catch === 'function') {
			void (result as Promise<void>).catch(() => fallbackNavigate(win, url));
		}
	} catch {
		fallbackNavigate(win, url);
	}
}

// Superfission is the browser: external links never escape to a real new
// tab. On standalone first-party pages a plain click on an external (or
// workspace deep-link) anchor soft-navigates this tab to the Superfission
// browser workspace with that destination via Astro's client router when
// available (no full document reload), falling back to location.assign.
// Inside the workspace itself the workspace element handles clicks
// (opening a workspace tab); inside an embedded first-party iframe the
// click is posted to the parent workspace, which opens a workspace tab —
// embedded frames never navigate themselves. Same-origin internal links
// (no destination) are left alone so the ClientRouter (top-level or
// in-frame) soft-swaps them. Modifier/middle clicks keep their native
// behavior as an escape hatch on standalone pages.
export function initSuperfissionBrowserLinks(win: Window = window): void {
	const holder = win as BrowserLinksWindow;
	if (holder.__sfBrowserLinksInit) return;
	holder.__sfBrowserLinksInit = true;

	// Warm the router-navigate cache on standalone pages so the first
	// intercepted click can soft-navigate synchronously.
	if (!isEmbedded(win)) void loadAstroNavigate(win);

	win.document.addEventListener('click', (event) => {
		// Router-first: Astro's client router registers its document
		// listener before this bubble handler and preventDefaults the
		// same-origin soft navigations it handles, so those (and any
		// intentional data-astro-reload links markup keeps, which the
		// router leaves native) are not intercepted here.
		if (event.defaultPrevented || event.button !== 0) return;
		if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
		const target = event.target as Element | null;
		const anchor = target?.closest?.<HTMLAnchorElement>('a[href]');
		if (!anchor || anchor.hasAttribute('download')) return;
		// Inside the workspace the workspace capture handler owns links.
		if (anchor.closest('nebula-browser')) return;
		const dest = browserLinkDestination(anchor.href, win.location.origin);
		if (!dest) {
			// When embedded inside a workspace tab, clicking a bare
			// /<locale>/browser/ link (no ?url=) must open a new tab in the
			// parent workspace instead of nesting a second browser inside
			// the iframe.
			if (isEmbedded(win)) {
				try {
					const parsed = new URL(anchor.href, win.location.href);
					if (
						parsed.origin === win.location.origin &&
						/(?:^|\/)(?:en_US|jp)\/browser(?:\/(?:index\.[a-z0-9]+)?)?$/i.test(parsed.pathname)
					) {
						event.preventDefault();
						win.parent.postMessage({ type: 'superfission-open-tab', url: 'sf://browser' }, win.location.origin);
					}
				} catch {}
			}
			return;
		}
		event.preventDefault();
		if (isEmbedded(win)) {
			// Embedded first-party page: ask the parent workspace to
			// open a browser-in-browser tab. This covers external
			// destinations and unwrapped /browser/?url= deep links
			// (https, sf://…, or root-relative internal pages), which
			// the workspace resolves in a new tab. Never assign here:
			// the frame itself only soft-swaps via its own router.
			try {
				win.parent.postMessage({ type: 'superfission-open-tab', url: dest }, win.location.origin);
			} catch {
				// Cross-origin parents are never expected here; drop the
				// click rather than navigating the embedded frame away.
			}
			return;
		}
		const pathname = win.location.pathname || '/';
		const localeMatch = /^(.*?\/)?(en_US|jp)(?:\/|$)/.exec(pathname);
		const prefix = localeMatch?.[1] ?? '/';
		const locale = localeMatch?.[2] ?? 'en_US';
		const extMatch = /\/index\.(xml|svgz|svg\.gz|svg|xhtml|xsl|html)$/i.exec(pathname);
		const suffix = extMatch ? `index.${extMatch[1]}` : '';
		const url = `${prefix}${locale}/browser/${suffix}?url=${encodeURIComponent(dest)}`;
		const navigate = injectedNavigate(win) ?? navigateCache.get(win);
		if (navigate) {
			softNavigate(win, url, navigate);
			return;
		}
		void loadAstroNavigate(win).then((loaded) => {
			if (loaded) softNavigate(win, url, loaded);
			else fallbackNavigate(win, url);
		});
	});
}
