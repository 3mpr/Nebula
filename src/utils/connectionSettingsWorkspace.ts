import { defaultStore } from './storage';
import { Settings } from './settings';
import { SettingsVals, preferredWispServer, WispServers } from './values';
import {
	applyLiveProxyConnection,
	parseCustomWispUrl,
	testWispSelection,
	type TransportChoice,
	type WispChoice,
} from './liveConnection';

const SEARCH_LABELS: Record<string, string> = {
	ddg: 'DuckDuckGo',
	bing: 'Bing',
};

export function defineConnectionSettings(): void {
	if (customElements.get('sf-connection-settings')) return;

	class ConnectionSettingsWorkspace extends HTMLElement {
		private events?: AbortController;
		private activeTest?: AbortController;

		private q<T extends HTMLElement>(selector: string): T | null {
			return this.querySelector<T>(selector);
		}

		connectedCallback(): void {
			if (this.events && !this.events.signal.aborted) return;
			this.events = new AbortController();
			const { signal } = this.events;

			this.addEventListener(
				'click',
				(event) => {
					const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button[data-action]');
					if (!button || !this.contains(button) || button.disabled) return;
					const action = button.dataset.action;
					if (action === 'save-search') void this.saveSearchEngine();
					else if (action === 'save-wisp') void this.saveWispServer();
					else if (action === 'test-wisp') void this.runWispTest();
					else if (action === 'save-transport') void this.saveTransport();
					else if (action === 'open-internal' && button.dataset.sf) {
						this.dispatchEvent(
							new CustomEvent('sf:open-internal', {
								detail: { sf: button.dataset.sf },
								bubbles: true,
							}),
						);
					}
				},
				{ signal },
			);

			const wispSelect = this.q<HTMLSelectElement>('[data-wisp-select]');
			const wispCustom = this.q<HTMLInputElement>('[data-wisp-custom]');
			wispSelect?.addEventListener(
				'change',
				() => {
					this.cancelTest();
					this.syncCustomInputVisibility();
					this.setWispFeedback('Selection changed. Test it or save to apply live.');
				},
				{ signal },
			);
			wispCustom?.addEventListener(
				'input',
				() => {
					this.cancelTest();
					wispCustom.removeAttribute('aria-invalid');
					this.setWispFeedback('Custom URL changed. Test it or save to apply live.');
				},
				{ signal },
			);

			void this.hydrate(signal);
		}

		disconnectedCallback(): void {
			this.cancelTest();
			this.events?.abort();
			this.events = undefined;
		}

		private async hydrate(signal: AbortSignal): Promise<void> {
			try {
				const [engine, savedWisp, savedCustom, savedTransport] = await Promise.all([
					defaultStore.getVal(SettingsVals.proxy.searchEngine),
					defaultStore.getVal(SettingsVals.proxy.wispServer),
					defaultStore.getVal('customWispUrl'),
					defaultStore.getVal(SettingsVals.proxy.transport.key),
				]);
				if (signal.aborted || !this.isConnected) return;

				const engineSelect = this.q<HTMLSelectElement>('[data-search-select]');
				if (engineSelect) engineSelect.value = engine === 'bing' ? 'bing' : 'ddg';

				const wispSelect = this.q<HTMLSelectElement>('[data-wisp-select]');
				const resolvedWisp: WispChoice =
					savedWisp === 'default' || savedWisp === 'generated' || savedWisp === 'custom'
						? savedWisp
						: (preferredWispServer(null) as WispChoice);
				if (wispSelect) wispSelect.value = resolvedWisp;

				const wispCustom = this.q<HTMLInputElement>('[data-wisp-custom]');
				if (wispCustom) wispCustom.value = savedCustom ?? '';
				this.syncCustomInputVisibility();

				const transportSelect = this.q<HTMLSelectElement>('[data-transport-select]');
				if (transportSelect) {
					transportSelect.value = savedTransport === 'epoxy' ? 'epoxy' : 'libcurl';
				}
				this.updateSummary(
					engineSelect?.value ?? 'ddg',
					resolvedWisp,
					savedCustom ?? '',
					transportSelect?.value === 'epoxy' ? 'epoxy' : 'libcurl',
				);
			} catch {
				this.setBanner('Could not read saved connection settings from device storage.', 'error');
			}
		}

		private syncCustomInputVisibility(): void {
			const wispSelect = this.q<HTMLSelectElement>('[data-wisp-select]');
			const wrap = this.q<HTMLElement>('[data-wisp-custom-wrap]');
			const input = this.q<HTMLInputElement>('[data-wisp-custom]');
			const isCustom = wispSelect?.value === 'custom';
			if (wrap) wrap.hidden = !isCustom;
			if (input) {
				input.disabled = !isCustom;
				input.required = isCustom;
				if (!isCustom) input.removeAttribute('aria-invalid');
			}
		}

		private setBanner(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
			const el = this.q<HTMLElement>('[data-conn-banner]');
			if (!el) return;
			el.textContent = message;
			el.dataset.state = kind;
		}

		private setWispFeedback(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
			const el = this.q<HTMLElement>('[data-wisp-feedback]');
			if (!el) return;
			el.textContent = message;
			el.dataset.state = kind;
		}

		private setSearchFeedback(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
			const el = this.q<HTMLElement>('[data-search-feedback]');
			if (!el) return;
			el.textContent = message;
			el.dataset.state = kind;
		}

		private setTransportFeedback(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
			const el = this.q<HTMLElement>('[data-transport-feedback]');
			if (!el) return;
			el.textContent = message;
			el.dataset.state = kind;
		}

		private updateSummary(
			engine: string,
			wispChoice: WispChoice,
			customUrl: string,
			transport: TransportChoice,
		): void {
			const engineEl = this.q<HTMLElement>('[data-summary-engine]');
			const wispEl = this.q<HTMLElement>('[data-summary-wisp]');
			const transportEl = this.q<HTMLElement>('[data-summary-transport]');
			if (engineEl) engineEl.textContent = SEARCH_LABELS[engine] ?? engine;
			if (wispEl) {
				if (wispChoice === 'custom') wispEl.textContent = customUrl || 'Custom (not set)';
				else if (wispChoice === 'generated') wispEl.textContent = 'Generated (auto)';
				else wispEl.textContent = `Default (${WispServers.default})`;
			}
			if (transportEl) transportEl.textContent = transport === 'epoxy' ? 'Epoxy' : 'Libcurl';
		}

		private cancelTest(): void {
			this.activeTest?.abort();
			this.activeTest = undefined;
			const testBtn = this.q<HTMLButtonElement>('[data-action="test-wisp"]');
			if (testBtn) {
				testBtn.disabled = false;
				testBtn.removeAttribute('aria-busy');
				testBtn.textContent = 'Test selected server';
			}
		}

		private validateCustomInput(): string | null {
			const input = this.q<HTMLInputElement>('[data-wisp-custom]');
			if (!input) return null;
			try {
				const url = parseCustomWispUrl(input.value);
				input.removeAttribute('aria-invalid');
				return url;
			} catch (error) {
				input.setAttribute('aria-invalid', 'true');
				this.setWispFeedback((error as Error).message, 'error');
				input.focus();
				return null;
			}
		}

		private async saveSearchEngine(): Promise<void> {
			const select = this.q<HTMLSelectElement>('[data-search-select]');
			const button = this.q<HTMLButtonElement>('[data-action="save-search"]');
			if (!select || !button) return;
			const engine = select.value === 'bing' ? 'bing' : 'ddg';
			button.disabled = true;
			try {
				await Settings.proxy.searchEngine(engine);
				const wisp = (this.q<HTMLSelectElement>('[data-wisp-select]')?.value ?? 'default') as WispChoice;
				const custom = this.q<HTMLInputElement>('[data-wisp-custom]')?.value ?? '';
				const transport =
					this.q<HTMLSelectElement>('[data-transport-select]')?.value === 'epoxy' ? 'epoxy' : 'libcurl';
				this.updateSummary(engine, wisp, custom, transport);
				this.setSearchFeedback(`Search engine set to ${SEARCH_LABELS[engine] ?? engine}.`, 'success');
				this.setBanner(`Search engine updated to ${SEARCH_LABELS[engine] ?? engine}.`, 'success');
			} catch {
				this.setSearchFeedback('Could not save the search engine. Please try again.', 'error');
			} finally {
				button.disabled = false;
			}
		}

		private async saveWispServer(): Promise<void> {
			const select = this.q<HTMLSelectElement>('[data-wisp-select]');
			const customInput = this.q<HTMLInputElement>('[data-wisp-custom]');
			const saveBtn = this.q<HTMLButtonElement>('[data-action="save-wisp"]');
			const testBtn = this.q<HTMLButtonElement>('[data-action="test-wisp"]');
			if (!select || !saveBtn) return;
			this.cancelTest();
			const choice = select.value;
			if (choice !== 'default' && choice !== 'generated' && choice !== 'custom') {
				this.setWispFeedback('Choose a Wisp server before saving.', 'error');
				return;
			}
			let customUrl: string | null = null;
			if (choice === 'custom') {
				customUrl = this.validateCustomInput();
				if (!customUrl) return;
			}

			saveBtn.disabled = true;
			select.disabled = true;
			if (customInput) customInput.disabled = true;
			if (testBtn) testBtn.disabled = true;
			try {
				if (customUrl) await defaultStore.setVal('customWispUrl', customUrl);
				await Settings.proxy.wisp(choice);
				if (customUrl && customInput) customInput.value = customUrl;
				const engine = this.q<HTMLSelectElement>('[data-search-select]')?.value ?? 'ddg';
				const transport =
					this.q<HTMLSelectElement>('[data-transport-select]')?.value === 'epoxy' ? 'epoxy' : 'libcurl';
				this.updateSummary(engine, choice, customUrl ?? customInput?.value ?? '', transport);
				this.setWispFeedback('Saved. Applying to the live browser connection…', 'info');
				try {
					const live = await applyLiveProxyConnection(window);
					if (live.applied) {
						this.setWispFeedback(`Saved and applied live (${live.wispUrl}).`, 'success');
						this.setBanner(`Live proxy switched to ${live.transportType} via ${live.wispUrl}.`, 'success');
					} else {
						this.setWispFeedback('Wisp server saved. It will be used when the proxy connects.', 'success');
						this.setBanner('Wisp server selection saved.', 'success');
					}
				} catch {
					this.setWispFeedback('Wisp server saved, but the live switch could not connect to that server.', 'error');
				}
			} catch {
				this.setWispFeedback('Could not save the Wisp server selection. Please try again.', 'error');
			} finally {
				saveBtn.disabled = false;
				select.disabled = false;
				if (customInput) customInput.disabled = choice !== 'custom';
				if (testBtn) testBtn.disabled = false;
			}
		}

		private async runWispTest(): Promise<void> {
			const select = this.q<HTMLSelectElement>('[data-wisp-select]');
			const testBtn = this.q<HTMLButtonElement>('[data-action="test-wisp"]');
			if (!select || !testBtn || testBtn.disabled) return;
			const choice = select.value;
			if (choice !== 'default' && choice !== 'generated' && choice !== 'custom') {
				this.setWispFeedback('Select a Wisp server before testing it.', 'error');
				return;
			}
			const customUrl = choice === 'custom' ? this.validateCustomInput() : null;
			if (choice === 'custom' && !customUrl) return;

			const controller = new AbortController();
			this.activeTest = controller;
			testBtn.disabled = true;
			testBtn.setAttribute('aria-busy', 'true');
			testBtn.textContent = 'Testing…';
			try {
				const { latencyMs } = await testWispSelection(choice, customUrl, controller.signal, (msg) => {
					if (!controller.signal.aborted) this.setWispFeedback(msg, 'info');
				});
				if (!controller.signal.aborted) {
					this.setWispFeedback(
						`Connected successfully. WebSocket handshake: ${Math.round(latencyMs)} ms.`,
						'success',
					);
				}
			} catch (error) {
				if (!controller.signal.aborted) {
					const message = error instanceof Error ? error.message : 'Connection failed.';
					this.setWispFeedback(
						`${message} Check the URL and server availability. On HTTPS pages, use wss://.`,
						'error',
					);
				}
			} finally {
				if (this.activeTest === controller) this.cancelTest();
			}
		}

		private async saveTransport(): Promise<void> {
			const select = this.q<HTMLSelectElement>('[data-transport-select]');
			const button = this.q<HTMLButtonElement>('[data-action="save-transport"]');
			if (!select || !button) return;
			const transport: TransportChoice = select.value === 'epoxy' ? 'epoxy' : 'libcurl';
			button.disabled = true;
			select.disabled = true;
			try {
				await Settings.proxy.transport(transport);
				const engine = this.q<HTMLSelectElement>('[data-search-select]')?.value ?? 'ddg';
				const wisp = (this.q<HTMLSelectElement>('[data-wisp-select]')?.value ?? 'default') as WispChoice;
				const custom = this.q<HTMLInputElement>('[data-wisp-custom]')?.value ?? '';
				this.updateSummary(engine, wisp, custom, transport);
				this.setTransportFeedback('Saved. Applying to the live browser connection…', 'info');
				try {
					const live = await applyLiveProxyConnection(window);
					if (live.applied) {
						this.setTransportFeedback(`Transport switched live to ${transport}.`, 'success');
						this.setBanner(`Live proxy switched to ${live.transportType} via ${live.wispUrl}.`, 'success');
					} else {
						this.setTransportFeedback(`Transport set to ${transport}.`, 'success');
						this.setBanner(`Transport saved (${transport}).`, 'success');
					}
				} catch {
					this.setTransportFeedback('Transport saved, but live reconnection failed.', 'error');
				}
			} catch {
				this.setTransportFeedback('Could not save the transport selection. Please try again.', 'error');
			} finally {
				button.disabled = false;
				select.disabled = false;
			}
		}
	}

	customElements.define('sf-connection-settings', ConnectionSettingsWorkspace);
}
