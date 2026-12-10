const HOST_READY = 'proxy-context-host-ready';

interface ControllerWorkerLike {
	prefix?: string;
	serviceWorkerController?: ServiceWorker | null;
	guardServiceWorkerRevive?: boolean;
	setupMessagePort?: () => void;
}

function rebindControllerWorker(
	controller: ControllerWorkerLike,
	worker: ServiceWorker | null | undefined,
): boolean {
	if (
		!worker ||
		worker.state === 'redundant' ||
		typeof controller.setupMessagePort !== 'function'
	) {
		return false;
	}
	controller.serviceWorkerController = worker;
	controller.guardServiceWorkerRevive = false;
	controller.setupMessagePort();
	return true;
}

function pingWorkerRoute(
	worker: ServiceWorker,
	prefix: string,
	win: Window,
	timeoutMs = 1000,
): Promise<{ ok: boolean; hasPrefix: boolean } | null> {
	const Channel =
		(win as unknown as { MessageChannel?: typeof MessageChannel })
			.MessageChannel ??
		(typeof MessageChannel === 'function' ? MessageChannel : undefined);
	if (!Channel || typeof worker.postMessage !== 'function') {
		return Promise.resolve(null);
	}
	return new Promise((resolve) => {
		let settled = false;
		let channel: MessageChannel;
		try {
			channel = new Channel();
		} catch {
			resolve(null);
			return;
		}
		const finish = (value: { ok: boolean; hasPrefix: boolean } | null) => {
			if (settled) return;
			settled = true;
			win.clearTimeout(timer);
			channel.port1.onmessage = null;
			channel.port1.onmessageerror = null;
			try {
				channel.port1.close();
			} catch {}
			try {
				channel.port2.close();
			} catch {}
			resolve(value);
		};
		const timer = win.setTimeout(() => finish(null), timeoutMs);
		channel.port1.onmessage = (event) => {
			const data = event.data as {
				ok?: unknown;
				hasPrefix?: unknown;
			} | null;
			if (data && typeof data === 'object' && data.ok === true) {
				finish({ ok: true, hasPrefix: data.hasPrefix === true });
			} else {
				finish(null);
			}
		};
		channel.port1.onmessageerror = () => finish(null);
		try {
			worker.postMessage(
				{ type: 'superfission:sw-ping', prefix },
				[channel.port2],
			);
		} catch {
			finish(null);
		}
	});
}

async function resolveActiveWorker(
	win: Window,
	timeoutMs = 3000,
): Promise<ServiceWorker | null> {
	const sw = win.navigator?.serviceWorker;
	if (!sw) return null;
	if (sw.controller && sw.controller.state !== 'redundant') {
		return sw.controller;
	}
	let regActive: ServiceWorker | null = null;
	try {
		if (typeof sw.getRegistration === 'function') {
			// Bound the lookup: an unanswered getRegistration must not stall
			// navigation past the caller's deadline.
			const reg = (await Promise.race([
				sw.getRegistration(win.location?.href),
				new Promise<undefined>((resolve) => {
					win.setTimeout(() => resolve(undefined), timeoutMs);
				}),
			])) as ServiceWorkerRegistration | undefined;
			if (reg?.active && reg.active.state !== 'redundant') {
				regActive = reg.active;
			}
		}
	} catch {
		// Registration lookup is best-effort.
	}
	if (sw.controller && sw.controller.state !== 'redundant') {
		return sw.controller;
	}
	if (regActive) return regActive;
	if (typeof sw.addEventListener !== 'function') return null;
	return new Promise((resolve) => {
		let settled = false;
		const finish = (worker: ServiceWorker | null) => {
			if (settled) return;
			settled = true;
			win.clearTimeout(timer);
			sw.removeEventListener('controllerchange', onChange);
			resolve(worker);
		};
		const onChange = () => {
			if (sw.controller && sw.controller.state !== 'redundant') {
				finish(sw.controller);
			}
		};
		const timer = win.setTimeout(
			() => finish(sw.controller ?? null),
			timeoutMs,
		);
		sw.addEventListener('controllerchange', onChange);
		onChange();
	});
}

/**
 * Keeps the proxy controller's MessagePort bound to the live service worker
 * across worker updates (`controllerchange`), idle restarts (`$controller$swrevive`),
 * and immediate revive requests during the initial 5-second guard window.
 */
