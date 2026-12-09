import { AIChatError, fetchAIModels, requestAIChat, type AIConnection, type AIMessage } from "./aiChat";

interface PendingOperation {
    controller: AbortController;
    connection: AIConnection;
    kind: "models" | "chat";
}

const READY_MESSAGE = "Ready when you are. Add an API key and choose a model.";

export function defineAIChat(): void {
    if (customElements.get("nebula-ai-chat")) return;

    class AIChatWorkspace extends HTMLElement {
        private events?: AbortController;
        private operation?: PendingOperation;
        private connection?: AIConnection;
        private messages: AIMessage[] = [];
        private pendingImages: string[] = [];

        private element<T extends HTMLElement>(selector: string): T {
            return this.querySelector<T>(selector)!;
        }

        connectedCallback(): void {
            if (this.events && !this.events.signal.aborted) return;
            this.events = new AbortController();
            const { signal } = this.events;
            this.connection = this.readConnection();
            this.renderMessages();
            this.busy(false);
            this.status(READY_MESSAGE);

            this.addEventListener("click", (event) => {
                const target = (event.target as Element | null)?.closest<HTMLButtonElement>("button[data-action]");
                if (!target || !this.contains(target) || target.disabled) return;
                if (target.dataset.action === "load-models") void this.loadModels();
                else if (target.dataset.action === "new-chat") this.newChat();
                else if (target.dataset.action === "stop") this.stop();
                else if (target.dataset.action === "remove-image") {
                    const index = Number(target.dataset.index);
                    if (Number.isFinite(index)) {
                        this.pendingImages.splice(index, 1);
                        this.renderAttachments();
                    }
                }
            }, { signal });
            this.element<HTMLFormElement>("[data-composer]").addEventListener("submit", (event) => {
                event.preventDefault();
                void this.send();
            }, { signal });

            for (const selector of ["[data-base-url]", "[data-api-key]", "[data-model]"]) {
                const input = this.element<HTMLInputElement>(selector);
                const changed = () => {
                    input.setCustomValidity("");
                    this.syncConnection();
                };
                input.addEventListener("input", changed, { signal });
                input.addEventListener("change", changed, { signal });
            }
            this.element<HTMLTextAreaElement>("[data-message]").addEventListener("input", (event) => {
                (event.target as HTMLTextAreaElement).setCustomValidity("");
            }, { signal });
            // The browser workspace attaches captured tab images here
            // (property queue before connect, event afterwards).
            const queued = (this as unknown as { __sfPendingImages?: unknown }).__sfPendingImages;
            if (Array.isArray(queued)) {
                for (const value of queued) {
                    if (typeof value === "string" && value.startsWith("data:image/")) this.pendingImages.push(value);
                }
                delete (this as unknown as { __sfPendingImages?: unknown }).__sfPendingImages;
            }
            this.addEventListener("sf:ai-attach-image", (event) => {
                const dataUrl = (event as CustomEvent<{ dataUrl?: unknown }>).detail?.dataUrl;
                if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) return;
                this.pendingImages.push(dataUrl);
                this.renderAttachments();
                this.status("Tab image attached. Add a message and press Send.");
            }, { signal });
            this.renderAttachments();
            // Full-document navigation can put this page in the back/forward
            // cache without disconnecting its custom element. Do not revive a
            // previous page's credentials or conversation when it is restored.
            window.addEventListener("pagehide", () => this.clearSession(), { signal });
        }

        disconnectedCallback(): void {
            this.events?.abort();
            this.events = undefined;
            this.clearSession();
        }

        private clearSession(): void {
            this.cancelOperation();
            this.connection = undefined;
            this.messages = [];
            this.pendingImages = [];
            const key = this.element<HTMLInputElement>("[data-api-key]");
            key.value = "";
            key.defaultValue = "";
            key.setCustomValidity("");
            const draft = this.element<HTMLTextAreaElement>("[data-message]");
            draft.value = "";
            draft.setCustomValidity("");
            this.element("[data-models]").replaceChildren();
            this.renderMessages();
            this.renderAttachments();
            this.status("Chat cleared. Your API key has been removed.");
        }

        private readConnection(): AIConnection {
            return {
                baseUrl: this.element<HTMLInputElement>("[data-base-url]").value.trim(),
                apiKey: this.element<HTMLInputElement>("[data-api-key]").value.trim(),
                model: this.element<HTMLInputElement>("[data-model]").value.trim(),
            };
        }

        private syncConnection(): void {
            const next = this.readConnection();
            const previous = this.connection;
            if (previous && next.baseUrl === previous.baseUrl && next.apiKey === previous.apiKey && next.model === previous.model) return;
            this.connection = next;
            this.cancelOperation();
            if (!previous || next.baseUrl !== previous.baseUrl || next.apiKey !== previous.apiKey) {
                // Never carry a conversation or another provider's model list to new credentials.
                this.messages = [];
                this.element("[data-models]").replaceChildren();
                this.renderMessages();
                this.status("Connection changed. Conversation cleared. Load models or enter a model ID.");
            } else {
                this.status("Model changed. Ready to send when you are.");
            }
        }

        private validateConnection(requireModel: boolean): AIConnection | undefined {
            this.syncConnection();
            const fields = [
                ["[data-base-url]", "Enter an API base URL."],
                ["[data-api-key]", "Enter an API key."],
                ...(requireModel ? [["[data-model]", "Load models or enter a model ID."]] : []),
            ];
            for (const [selector, message] of fields) {
                const input = this.element<HTMLInputElement>(selector);
                input.setCustomValidity(input.value.trim() ? "" : message);
                if (!input.reportValidity()) {
                    this.status("Check your connection settings before continuing.", true);
                    return;
                }
            }
            return this.readConnection();
        }

        private canStart(): boolean {
            return this.isConnected && !!this.events && !this.events.signal.aborted && !this.operation;
        }

        private begin(kind: PendingOperation["kind"], connection: AIConnection): PendingOperation {
            const operation = { kind, connection, controller: new AbortController() };
            this.operation = operation;
            this.busy(true);
            return operation;
        }

        private current(operation: PendingOperation): boolean {
            if (!this.isConnected || !this.events || this.events.signal.aborted || this.operation !== operation || operation.controller.signal.aborted) return false;
            // Also catch programmatic/autofill changes that did not emit an input event.
            const connection = this.readConnection();
            if (connection.baseUrl !== operation.connection.baseUrl || connection.apiKey !== operation.connection.apiKey || connection.model !== operation.connection.model) {
                this.syncConnection();
                return false;
            }
            return true;
        }

        private finish(operation: PendingOperation): void {
            if (this.operation !== operation) return;
            this.operation = undefined;
            this.busy(false);
            if (operation.kind === "chat" && this.isConnected) this.element("[data-message]").focus();
        }

        private cancelOperation(): PendingOperation | undefined {
            const operation = this.operation;
            // Invalidate before aborting: even transports that settle late cannot update this chat.
            this.operation = undefined;
            operation?.controller.abort();
            this.busy(false);
            return operation;
        }

        private async loadModels(): Promise<void> {
            if (!this.canStart()) return;
            const connection = this.validateConnection(false);
            if (!connection) return;
            const operation = this.begin("models", connection);
            this.status("Loading models through Wisp…");
            try {
                const models = await fetchAIModels({ baseUrl: connection.baseUrl, apiKey: connection.apiKey }, operation.controller.signal);
                if (!this.current(operation)) return;
                const list = this.element<HTMLDataListElement>("[data-models]");
                const options = document.createDocumentFragment();
                for (const model of models) {
                    const option = document.createElement("option");
                    option.value = model;
                    option.textContent = model;
                    options.append(option);
                }
                list.replaceChildren(options);
                const input = this.element<HTMLInputElement>("[data-model]");
                if (!input.value.trim() && models.length) {
                    input.value = models[0];
                    input.setCustomValidity("");
                }
                this.connection = this.readConnection();
                this.status(models.length ? `Loaded ${models.length} ${models.length === 1 ? "model" : "models"}. You can also enter a model ID manually.` : "No models were returned. Enter a model ID manually to continue.");
            } catch (error) {
                if (this.current(operation)) {
                    // Do not reflect arbitrary exceptions: they may contain request headers or keys.
                    this.status(error instanceof AIChatError ? error.message : "Could not load models. Check your API URL, key, and Wisp connection, or enter a model ID manually.", true);
                }
            } finally {
                this.finish(operation);
            }
        }

        private async send(): Promise<void> {
            if (!this.canStart()) return;
            const connection = this.validateConnection(true);
            if (!connection) return;
            const input = this.element<HTMLTextAreaElement>("[data-message]");
            const draft = input.value;
            const content = draft.trim();
            const hasImages = this.pendingImages.length > 0;
            input.setCustomValidity(content || hasImages ? "" : "Enter a message before sending.");
            if (!input.reportValidity()) {
                this.status("Enter a message before sending.", true);
                return;
            }

            const operation = this.begin("chat", connection);
            this.status("Waiting for a response through Wisp…");
            try {
                const userContent: AIMessage["content"] = hasImages
                    ? [
                        { type: "text", text: content || "What is in this shared tab?" },
                        ...this.pendingImages.map((url) => ({ type: "image_url" as const, image_url: { url } })),
                    ]
                    : content;
                const history: AIMessage[] = [...this.messages.map((message) => ({ ...message })), { role: "user", content: userContent }];
                const response = await requestAIChat(connection, history, operation.controller.signal);
                if (!this.current(operation)) return;
                // Only commit complete pairs. Failed or stopped drafts stay retryable, without duplicate turns.
                const firstNewMessage = this.messages.length;
                this.messages.push({ role: "user", content: userContent }, { role: "assistant", content: response });
                this.pendingImages = [];
                this.renderAttachments();
                if (input.value === draft) input.value = "";
                this.renderMessages(firstNewMessage);
                this.status("Response received. Ready for your next message.");
            } catch (error) {
                if (this.current(operation)) {
                    this.status(error instanceof AIChatError ? `${error.message} Your draft has been kept.` : "Could not send your message. Check your Wisp connection, API key, and model, then try again. Your draft has been kept.", true);
                }
            } finally {
                this.finish(operation);
            }
        }

        private stop(): void {
            const operation = this.cancelOperation();
            if (!operation) return;
            this.status(operation.kind === "chat" ? "Stopped. Your draft is ready to retry." : "Model loading stopped. You can try again or enter a model ID manually.");
            this.element(operation.kind === "chat" ? "[data-message]" : "[data-model]").focus();
        }

        private newChat(): void {
            this.cancelOperation();
            this.messages = [];
            this.pendingImages = [];
            const input = this.element<HTMLTextAreaElement>("[data-message]");
            input.value = "";
            input.setCustomValidity("");
            this.renderMessages();
            this.renderAttachments();
            this.status("New chat ready. Previous messages cleared.");
            input.focus();
        }

        private busy(active: boolean): void {
            for (const selector of ["[data-base-url]", "[data-api-key]", "[data-model]", '[data-action="load-models"]', "[data-send]", "[data-message]"]) {
                this.element<HTMLInputElement | HTMLButtonElement | HTMLTextAreaElement>(selector).disabled = active;
            }
            const stop = this.element<HTMLButtonElement>('[data-action="stop"]');
            stop.hidden = !active;
            stop.disabled = !active;
            this.element("[data-thread]").setAttribute("aria-busy", String(active));
        }

        private status(message: string, error = false): void {
            const status = this.element("[data-status]");
            status.textContent = message;
            status.dataset.error = String(error);
        }

        private renderAttachments(): void {
            const box = this.querySelector("[data-attachments]");
            const thumbs = this.querySelector("[data-attachment-thumbs]");
            if (!box || !thumbs) return;
            box.hidden = this.pendingImages.length === 0;
            thumbs.replaceChildren(...this.pendingImages.map((url, index) => {
                const wrap = document.createElement("span");
                wrap.className = "ai-attachment";
                const img = document.createElement("img");
                img.src = url;
                img.alt = "Shared tab image";
                img.className = "ai-attachment-thumb";
                const remove = document.createElement("button");
                remove.type = "button";
                remove.className = "ai-button ai-secondary ai-attachment-remove";
                remove.dataset.action = "remove-image";
                remove.dataset.index = String(index);
                remove.textContent = "Remove";
                wrap.append(img, remove);
                return wrap;
            }));
        }

        private renderMessages(start = 0): void {
            const thread = this.element("[data-thread]");
            // Completed turns are immutable. Keep their nodes (and any text
            // selection) instead of rebuilding the entire transcript per reply.
            if (start === 0) thread.replaceChildren();
            const additions = document.createDocumentFragment();
            for (let index = start; index < this.messages.length; index++) {
                const message = this.messages[index];
                const item = document.createElement("article");
                item.className = `ai-message ai-message-${message.role}`;
                item.dataset.role = message.role;
                const label = document.createElement("span");
                label.className = "ai-message-label";
                label.textContent = message.role === "user" ? "You" : "Assistant";
                const content = document.createElement("p");
                content.className = "ai-message-content";
                content.textContent = typeof message.content === "string"
                    ? message.content
                    : message.content.filter((part) => part.type === "text").map((part) => part.text).join(" ") || "[Shared tab image]";
                item.append(label, content);
                additions.append(item);
            }
            thread.append(additions);
            this.element("[data-empty]").hidden = this.messages.length > 0;
            thread.scrollTop = thread.scrollHeight;
        }
    }

    customElements.define("nebula-ai-chat", AIChatWorkspace);
}
