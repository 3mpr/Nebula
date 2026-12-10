import { installScramjetProxyContext } from './proxyContext-generated/proxy-context-host.js';
import adapterSource from './proxyContext-generated/proxy-context-adapter.js?raw';
import { attachControllerWorkerSync } from './proxyContext-ready';
export { spaceGamesUrl } from './space-origin.ts';
export { gamesBrowserUrl } from './space-origin.ts';
export {
	waitForProxyController,
	attachControllerWorkerSync,
	ensureControllerWorkerRouteReady,
} from './proxyContext-ready';

export function installProxyContext(controller: unknown): () => void {
	const dispose = installScramjetProxyContext(controller, adapterSource);
	const disposeSync = attachControllerWorkerSync(controller, window);
	window.dispatchEvent(new Event('proxy-context-host-ready'));
	return () => {
		disposeSync();
		dispose();
	};
}
