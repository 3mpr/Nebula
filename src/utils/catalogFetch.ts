import { CATALOG_ORIGIN, STATIC_MARKETPLACE } from 'astro:env/client';
import { Marketplace } from './marketplace';

type MediaAttribute = 'data-catalog-src' | 'data-catalog-bg';
interface CatalogMedia {
	element: HTMLElement;
	attribute: MediaAttribute;
	path: string;
	url?: string;
	loading?: Promise<void>;
}

const media = new Map<HTMLElement, Map<MediaAttribute, CatalogMedia>>();
const objectUrls = new Set<string>();
let intersectionObserver: IntersectionObserver | undefined;
let removalObserver: MutationObserver | undefined;
let lifecycleBound = false;
let mediaGeneration = 0;

function releaseObjectUrl(url?: string): void {
	if (url && objectUrls.delete(url)) URL.revokeObjectURL(url);
}

function clearCatalogMedia(): void {
	mediaGeneration++;
	intersectionObserver?.disconnect();
	intersectionObserver = undefined;
	removalObserver?.disconnect();
	removalObserver = undefined;
	media.clear();
	for (const url of objectUrls) URL.revokeObjectURL(url);
	objectUrls.clear();
}

function bindMediaLifecycle(): void {
	if (lifecycleBound) return;
	lifecycleBound = true;
	document.addEventListener('astro:before-swap', clearCatalogMedia);
	window.addEventListener('pagehide', clearCatalogMedia);
	window.addEventListener('pageshow', event => {
		// A cached document still contains its old blob: src attributes. Resolve
		// them again after pagehide revoked the previous page's resources.
		if (event.persisted) void applyCatalogMedia();
	});
}

function observeMediaRemoval(): void {
	if (removalObserver || typeof MutationObserver === 'undefined') return;
	removalObserver = new MutationObserver(records => {
		// Text updates and pagination links cannot detach tracked media. Avoid
		// rescanning a large catalog for every unrelated text/leaf mutation.
		const removedSubtree = records.some(record => Array.from(record.removedNodes).some(node =>
			node.nodeType === 1 && (media.has(node as HTMLElement) || (node as Element).childElementCount > 0)
		));
		if (!removedSubtree) return;
		for (const [element, sources] of media) {
			if (element.isConnected) continue;
			intersectionObserver?.unobserve(element);
			for (const source of sources.values()) releaseObjectUrl(source.url);
			media.delete(element);
		}
		if (!media.size) {
			intersectionObserver?.disconnect();
			intersectionObserver = undefined;
			removalObserver?.disconnect();
			removalObserver = undefined;
		}
	});
	removalObserver.observe(document.documentElement, { childList: true, subtree: true });
}

function isCurrentMedia(source: CatalogMedia): boolean {
	return source.element.isConnected &&
		media.get(source.element)?.get(source.attribute) === source &&
		source.element.getAttribute(source.attribute) === source.path;
}

function loadMedia(source: CatalogMedia): Promise<void> {
	if (source.loading) return source.loading;
	if (source.url || !isCurrentMedia(source)) return Promise.resolve();
	source.loading = (async () => {
		try {
			const url = await catalogImage(source.path);
			// Removed/replaced cards and late navigation responses cannot retain
			// blobs or overwrite a newer image on the same element.
			if (!isCurrentMedia(source)) {
				releaseObjectUrl(url);
				return;
			}
			source.url = url;
			if (source.attribute === 'data-catalog-src') {
				(source.element as HTMLImageElement | HTMLVideoElement).src = url;
			} else {
				source.element.style.backgroundImage = `url("${url}")`;
			}
		} catch (error) {
			console.warn('[catalog] media could not be loaded', error);
		} finally {
			source.loading = undefined;
		}
	})();
	return source.loading;
}

// Marketplace fetching that works in BOTH deploy modes:
//   - Server/SSR deploy: CATALOG_ORIGIN is empty → fetch same-origin `/api/*`.
//   - Static deploy: CATALOG_ORIGIN points at a live Superfission origin → route the
//     request through the libcurl proxy (`window.client`) so it isn't blocked
//     by CORS.
//
// `path` is an absolute marketplace path, e.g. "/api/catalog-assets?page=1"
// or "/api/packages/com.nebula.oled".

function base(): string {
	return (CATALOG_ORIGIN || '').replace(/\/$/, '');
}

// Absolute URL for a marketplace path against the configured origin (or
// same-origin when unset). Suitable for <img>/<link>/<video> src attributes
// (cross-origin static assets load without CORS).
export function catalogUrl(path: string): string {
	const origin = base();
	return origin ? origin + path : path;
}

