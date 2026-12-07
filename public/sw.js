importScripts('./scram-controller/controller.sw.js');
importScripts('./marketplace-config.js');

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event =>
	event.waitUntil(self.clients.claim())
);

function isPackageHtml(request) {
	if (
		request.method !== 'GET' ||
		request.headers.has('range') ||
		!self.registration?.scope
	)
		return false;
	const url = new URL(request.url);
	const scope = new URL(self.registration.scope);
	if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname))
		return false;
	const path = url.pathname.slice(scope.pathname.length);
	return /^(?:index\.html|(?:loading|en_US|jp)\/(?:[\w-]+\/)*index\.html)$/.test(
		path
	);
}

async function packageHtmlResponse(request) {
	const response = await fetch(request);
	if (
		response.status !== 200 ||
		response.type === 'opaque' ||
		(response.url && !isPackageHtml(new Request(response.url)))
	)
		return response;
	const headers = new Headers(response.headers);
	headers.set('content-type', 'text/html; charset=utf-8');
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers
	});
}

function marketplaceFailure(message, status) {
	return new Response(message, {
		status,
		headers: {
			'cache-control': 'no-store',
			'content-type': 'text/plain; charset=utf-8'
		}
	});
}

async function marketplaceResponse(event) {
	// Never borrow another page's bridge when the requesting client is gone.
	if (!event.clientId)
		return marketplaceFailure('Marketplace page unavailable', 503);
	let client;
	try {
		client = await self.clients.get(event.clientId);
	} catch {
		return marketplaceFailure('Marketplace page unavailable', 503);
	}
	if (!client || typeof client.postMessage !== 'function')
		return marketplaceFailure('Marketplace page unavailable', 503);

	const path =
		new URL(event.request.url).pathname + new URL(event.request.url).search;
	if (typeof MessageChannel !== 'function')
		return marketplaceFailure('Marketplace transport unavailable', 502);
	let channel;
	try {
		channel = new MessageChannel();
	} catch {
		return marketplaceFailure('Marketplace transport unavailable', 502);
	}

	const response = new Promise(resolve => {
		let settled = false;
		const signal = event.request.signal;
		const timeout = setTimeout(() => {
			finish(marketplaceFailure('Marketplace transport timed out', 504));
		}, 12000);
		const onAbort = () =>
			finish(marketplaceFailure('Marketplace request cancelled', 503));
		const cleanup = () => {
			clearTimeout(timeout);
			signal?.removeEventListener('abort', onAbort);
			channel.port1.onmessage = null;
			channel.port1.onmessageerror = null;
			try {
				channel.port1.close();
			} catch {
				// The port may already be closed after a failed transfer.
			}
			try {
				channel.port2.close();
			} catch {
				// Closing a transferred port is best-effort.
			}
		};
		const finish = result => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};

		channel.port1.onmessage = ({ data }) => {
			try {
				if (
					!data ||
					typeof data !== 'object' ||
					data.error ||
					!Number.isInteger(data.status) ||
					data.status < 200 ||
					data.status > 599
				)
					throw new Error('Invalid marketplace response');
				const headers = new Headers(data.headers);
				for (const name of [
					'content-length',
					'content-encoding',
					'transfer-encoding',
					'connection',
					'set-cookie'
				])
					headers.delete(name);
				// Keep relayed marketplace responses out of HTTP caches.
				headers.set('cache-control', 'no-store');
				finish(
					new Response(
						data.status === 204 ||
							data.status === 205 ||
							data.status === 304 ||
							event.request.method === 'HEAD'
							? null
							: data.body,
						{
							status: data.status,
							headers
						}
					)
				);
			} catch {
				finish(marketplaceFailure('Marketplace transport failed', 502));
			}
		};
		channel.port1.onmessageerror = () =>
			finish(marketplaceFailure('Marketplace transport failed', 502));
		signal?.addEventListener('abort', onAbort, { once: true });
		if (signal?.aborted) {
			onAbort();
			return;
		}

		try {
			client.postMessage(
				{
					type: 'nebula:marketplace-fetch',
					path,
					method: event.request.method
				},
				[channel.port2]
			);
		} catch {
			finish(marketplaceFailure('Marketplace transport failed', 502));
		}
	});
	return response;
}

self.addEventListener('fetch', function (event) {
	const url = new URL(event.request.url);
	if (
		self.__catalogOrigin &&
		url.origin === self.location.origin &&
		(url.pathname.startsWith('/api/') ||
			url.pathname.startsWith('/packages/'))
	) {
		event.respondWith(marketplaceResponse(event));
		return;
	}
	if ($scramjetController.shouldRoute(event)) {
		event.respondWith($scramjetController.route(event));
		return;
	}
	if (isPackageHtml(event.request))
		event.respondWith(packageHtmlResponse(event.request));
});
