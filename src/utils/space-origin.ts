import { spaceGamesUrl as configuredSpaceGamesUrl } from './proxyContext-generated/proxy-context-host.js';

export function spaceGamesUrl(origin = ''): string {
	return configuredSpaceGamesUrl(
		origin.trim() ? origin : 'https://gointospace.app'
	);
}

export function gamesBrowserUrl(lang: string, origin = ''): string {
	const locale = lang === 'jp' ? 'jp' : 'en_US';
	return `/${locale}/browser/?url=${encodeURIComponent(spaceGamesUrl(origin))}`;
}
