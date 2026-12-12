import type { ProxyTransport } from '@mercuryworkshop/proxy-transports';
import { wrapTransportWithFallback } from './transportFallback';
import { defaultStore } from './storage';
import { SettingsVals, genWispServer, preferredWispServer, resolveWispServer, WispServers } from './values';

export type WispChoice = 'default' | 'generated' | 'custom';
export type TransportChoice = 'libcurl' | 'epoxy';

export interface LiveConnectionResult {
	applied: boolean;
	transportType: TransportChoice;
	wispChoice: WispChoice;
	wispUrl: string;
}

export function parseCustomWispUrl(value: string): string {
	const trimmed = value.trim();
	let url: URL;
	try {
		url = new URL(trimmed);
	} catch {
		throw new Error('Enter a complete ws:// or wss:// URL, such as wss://example.org/wisp/.');
	}
	if (!/^wss?:\/\//i.test(trimmed) || (url.protocol !== 'ws:' && url.protocol !== 'wss:') || !url.hostname) {
		throw new Error('Use a complete ws:// or wss:// URL with a host.');
	}
	// WebSocket URLs cannot contain credentials or fragments, including an empty trailing #.
	if (url.username || url.password || url.href.includes('#')) {
		throw new Error('Wisp URLs cannot contain credentials or URL fragments.');
	}
	return url.href;
}

export function measureWispHandshake(url: string, signal: AbortSignal, timeoutMs = 5000): Promise<number> {
	return new Promise((resolve, reject) => {
		const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
		let socket: WebSocket | undefined;
		let timeoutId: ReturnType<typeof setTimeout> | undefined;
		let settled = false;
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
			const elapsed = now - startedAt;
			if (timeoutId !== undefined) clearTimeout(timeoutId);
			signal.removeEventListener('abort', onAbort);
			if (socket) {
				socket.removeEventListener('open', onOpen);
				socket.removeEventListener('error', onFailure);
				socket.removeEventListener('close', onFailure);
				try {
					socket.close();
				} catch {
					// The socket may already be closed.
				}
			}
			if (error) reject(error);
			else resolve(elapsed);
		};
		const onOpen = () => finish();
		const onFailure = () => finish(new Error('The server could not be reached or closed the connection.'));
		const onAbort = () => finish(new Error('Connection test cancelled.'));
		if (signal.aborted) {
			onAbort();
			return;
		}
		try {
			socket = new WebSocket(url);
			socket.addEventListener('open', onOpen);
			socket.addEventListener('error', onFailure);
			socket.addEventListener('close', onFailure);
			signal.addEventListener('abort', onAbort, { once: true });
			timeoutId = setTimeout(
				() => finish(new Error('The connection timed out after 5 seconds.')),
				timeoutMs,
			);
		} catch {
			finish(new Error('The browser could not open a WebSocket connection.'));
		}
	});
}

export async function testWispSelection(
	choice: WispChoice,
	customUrl: string | null,
	signal: AbortSignal,
	onProgress?: (message: string) => void,
): Promise<{ latencyMs: number; url: string }> {
	const attempts = choice === 'generated' ? 5 : 1;
	for (let attempt = 1; attempt <= attempts; attempt++) {
		const url = choice === 'generated' ? genWispServer() : customUrl ?? WispServers.default;
		onProgress?.(
			choice === 'generated'
				? `Testing generated Wisp server (${attempt} of ${attempts})…`
				: 'Connecting to the selected Wisp server…',
		);
		try {
			const latencyMs = await measureWispHandshake(url, signal);
			return { latencyMs, url };
		} catch (error) {
			if (signal.aborted || attempt === attempts) throw error;
		}
	}
	throw new Error('Could not reach a Wisp server.');
}

/**
 * Re-reads the saved Wisp server and transport from storage and applies the
 * new transport directly to the live proxy controller and client — no full
 * page reload required.
 */
let applyGeneration = 0;

export async function applyLiveProxyConnection(win: Window = window): Promise<LiveConnectionResult> {
	const generation = ++applyGeneration;
	const [savedWisp, savedTransport] = await Promise.all([
		defaultStore.getVal(SettingsVals.proxy.wispServer),
		defaultStore.getVal(SettingsVals.proxy.transport.key),
	]);
	const wispChoice: WispChoice =
		savedWisp === 'default' || savedWisp === 'generated' || savedWisp === 'custom'
			? savedWisp
			: (preferredWispServer(null) as WispChoice);
	const transportType: TransportChoice = savedTransport === 'epoxy' ? 'epoxy' : 'libcurl';
	const wispUrl = await resolveWispServer(wispChoice);

	const { default: Transport } =
		transportType === 'epoxy'
			? await import('@mercuryworkshop/epoxy-transport')
			: await import('@mercuryworkshop/libcurl-transport');
	// A newer apply started while this one was resolving/importing: discard
	// this stale snapshot instead of overwriting the newer transport.
	if (generation !== applyGeneration) {
		return { applied: false, transportType, wispChoice, wispUrl };
	}
	const primary: ProxyTransport = new Transport({ wisp: wispUrl });
	// Retry TLS/connect-class failures (e.g. curl code 35 against Google
	// hosts) through the other transport, lazily created over the same
	// Wisp endpoint; the wrapper learns a per-host preference.
	const transport: ProxyTransport = wrapTransportWithFallback(primary, async () => {
		const { default: Other } =
			transportType === 'epoxy'
				? await import('@mercuryworkshop/libcurl-transport')
				: await import('@mercuryworkshop/epoxy-transport');
		return new Other({ wisp: wispUrl }) as ProxyTransport;
	});

	let applied = false;
	const hostWin = win as unknown as {
		controller?: { setTransport?: (t: ProxyTransport) => void; transport?: ProxyTransport };
		client?: { transport?: ProxyTransport };
	};
	if (hostWin.controller && typeof hostWin.controller.setTransport === 'function') {
		hostWin.controller.setTransport(transport);
		applied = true;
	} else if (hostWin.controller) {
		hostWin.controller.transport = transport;
		applied = true;
	}
	if (hostWin.client && typeof hostWin.client === 'object') {
		hostWin.client.transport = transport;
		applied = true;
	}
	return { applied, transportType, wispChoice, wispUrl };
}
