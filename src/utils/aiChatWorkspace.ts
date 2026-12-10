import { AIChatError, fetchAIModels, requestAIChat, requestAIChatTurn, type AIConnection, type AIMessage } from "./aiChat";
import { AGENT_SYSTEM_PROMPT, AGENT_TOOLS, getAgentExecutor, isDestructiveText, summarizeToolCall, truncateToolOutput } from "./agentTools";

interface PendingOperation {
    controller: AbortController;
    connection: AIConnection;
    kind: "models" | "chat";
}

type AgentApprovalDecision = "once" | "tab" | "deny";

interface AgentExecutorResult {
    tabId?: string | number;
    url?: string;
    title?: string;
    host?: string;
    target?: string;
    requiresApproval?: boolean;
    output?: unknown;
    error?: string;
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
        private approvedTabs = new Set<string>();
        private pendingApproval?: (decision: AgentApprovalDecision) => void;
        // The agent executor is looked up through the agentTools WeakMap
        // registry (never a DOM property) so same-origin proxied page
        // scripts cannot reach it.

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
                // Approval buttons require a genuine user gesture: a
                // same-origin proxied page script calling .click() on the
                // real buttons produces an untrusted event and is ignored.
                if ((target.dataset.action === "agent-allow-once" || target.dataset.action === "agent-allow-tab" || target.dataset.action === "agent-deny") && event.isTrusted !== true) return;
                if (target.dataset.action === "load-models") void this.loadModels();
                else if (target.dataset.action === "new-chat") this.newChat();
                else if (target.dataset.action === "stop") this.stop();
                else if (target.dataset.action === "agent-allow-once") this.settleApproval("once");
                else if (target.dataset.action === "agent-allow-tab") this.settleApproval("tab");
                else if (target.dataset.action === "agent-deny") this.settleApproval("deny");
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
            const queuedLens = (this as unknown as { __sfPendingLens?: unknown }).__sfPendingLens;
            if (queuedLens && typeof queuedLens === "object") {
                delete (this as unknown as { __sfPendingLens?: unknown }).__sfPendingLens;
                this.applyLensQuery(queuedLens as { dataUrl?: unknown; prompt?: unknown; autoSend?: unknown });
            }
            this.addEventListener("sf:ai-attach-image", (event) => {
                const dataUrl = (event as CustomEvent<{ dataUrl?: unknown }>).detail?.dataUrl;
                if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:image/")) return;
                this.pendingImages.push(dataUrl);
                this.renderAttachments();
                this.status("Tab image attached. Add a message and press Send.");
            }, { signal });
            this.addEventListener("sf:ai-lens-query", (event) => {
                const detail = (event as CustomEvent<{ dataUrl?: unknown; prompt?: unknown; autoSend?: unknown }>).detail;
                if (!detail || typeof detail !== "object") return;
                this.applyLensQuery(detail);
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
            this.approvedTabs.clear();
            this.hideApproval();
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
                this.approvedTabs.clear();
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
            // Unblock any agent loop waiting on an approval decision.
            this.settleApproval("deny");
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

            const agentMode = this.querySelector<HTMLInputElement>("[data-agent-mode]")?.checked ?? false;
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
                // Index into this.messages (which never contains the
                // request-scoped system message) for rendering; firstNewMessage
                // is the matching index into the history array.
                const messageStart = this.messages.length;
                let firstNewMessage = this.messages.length;
                if (agentMode) {
                    // Frame page/tool content as untrusted data for the model.
                    // The system message is request-scoped: it is prepended
                    // here and excluded from the committed transcript.
                    history.unshift({ role: "system", content: AGENT_SYSTEM_PROMPT });
                    firstNewMessage += 1;
                }
                if (!agentMode) {
                    const response = await requestAIChat(connection, history, operation.controller.signal);
                    if (!this.current(operation)) return;
                    // Only commit complete pairs. Failed or stopped drafts stay retryable, without duplicate turns.
                    this.messages.push({ role: "user", content: userContent }, { role: "assistant", content: response });
                } else {
                    // Agent mode commits only when a round finishes without tool
                    // calls. The local history (user, tool calls, tool results,
                    // final assistant) is committed all at once below; a failed
                    // or stopped loop keeps the draft and pending images.
                    const completed = await this.runAgentLoop(operation, connection, history);
                    if (!completed || !this.current(operation)) return;
                    this.messages.push(...history.slice(firstNewMessage));
                }
                this.pendingImages = [];
                this.renderAttachments();
                if (input.value === draft) input.value = "";
                this.renderMessages(messageStart);
                this.status("Response received. Ready for your next message.");
            } catch (error) {
                if (this.current(operation)) {
                    this.status(error instanceof AIChatError ? `${error.message} Your draft has been kept.` : "Could not send your message. Check your Wisp connection, API key, and model, then try again. Your draft has been kept.", true);
                }
            } finally {
                this.finish(operation);
            }
        }