// Fetch JSON/text from the marketplace API. Uses the libcurl proxy for a
// cross-origin (static) catalog, else a normal same-origin fetch.
export async function catalogFetch(path: string): Promise<Response> {
	// The page's libcurl message bridge must be installed before the worker
	// receives an API request (notably on cold Astro page-load).
	if (STATIC_MARKETPLACE) {
		await Marketplace.ready();
		return fetch(path);
	}
	const origin = base();
	if (!origin) return fetch(path);
	const url = origin + path;
	const client = (
		window as unknown as {
			client?: { fetch?: (u: string) => Promise<Response> };
		}
	).client;
	if (client && typeof client.fetch === 'function') return client.fetch(url);
	// Fallback: a direct cross-origin fetch (may hit CORS, but better than
	// silently failing if the proxy client isn't up yet).
	return fetch(url);
}

// Resolve a catalog media asset (image/video) to a URL that is safe to put in
// an <img>/<video> src or CSS background. On a cross-origin (static) catalog we
// fetch the bytes through the proxy client (libcurl transport) and hand back a
// same-origin `blob:` URL — a direct cross-origin request is blocked by the
// page's COEP `require-corp` isolation. Same-origin catalogs return the path
// unchanged. Falls back to the direct URL if the proxy client isn't ready.
export async function catalogImage(path: string): Promise<string> {
	if (STATIC_MARKETPLACE) {
		await Marketplace.ready();
		return path;
	}
	const origin = base();
	if (!origin) return path;
	const url = origin + path;
	const client = (
		window as unknown as {
			client?: { fetch?: (u: string) => Promise<Response> };
		}
	).client;
	if (client && typeof client.fetch === 'function') {
		bindMediaLifecycle();
		const generation = mediaGeneration;
		try {
			const res = await client.fetch(url);
			if (!res.ok) throw new Error(`Catalog media request failed (${res.status})`);
			const blob = await res.blob();
			if (generation !== mediaGeneration) return url;
			const objectUrl = URL.createObjectURL(blob);
			objectUrls.add(objectUrl);
			return objectUrl;
		} catch (e) {
			console.warn('[catalog] image proxy failed; using direct URL', e);
		}
	}
	return url;
}

// Resolve media near the viewport, not every image on a long/filtered page.
// Native loading="lazy" alone cannot defer our proxy fetch/blob conversion.
// Repeated calls reuse pending/loaded elements. Without IntersectionObserver,
// load immediately so catalog media remains available in older browsers.
export async function applyCatalogMedia(
	root: ParentNode = document
): Promise<void> {
	bindMediaLifecycle();
	const pending: Promise<void>[] = [];
	for (const element of root.querySelectorAll<HTMLElement>('[data-catalog-src], [data-catalog-bg]')) {
		if (!element.isConnected) continue;
		for (const attribute of ['data-catalog-src', 'data-catalog-bg'] as const) {
			const path = element.getAttribute(attribute);
			const sources = media.get(element) ?? new Map<MediaAttribute, CatalogMedia>();
			const previous = sources.get(attribute);
			if (previous?.path === path && (previous.url || previous.loading)) {
				if (previous.loading) pending.push(previous.loading);
				continue;
			}
			if (previous?.path !== path) {
				releaseObjectUrl(previous?.url);
				sources.delete(attribute);
			}
			if (!path) continue;
			const source = previous?.path === path ? previous : { element, attribute, path };
			sources.set(attribute, source);
			media.set(element, sources);
			observeMediaRemoval();
			if (typeof IntersectionObserver === 'undefined') {
				pending.push(loadMedia(source));
			} else {
				intersectionObserver ??= new IntersectionObserver(entries => {
					for (const entry of entries) {
						if (!entry.isIntersecting) continue;
						// A filter may hide a card after an intersection was queued.
						// Reset observation so showing it again gets a fresh entry.
						if ((entry.target as HTMLElement).closest('[hidden]')) {
							intersectionObserver?.unobserve(entry.target);
							intersectionObserver?.observe(entry.target);
							continue;
						}
						intersectionObserver?.unobserve(entry.target);
						for (const source of media.get(entry.target as HTMLElement)?.values() ?? []) {
							void loadMedia(source);
						}
					}
				}, { rootMargin: '200px' });
				intersectionObserver.observe(element);
			}
		}
	}
	await Promise.all(pending);
}

export { CATALOG_ORIGIN };