export function attachControllerWorkerSync(
	controller: unknown,
	win: Window = window,
): () => void {
	const ctrl = controller as ControllerWorkerLike | null | undefined;
	const sw = win?.navigator?.serviceWorker;
	if (!ctrl || !sw || typeof ctrl.setupMessagePort !== 'function') {
		return () => {};
	}

	const syncToLive = (force: boolean) => {
		const live = sw.controller;
		if (!live || live.state === 'redundant') return;
		if (force || ctrl.serviceWorkerController !== live) {
			rebindControllerWorker(ctrl, live);
		}
	};

	const onControllerChange = () => {
		syncToLive(true);
	};

	const onMessage = (event: MessageEvent) => {
		const data = event.data as {
			$controller$swrevive?: unknown;
			superfissionRevive?: unknown;
		} | null;
		if (!data || typeof data !== 'object') return;
		if (!data.$controller$swrevive && !data.superfissionRevive) return;
		const sourceWorker =
			event.source &&
			typeof (event.source as ServiceWorker).postMessage === 'function' &&
			(event.source as ServiceWorker).state !== 'redundant'
				? (event.source as ServiceWorker)
				: null;
		const controllerWorker =
			sw.controller && sw.controller.state !== 'redundant'
				? sw.controller
				: null;
		const target =
			sourceWorker ?? controllerWorker ?? ctrl.serviceWorkerController;
		if (!target || target.state === 'redundant') return;
		// When guardServiceWorkerRevive is false and target already matches
		// serviceWorkerController, the controller's own $controller$swrevive
		// listener just ran setupMessagePort(). Otherwise rebind now.
		const alreadyHandledByController =
			Boolean(data.$controller$swrevive) &&
			!ctrl.guardServiceWorkerRevive &&
			ctrl.serviceWorkerController === target;
		if (!alreadyHandledByController) {
			rebindControllerWorker(ctrl, target);
		}
	};

	if (typeof sw.addEventListener === 'function') {
		sw.addEventListener('controllerchange', onControllerChange);
		sw.addEventListener('message', onMessage);
	}
	syncToLive(false);

	return () => {
		if (typeof sw.removeEventListener === 'function') {
			sw.removeEventListener('controllerchange', onControllerChange);
			sw.removeEventListener('message', onMessage);
		}
	};
}

/**
 * Confirms the live service worker is active and has this controller's prefix
 * registered before navigating a proxied frame, preventing requests under
 * `/study/science/<cid>/<fid>/...` from falling through to the static host.
 */
export async function ensureControllerWorkerRouteReady(
	controller: unknown,
	win: Window = window,
	opts?: { forceRebind?: boolean; timeoutMs?: number },
): Promise<boolean> {
	const ctrl = controller as ControllerWorkerLike | null | undefined;
	const sw = win?.navigator?.serviceWorker;
	if (
		!ctrl ||
		!sw ||
		typeof ctrl.setupMessagePort !== 'function' ||
		typeof ctrl.prefix !== 'string' ||
		!ctrl.prefix
	) {
		return true;
	}
	const timeoutMs = opts?.timeoutMs ?? 2500;
	// One absolute deadline for the whole check, anchored at entry, so the
	// resolve + ping + retry phases share the caller's budget.
	const deadline = Date.now() + timeoutMs;
	const remaining = () => Math.max(0, deadline - Date.now());
	const live = await resolveActiveWorker(win, Math.min(timeoutMs, 1500));
	if (!live || live.state === 'redundant') return false;

	let rebound = false;
	if (opts?.forceRebind || ctrl.serviceWorkerController !== live) {
		rebound = rebindControllerWorker(ctrl, live);
	}

	const first = await pingWorkerRoute(
		live,
		ctrl.prefix,
		win,
		Math.min(800, remaining()),
	);
	if (first?.hasPrefix) return true;
	// No answer yet (cold/busy worker) is not evidence the route is ready:
	// fall through to the retry loop instead of returning true immediately.
	if (remaining() <= 0) return false;

	if (rebound) {
		await new Promise<void>((resolve) => win.setTimeout(resolve, 40));
	} else {
		rebindControllerWorker(ctrl, live);
	}
	while (remaining() > 0) {
		await new Promise<void>((resolve) => win.setTimeout(resolve, 25));
		const next = await pingWorkerRoute(live, ctrl.prefix, win, Math.min(500, remaining()));
		if (next?.hasPrefix) return true;
		// A null ping means "no answer yet" (cold/busy worker), not failure:
		// keep retrying until the anchored deadline.
	}
	return false;
}

export function waitForProxyController(
	win: Window,
	timeoutMs = 15000
): Promise<any> {
	const current = () => (win as Window & { controller?: unknown }).controller;
	if (current()) return Promise.resolve(current());
	return new Promise((resolve, reject) => {
		const finish = () => {
			if (!current()) return;
			win.clearTimeout(timer);
			win.removeEventListener(HOST_READY, finish);
			resolve(current());
		};
		const timer = win.setTimeout(() => {
			win.removeEventListener(HOST_READY, finish);
			reject(
				new Error(
					'Proxy runtime did not become ready; check your proxy settings and reload.'
				)
			);
		}, timeoutMs);
		win.addEventListener(HOST_READY, finish);
		finish();
	});
}