        private agentEnabled(): boolean {
            return this.querySelector<HTMLInputElement>("[data-agent-mode]")?.checked ?? false;
        }

        private async runAgentLoop(operation: PendingOperation, connection: AIConnection, history: AIMessage[]): Promise<boolean> {
            for (let round = 0; round < 10; round++) {
                if (!this.current(operation)) return false;
                if (!this.agentEnabled()) {
                    // Toggling agent mode off mid-loop stops the loop and
                    // forgets any "allow this tab" grants.
                    this.approvedTabs.clear();
                    this.hideApproval();
                    return false;
                }
                this.status(round === 0 ? "Waiting for a response through Wisp…" : `Working… (round ${round + 1})`);
                const turn = await requestAIChatTurn(connection, history, AGENT_TOOLS, operation.controller.signal);
                if (!this.current(operation)) return false;
                const toolCalls = turn.toolCalls ?? [];
                const assistant: AIMessage = {
                    role: "assistant",
                    content: turn.content ?? "",
                    ...(toolCalls.length > 0
                        ? {
                            tool_calls: toolCalls.map((call) => ({
                                id: call.id,
                                type: "function" as const,
                                function: {
                                    name: call.name,
                                    arguments: typeof call.args === "string" ? call.args : JSON.stringify(call.args ?? {}),
                                },
                            })),
                        }
                        : {}),
                };
                history.push(assistant);
                if (toolCalls.length === 0) return true;

                for (const call of toolCalls) {
                    if (!this.current(operation)) return false;
                    if (!this.agentEnabled()) {
                        this.approvedTabs.clear();
                        this.hideApproval();
                        return false;
                    }
                    this.status(`Running ${call.name}…`);
                    const executor = getAgentExecutor(this);
                    if (!executor) {
                        history.push({
                            role: "tool",
                            tool_call_id: call.id,
                            content: JSON.stringify({ error: "Agent execution unavailable: open AI chat inside the Superfission browser and open a web page tab." }),
                        });
                        continue;
                    }
                    let described: AgentExecutorResult;
                    try {
                        described = (await executor(call, "describe")) ?? {};
                    } catch {
                        // Do not reflect arbitrary executor exceptions.
                        described = { error: "Could not describe this action." };
                    }
                    if (!this.current(operation)) return false;
                    if (described.error) {
                        history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: described.error }) });
                        continue;
                    }
                    let origin = "";
                    try { origin = described.url ? new URL(described.url).origin : ""; } catch { origin = ""; }
                    const key = `${described.tabId}|${origin || described.url || ""}`;
                    // Destructive clicks, sensitive targets, and navigations
                    // always need a fresh approval; "allow this tab" never
                    // covers them.
                    const forced = described.requiresApproval === true
                        || call.name === "navigate"
                        || isDestructiveText(described.target ?? "");
                    if (forced || !this.approvedTabs.has(key)) {
                        const host = described.host || origin || described.url || described.title || "this tab";
                        const where = described.target ? `${host} — ${described.target}` : host;
                        const decision = await this.requestApproval(`${summarizeToolCall(call)} on ${where}`);
                        if (!this.current(operation)) return false;
                        if (decision === "deny") {
                            history.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify({ error: "User denied this action" }) });
                            continue;
                        }
                        if (decision === "tab" && !forced) this.approvedTabs.add(key);
                    }
                    let result: AgentExecutorResult;
                    try {
                        result = (await executor(call, "execute")) ?? {};
                    } catch {
                        result = { error: "Agent tool failed." };
                    }
                    if (!this.current(operation)) return false;
                    history.push({
                        role: "tool",
                        tool_call_id: call.id,
                        content: truncateToolOutput(result.error ? { error: result.error } : result.output),
                    });
                }
            }
            if (!this.current(operation)) return false;
            throw new AIChatError("The agent reached the maximum of 10 rounds without a final response.");
        }

        private requestApproval(text: string): Promise<AgentApprovalDecision> {
            return new Promise((resolve) => {
                const banner = this.querySelector<HTMLElement>("[data-agent-approval]");
                if (!banner) {
                    // Without an approval UI there is no safe way to proceed.
                    resolve("deny");
                    return;
                }
                this.pendingApproval = resolve;
                const textElement = this.querySelector<HTMLElement>("[data-agent-approval-text]");
                if (textElement) textElement.textContent = text;
                banner.hidden = false;
            });
        }

        private settleApproval(decision: AgentApprovalDecision): void {
            const resolve = this.pendingApproval;
            this.pendingApproval = undefined;
            this.hideApproval();
            resolve?.(decision);
        }

        private hideApproval(): void {
            const banner = this.querySelector<HTMLElement>("[data-agent-approval]");
            if (banner) banner.hidden = true;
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
            this.approvedTabs.clear();
            this.hideApproval();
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

        private applyLensQuery(detail: { dataUrl?: unknown; prompt?: unknown; autoSend?: unknown }): void {
            const dataUrl = typeof detail.dataUrl === "string" && detail.dataUrl.startsWith("data:image/")
                ? detail.dataUrl
                : null;
            const prompt = typeof detail.prompt === "string" ? detail.prompt.trim() : "";
            if (!dataUrl && !prompt) return;
            if (dataUrl) {
                this.pendingImages = [...this.pendingImages.slice(-3), dataUrl];
                this.renderAttachments("Lens selection");
            }
            const draft = this.element<HTMLTextAreaElement>("[data-message]");
            if (prompt) {
                draft.value = prompt;
                draft.setCustomValidity("");
            }
            const conn = this.readConnection();
            const readyToSend = Boolean(conn.baseUrl && conn.apiKey && conn.model);
            if (detail.autoSend === true && readyToSend && this.canStart()) {
                void this.send();
                return;
            }
            if (!conn.apiKey) {
                this.status("Lens selection ready. Paste your API key and choose a model, then press Send.");
                this.element<HTMLInputElement>("[data-api-key]").focus();
            } else if (!conn.model) {
                this.status("Lens selection ready. Load or enter a model ID, then press Send.");
                this.element<HTMLInputElement>("[data-model]").focus();
            } else {
                this.status("Lens selection attached. Edit your question or press Send.");
                draft.focus();
            }
        }

        private renderAttachments(labelText?: string): void {
            const box = this.querySelector<HTMLElement>("[data-attachments]");
            const thumbs = this.querySelector("[data-attachment-thumbs]");
            const labelEl = this.querySelector<HTMLElement>(".ai-attachment-label");
            if (!box || !thumbs) return;
            if (labelEl && labelText) labelEl.textContent = labelText;
            else if (labelEl && this.pendingImages.length === 0) labelEl.textContent = "Shared tab image";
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
                label.textContent = message.role === "user" ? "You" : message.role === "tool" ? "Tool result" : message.role === "system" ? "System" : "Assistant";
                const content = document.createElement("p");
                content.className = "ai-message-content";
                if (typeof message.content === "string") {
                    const toolCalls = message.tool_calls ?? [];
                    if (message.role === "assistant" && !message.content.trim() && toolCalls.length > 0) {
                        const names = toolCalls.map((toolCall) => {
                            const shaped = toolCall as unknown as { function?: { name?: string }; name?: string };
                            return shaped.function?.name ?? shaped.name ?? "tool";
                        });
                        content.textContent = `Called ${names.join(", ")}`;
                    } else {
                        content.textContent = message.content;
                    }
                } else {
                    const images = message.content.filter(
                        (part) => part.type === "image_url" && typeof part.image_url?.url === "string" && part.image_url.url.startsWith("data:image/"),
                    );
                    if (images.length) {
                        const strip = document.createElement("div");
                        strip.className = "ai-message-images";
                        for (const part of images) {
                            if (part.type !== "image_url") continue;
                            const img = document.createElement("img");
                            img.src = part.image_url.url;
                            img.alt = "Attached capture";
                            img.className = "ai-message-thumb";
                            strip.append(img);
                        }
                        item.append(label, strip);
                    } else {
                        item.append(label);
                    }
                    content.textContent = message.content.filter((part) => part.type === "text").map((part) => part.text).join(" ") || "[Shared tab image]";
                    item.append(content);
                    additions.append(item);
                    continue;
                }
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
