import type { BareCompatibleClient } from '@mercuryworkshop/proxy-transports';
import { waitForProxyController } from './proxyContext-ready';

export type AIConnection = {
	baseUrl: string;
	apiKey: string;
	model: string;
};

export type AIMessagePart =
	| { type: 'text'; text: string }
	| { type: 'image_url'; image_url: { url: string } };

export type AIMessageToolCall = {
	id: string;
	type: 'function';
	function: { name: string; arguments: string };
};

export type AIMessage = {
	role: 'user' | 'assistant' | 'tool' | 'system';
	content: string | AIMessagePart[];
	tool_call_id?: string;
	tool_calls?: AIMessageToolCall[];
};

export type AIToolCall = {
	id: string;
	name: string;
	args: Record<string, unknown>;
};

export type AIChatTurn = {
	content: string | null;
	toolCalls: AIToolCall[];
};

export type AIChatTurnResult = AIChatTurn;

export type AIToolDefinition = {
	type: 'function';
	function: {
		name: string;
		description?: string;
		parameters?: Record<string, unknown>;
		strict?: boolean;
		[key: string]: unknown;
	};
	[key: string]: unknown;
};

const MAX_IMAGE_DATA_URL_LENGTH = 6_000_000;
const MAX_IMAGES_PER_MESSAGE = 4;
const IMAGE_DATA_URL = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export class AIChatError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'AIChatError';
	}
}

export type AIChatClientOptions = {
	getWindow?: () => Window | undefined;
	waitForController?: typeof waitForProxyController;
	readyTimeoutMs?: number;
	requestTimeoutMs?: number;
};

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_MODELS = 2000;
const MAX_MODEL_LENGTH = 256;
const MAX_MESSAGES = 100;
const MAX_MESSAGE_LENGTH = 100_000;
const MAX_CONVERSATION_LENGTH = 500_000;
const MAX_TOOL_CALL_ARGUMENTS_LENGTH = 20_000;
const MAX_TOOL_CALLS_PER_TURN = 8;
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;

const ERRORS = {
	baseUrl:
		'Enter an absolute HTTPS API base URL without credentials, query parameters, fragments, or non-canonical paths.',
	apiKey: 'Enter a non-empty API key without spaces or control characters.',
	model: 'Enter a model name of at most 256 characters without control characters.',
	messages:
		'Use 1–100 non-empty user or assistant messages, or valid tool messages, with at most 100,000 characters per message and 500,000 characters total.',
	proxyUnavailable:
		'The Wisp proxy client is unavailable. Check your proxy settings and reload.',
	proxyReady:
		'The Wisp proxy did not become ready. Check your proxy settings and reload.',
	readyTimeout:
		'The Wisp proxy timed out while starting. Check your proxy settings and reload.',
	requestTimeout:
		'The AI request timed out. Check your provider and Wisp connection before trying again.',
	network:
		'The AI request could not be completed through Wisp. Check your API base URL, provider, and proxy connection.',
	redirect:
		'The AI provider returned a redirect. Use its final HTTPS API base URL; credentials were not forwarded to a redirect.',
	invalidResponse:
		'The AI provider returned an invalid JSON response. Check the API base URL and OpenAI compatibility.',
	largeResponse:
		'The AI provider response exceeded the 2 MB limit. Request a shorter reply or use another model.',
	noModels:
		'The AI provider returned no models. Enter a model manually or check the API base URL.',
	invalidModels:
		'The AI provider returned an invalid model list. Enter a model manually or check the API base URL.',
	invalidChat:
		'The AI provider returned no usable assistant text. Check the model and OpenAI compatibility.'
} as const;

function abortError(): Error {
	const error = new Error(
		'AI request stopped. The provider may still finish processing it.'
	);
	error.name = 'AbortError';
	return error;
}

function checkAbort(signal?: AbortSignal): void {
	if (signal?.aborted) throw abortError();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeBaseUrl(value: unknown): string {
	if (
		typeof value !== 'string' ||
		value.length > 4096 ||
		!value.startsWith('https://') ||
		/[\s\u0000-\u001f\u007f-\u009f\\?#]/u.test(value) ||
		/%(?![0-9a-f]{2})|%(?:0[0-9a-f]|1[0-9a-f]|7f)/i.test(value)
	) {
		throw new AIChatError(ERRORS.baseUrl);
	}
	try {
		const parsed = new URL(value);
		const authorityEnd = value.indexOf('/', 'https://'.length);
		const authority = value.slice(
			'https://'.length,
			authorityEnd === -1 ? undefined : authorityEnd
		);
		const path = authorityEnd === -1 ? '/' : value.slice(authorityEnd);
		// URL parsing must not silently fix a different authority or path (for
		// example backslashes, dot segments, encoded hostnames, or odd IPv4 forms).
		if (
			parsed.protocol !== 'https:' ||
			!parsed.hostname ||
			authority.includes('@') ||
			parsed.username ||
			parsed.password ||
			parsed.search ||
			parsed.hash ||
			parsed.origin !== `https://${authority}` ||
			parsed.pathname !== path
		) {
			throw new AIChatError(ERRORS.baseUrl);
		}
		return value.replace(/\/+$/, '');
	} catch {
		throw new AIChatError(ERRORS.baseUrl);
	}
}

function validateConnection(connection: Pick<AIConnection, 'baseUrl' | 'apiKey'>) {
	if (!isRecord(connection)) throw new AIChatError(ERRORS.baseUrl);
	const baseUrl = normalizeBaseUrl(connection.baseUrl);
	const rawKey = connection.apiKey;
	if (
		typeof rawKey !== 'string' ||
		rawKey.length > 8192 ||
		CONTROLS.test(rawKey)
	) {
		throw new AIChatError(ERRORS.apiKey);
	}
	const apiKey = rawKey.trim();
	if (!apiKey || /[^\x21-\x7e]/.test(apiKey)) {
		throw new AIChatError(ERRORS.apiKey);
	}
	return { baseUrl, apiKey };
}

function modelName(value: unknown): string | undefined {
	if (
		typeof value !== 'string' ||
		value.length > MAX_MODEL_LENGTH ||
		CONTROLS.test(value)
	) {
		return undefined;
	}
	return value.trim() || undefined;
}

function sanitizeMessageToolCalls(value: unknown): AIMessageToolCall[] | undefined {
	if (value === undefined || value === null) return undefined;
	if (!Array.isArray(value)) throw new AIChatError(ERRORS.messages);
	if (value.length === 0) return undefined;
	return value.map(entry => {
		if (!isRecord(entry)) throw new AIChatError(ERRORS.messages);
		if (typeof entry.id !== 'string' || !entry.id.trim()) {
			throw new AIChatError(ERRORS.messages);
		}
		const fn = entry.function;
		if (!isRecord(fn)) throw new AIChatError(ERRORS.messages);
		if (typeof fn.name !== 'string' || !fn.name.trim()) {
			throw new AIChatError(ERRORS.messages);
		}
		if (
			typeof fn.arguments !== 'string' ||
			fn.arguments.length > MAX_TOOL_CALL_ARGUMENTS_LENGTH
		) {
			throw new AIChatError(ERRORS.messages);
		}
		const sanitized: AIMessageToolCall = {
			id: entry.id,
			type: 'function',
			function: { name: fn.name, arguments: fn.arguments }
		};
		return sanitized;
	});
}

function validateMessages(messages: AIMessage[]): AIMessage[] {
	if (
		!Array.isArray(messages) ||
		messages.length === 0 ||
		messages.length > MAX_MESSAGES
	) {
		throw new AIChatError(ERRORS.messages);
	}
	let totalLength = 0;
	const validated: AIMessage[] = [];
	for (const message of messages) {
		if (
			!isRecord(message) ||
			(message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool' && message.role !== 'system')
		) {
			throw new AIChatError(ERRORS.messages);
		}
		const raw = message as Record<string, unknown>;
		if (message.role === 'system') {
			// Only first-party code may add system messages (agent framing);
			// they are rebuilt stripped like every other role.
			if (typeof raw.content !== 'string' || !raw.content.trim() || raw.content.length > MAX_MESSAGE_LENGTH) {
				throw new AIChatError(ERRORS.messages);
			}
			totalLength += raw.content.length;
			if (totalLength > MAX_CONVERSATION_LENGTH) {
				throw new AIChatError(ERRORS.messages);
			}
			validated.push({ role: 'system', content: raw.content });
			continue;
		}
		if (message.role === 'tool') {
			if (typeof raw.tool_call_id !== 'string' || !raw.tool_call_id.trim()) {
				throw new AIChatError(ERRORS.messages);
			}
			// Tool results are strings, and an empty result string is valid.
			if (typeof raw.content !== 'string' || raw.content.length > MAX_MESSAGE_LENGTH) {
				throw new AIChatError(ERRORS.messages);
			}
			totalLength += raw.content.length;
			if (totalLength > MAX_CONVERSATION_LENGTH) {
				throw new AIChatError(ERRORS.messages);
			}
			// Never forward arbitrary properties supplied on a message object.
			validated.push({
				role: 'tool',
				content: raw.content,
				tool_call_id: raw.tool_call_id
			});
			continue;
		}
		// tool_calls is recognised (and validated) only on assistant messages;
		// on other roles it is stripped like every other unknown property.
		const toolCalls =
			message.role === 'assistant' ? sanitizeMessageToolCalls(raw.tool_calls) : undefined;
		const hasToolCalls = toolCalls !== undefined && toolCalls.length > 0;
		let content: AIMessage['content'];
		let textLength = 0;
		if (typeof raw.content === 'string') {
			if (raw.content.length > MAX_MESSAGE_LENGTH) {
				throw new AIChatError(ERRORS.messages);
			}
			if (!raw.content.trim()) {
				if (!hasToolCalls) throw new AIChatError(ERRORS.messages);
				content = '';
			} else {
				content = raw.content;
				textLength = raw.content.length;
			}
		} else if (Array.isArray(raw.content)) {
			if (hasToolCalls && raw.content.length === 0) {
				content = '';
			} else {
				const parts: AIMessagePart[] = [];
				let images = 0;
				for (const part of raw.content) {
					if (!isRecord(part)) throw new AIChatError(ERRORS.messages);
					if (part.type === 'text' && typeof part.text === 'string') {
						if (part.text.length > MAX_MESSAGE_LENGTH) throw new AIChatError(ERRORS.messages);
						parts.push({ type: 'text', text: part.text });
						textLength += part.text.length;
					} else if (
						part.type === 'image_url' &&
						isRecord(part.image_url) &&
						typeof part.image_url.url === 'string' &&
						part.image_url.url.length <= MAX_IMAGE_DATA_URL_LENGTH &&
						IMAGE_DATA_URL.test(part.image_url.url)
					) {
						parts.push({ type: 'image_url', image_url: { url: part.image_url.url } });
						images += 1;
					} else {
						throw new AIChatError(ERRORS.messages);
					}
				}
				if (parts.length === 0 || images > MAX_IMAGES_PER_MESSAGE || (textLength === 0 && images === 0)) {
					throw new AIChatError(ERRORS.messages);
				}
				content = parts;
			}
		} else if (hasToolCalls && (raw.content === null || raw.content === undefined)) {
			content = '';
		} else {
			throw new AIChatError(ERRORS.messages);
		}
		totalLength += textLength;
		if (totalLength > MAX_CONVERSATION_LENGTH) {
			throw new AIChatError(ERRORS.messages);
		}
		// Never forward arbitrary properties such as tools, a second key, or
		// provider-specific instructions supplied on a message object.
		if (hasToolCalls) {
			validated.push({ role: message.role, content, tool_calls: toolCalls });
		} else {
			validated.push({ role: message.role, content });
		}
	}
	return validated;
}

function bestEffort(action: () => unknown): void {
	try {
		void Promise.resolve(action()).catch(() => {});
	} catch {
		// Stream cancellation is not supported uniformly by every transport.
	}
}

function cancelResponse(response: Response): void {
	bestEffort(() => response.body?.cancel());
}

function createOperation(signal: AbortSignal | undefined, readyTimeoutMs: number) {
	let failure: Error | undefined;
	let deadline = Number.POSITIVE_INFINITY;
	let timeoutMessage: string = ERRORS.readyTimeout;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let rejectCancellation!: (reason: Error) => void;
	const cancellations = new Set<() => unknown>();
	const cancelled = new Promise<never>((_resolve, reject) => {
		rejectCancellation = reject;
	});
	// The signal can fire between phases, when no wait is currently attached.
	void cancelled.catch(() => {});

	function stop(error: Error): void {
		if (failure) return;
		failure = error;
		for (const cancel of cancellations) bestEffort(cancel);
		rejectCancellation(error);
	}

	function check(): void {
		if (signal?.aborted) stop(abortError());
		if (!failure && Date.now() >= deadline) {
			stop(new AIChatError(timeoutMessage));
		}
		if (failure) throw failure;
	}

	function phase(timeoutMs: number, message: string): void {
		check();
		clearTimeout(timer);
		deadline = Date.now() + timeoutMs;
		timeoutMessage = message;
		timer = setTimeout(() => stop(new AIChatError(message)), timeoutMs);
	}

	function wait<T>(work: () => T | PromiseLike<T>, discard?: (value: T) => void) {
		check();
		const pending = Promise.resolve()
			.then(() => {
				check();
				return work();
			})
			.then(value => {
				try {
					check();
				} catch (error) {
					if (discard) bestEffort(() => discard(value));
					throw error;
				}
				return value;
			});
		return Promise.race([pending, cancelled]);
	}

	const onAbort = () => stop(abortError());
	phase(readyTimeoutMs, ERRORS.readyTimeout);
	signal?.addEventListener('abort', onAbort, { once: true });
	if (signal?.aborted) onAbort();

	return {
		check,
		phase,
		wait,
		onCancel(cancel: () => unknown) {
			if (failure) bestEffort(cancel);
			else cancellations.add(cancel);
			return () => cancellations.delete(cancel);
		},
		dispose() {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			cancellations.clear();
		}
	};
}

type Operation = ReturnType<typeof createOperation>;

async function readBoundedJson(response: Response, operation: Operation) {
	const contentType = response.headers.get('content-type') || '';
	if (/\btext\/html\b/i.test(contentType) || !response.body) {
		throw new AIChatError(ERRORS.invalidResponse);
	}
	const length = response.headers.get('content-length');
	if (length && /^\d+$/.test(length) && Number(length) > MAX_BODY_BYTES) {
		throw new AIChatError(ERRORS.largeResponse);
	}
	const reader = response.body.getReader();
	const removeCancellation = operation.onCancel(() => reader.cancel());
	// A fixed byte buffer also bounds memory when a provider sends millions of
	// tiny (or empty) chunks; collecting one string per chunk would not.
	const buffer = new Uint8Array(MAX_BODY_BYTES);
	let bytes = 0;
	try {
		while (true) {
			let chunk: ReadableStreamReadResult<Uint8Array>;
			try {
				chunk = await operation.wait(() => reader.read());
			} catch {
				operation.check();
				throw new AIChatError(ERRORS.network);
			}
			const { done, value } = chunk;
			if (done) break;
			if (!(value instanceof Uint8Array)) {
				throw new AIChatError(ERRORS.invalidResponse);
			}
			if (bytes + value.byteLength > MAX_BODY_BYTES) {
				throw new AIChatError(ERRORS.largeResponse);
			}
			buffer.set(value, bytes);
			bytes += value.byteLength;
		}
		try {
			const text = new TextDecoder('utf-8', { fatal: true }).decode(
				buffer.subarray(0, bytes)
			);
			return JSON.parse(text) as unknown;
		} catch {
			throw new AIChatError(ERRORS.invalidResponse);
		}
	} finally {
		removeCancellation();
		// Do not await cancel: some transports cannot interrupt a pending read.
		bestEffort(() => reader.cancel());
		bestEffort(() => reader.releaseLock());
	}
}

function httpError(status: number): AIChatError {
	if (status === 401) {
		return new AIChatError(
			'AI provider rejected the request (HTTP 401). Check your API key.'
		);
	}
	if (status === 403) {
		return new AIChatError(
			'AI provider denied access (HTTP 403). Check your API key and model permissions.'
		);
	}
	if (status === 429) {
		return new AIChatError(
			'AI provider rate or usage limit reached (HTTP 429). Check your quota and try again later.'
		);
	}
	if (status >= 500) {
		return new AIChatError(
			`AI provider is unavailable (HTTP ${status}). Try again later.`
		);
	}
	if (status === 404) {
		return new AIChatError(
			'AI endpoint was not found (HTTP 404). Check the API base URL and model.'
		);
	}
	return new AIChatError(
		`AI provider rejected the request (HTTP ${status}). Check the API base URL, model, and provider settings.`
	);
}

function parseModels(value: unknown): string[] {
	if (
		!isRecord(value) ||
		!Array.isArray(value.data) ||
		value.data.length > MAX_MODELS
	) {
		throw new AIChatError(ERRORS.invalidModels);
	}
	if (value.data.length === 0) throw new AIChatError(ERRORS.noModels);
	const names = new Set<string>();
	for (const item of value.data) {
		const name = isRecord(item) ? modelName(item.id) : undefined;
		if (!name) throw new AIChatError(ERRORS.invalidModels);
		names.add(name);
	}
	return [...names];
}

function chatMessage(value: unknown): Record<string, unknown> {
	if (!isRecord(value) || !Array.isArray(value.choices)) {
		throw new AIChatError(ERRORS.invalidChat);
	}
	const first: unknown = value.choices[0];
	if (!isRecord(first) || !isRecord(first.message)) {
		throw new AIChatError(ERRORS.invalidChat);
	}
	return first.message;
}

function parseChatContent(content: unknown): string {
	if (typeof content === 'string') {
		return content;
	}
	if (Array.isArray(content) && content.length <= 1000) {
		return content
			.map(part => {
				if (
					!isRecord(part) ||
					(part.type !== 'text' && part.type !== 'output_text') ||
					typeof part.text !== 'string'
				) {
					throw new AIChatError(ERRORS.invalidChat);
				}
				return part.text;
			})
			.join('');
	}
	throw new AIChatError(ERRORS.invalidChat);
}

function parseResponseToolCalls(value: unknown): AIToolCall[] {
	if (!Array.isArray(value)) return [];
	const calls: AIToolCall[] = [];
	value.forEach((entry, index) => {
		if (!isRecord(entry)) return;
		const fn = entry.function;
		if (!isRecord(fn)) return;
		if (typeof fn.name !== 'string' || !fn.name.trim()) return;
		const id =
			typeof entry.id === 'string' && entry.id.trim()
				? entry.id
				: `call_generated_${index}`;
		let args: Record<string, unknown> = {};
		if (typeof fn.arguments === 'string') {
			try {
				const parsed: unknown = JSON.parse(fn.arguments);
				if (isRecord(parsed)) args = parsed;
			} catch {
				args = {};
			}
		} else if (isRecord(fn.arguments)) {
			args = fn.arguments;
		}
		calls.push({ id, name: fn.name, args });
	});
	// Bound approval prompts per turn: a provider/page must not force
	// dozens of sequential approval dialogs in one response.
	return calls.slice(0, MAX_TOOL_CALLS_PER_TURN);
}

function parseChatTurn(value: unknown): AIChatTurn {
	const message = chatMessage(value);
	const toolCalls = parseResponseToolCalls(message.tool_calls);
	let text = '';
	let malformedContent = false;
	try {
		text = parseChatContent(message.content);
	} catch {
		// A tool-call turn may carry no usable text content at all.
		malformedContent = true;
	}
	const content = !malformedContent && text.trim() ? text : null;
	if (!content && toolCalls.length === 0) {
		throw new AIChatError(ERRORS.invalidChat);
	}
	return { content, toolCalls };
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
	return (
		typeof value === 'object' &&
		value !== null &&
		'aborted' in value &&
		typeof (value as { addEventListener?: unknown }).addEventListener === 'function'
	);
}

function timeoutOption(value: number | undefined, fallback: number): number {
	const timeout = value ?? fallback;
	if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 2_147_483_647) {
		throw new AIChatError('AI request deadlines must be finite positive durations.');
	}
	return timeout;
}

/**
 * Dependency injection is only for testing; production uses the existing page's
 * BareCompatibleClient. There is deliberately no native fetch or retry path.
 *
 * This transport does not accept AbortSignal. Stop/deadlines reject stale work
 * locally and best-effort cancel response streams, but cannot guarantee that a
 * provider stops processing (or billing). Never close the shared transport.
 */
export function createAIChatClient(options: AIChatClientOptions = {}) {
	const getWindow =
		options.getWindow ?? (() => (typeof window === 'undefined' ? undefined : window));
	const waitForController = options.waitForController ?? waitForProxyController;
	const readyTimeoutMs = timeoutOption(options.readyTimeoutMs, 45_000);
	const requestTimeoutMs = timeoutOption(options.requestTimeoutMs, 120_000);

	async function requestJson<T>(
		connection: { baseUrl: string; apiKey: string },
		path: string,
		body: string | undefined,
		signal: AbortSignal | undefined,
		parse: (value: unknown) => T
	): Promise<T> {
		const operation = createOperation(signal, readyTimeoutMs);
		try {
			const win = getWindow();
			if (!win) throw new AIChatError(ERRORS.proxyUnavailable);
			try {
				await operation.wait(() => waitForController(win, readyTimeoutMs));
			} catch {
				operation.check();
				throw new AIChatError(ERRORS.proxyReady);
			}
			operation.check();
			const client = (
				win as unknown as { client?: Pick<BareCompatibleClient, 'fetch'> }
			).client;
			if (!client || typeof client.fetch !== 'function') {
				throw new AIChatError(ERRORS.proxyUnavailable);
			}
			operation.phase(requestTimeoutMs, ERRORS.requestTimeout);
			const headers: [string, string][] = [
				['Authorization', `Bearer ${connection.apiKey}`],
				['Accept', 'application/json']
			];
			if (body !== undefined) headers.push(['Content-Type', 'application/json']);
			const response = await operation.wait(
				async () => {
					try {
						return await client.fetch(`${connection.baseUrl}/${path}`, {
							method: body === undefined ? 'GET' : 'POST',
							headers,
							...(body === undefined ? {} : { body }),
							// The transport's automatic redirects reuse Authorization,
							// including across origins. maxRedirects: 0 is not sufficient.
							redirect: 'error'
						});
					} catch {
						operation.check();
						throw new AIChatError(ERRORS.network);
					}
				},
				cancelResponse
			);
			const removeCancellation = operation.onCancel(() => cancelResponse(response));
			try {
				const status = response.status;
				if (!Number.isInteger(status) || status < 100 || status > 599) {
					throw new AIChatError(ERRORS.invalidResponse);
				}
				if (response.redirected || (status >= 300 && status < 400)) {
					throw new AIChatError(ERRORS.redirect);
				}
				if (status < 200 || status >= 300) throw httpError(status);
				const value = await readBoundedJson(response, operation);
				operation.check();
				const result = parse(value);
				operation.check();
				return result;
			} finally {
				removeCancellation();
				cancelResponse(response);
			}
		} catch (error) {
			operation.check();
			if (error instanceof AIChatError) throw error;
			// Never echo network exceptions, statusText, or provider error bodies:
			// any of those may contain credentials, URLs, or untrusted markup.
			throw new AIChatError(ERRORS.network);
		} finally {
			operation.dispose();
		}
	}

	async function requestChatTurn(
		connection: AIConnection,
		messages: AIMessage[],
		tools: readonly unknown[] | null | undefined,
		signal: AbortSignal | undefined
	): Promise<AIChatTurn> {
		checkAbort(signal);
		const validated = validateConnection(connection);
		const model = modelName(connection.model);
		if (!model) throw new AIChatError(ERRORS.model);
		const payload: Record<string, unknown> = {
			model,
			messages: validateMessages(messages),
			stream: false
		};
		if (Array.isArray(tools) && tools.length > 0) {
			payload.tools = tools;
			payload.tool_choice = 'auto';
		}
		const body = JSON.stringify(payload);
		return requestJson(validated, 'chat/completions', body, signal, parseChatTurn);
	}

	return {
		async fetchAIModels(
			connection: Pick<AIConnection, 'baseUrl' | 'apiKey'>,
			signal?: AbortSignal
		): Promise<string[]> {
			checkAbort(signal);
			return requestJson(
				validateConnection(connection),
				'models',
				undefined,
				signal,
				parseModels
			);
		},
		async requestAIChat(
			connection: AIConnection,
			messages: AIMessage[],
			signal?: AbortSignal,
			tools?: readonly unknown[] | null
		): Promise<string> {
			// Tolerate tools passed in the signal position by untyped callers.
			let effectiveSignal: unknown = signal;
			let effectiveTools: unknown = tools;
			if (Array.isArray(effectiveSignal)) {
				const maybeTools = effectiveSignal;
				if (isAbortSignalLike(effectiveTools)) {
					effectiveSignal = effectiveTools;
					effectiveTools = maybeTools;
				} else if (effectiveTools === undefined) {
					effectiveTools = maybeTools;
					effectiveSignal = undefined;
				}
			}
			const turn = await requestChatTurn(
				connection,
				messages,
				effectiveTools as readonly unknown[] | null | undefined,
				effectiveSignal as AbortSignal | undefined
			);
			return turn.content ?? '';
		},
		async requestAIChatTurn(
			connection: AIConnection,
			messages: AIMessage[],
			tools?: readonly unknown[] | AbortSignal | null,
			signal?: AbortSignal
		): Promise<AIChatTurn> {
			// Tolerate a signal passed in the tools position by untyped callers.
			let effectiveTools: unknown = tools;
			let effectiveSignal: unknown = signal;
			if (isAbortSignalLike(effectiveTools)) {
				if (effectiveSignal === undefined) effectiveSignal = effectiveTools;
				effectiveTools = undefined;
			}
			return requestChatTurn(
				connection,
				messages,
				effectiveTools as readonly unknown[] | null | undefined,
				effectiveSignal as AbortSignal | undefined
			);
		}
	};
}

const defaultClient = createAIChatClient();

export async function fetchAIModels(
	connection: Pick<AIConnection, 'baseUrl' | 'apiKey'>,
	signal?: AbortSignal
): Promise<string[]> {
	return defaultClient.fetchAIModels(connection, signal);
}

export async function requestAIChat(
	connection: AIConnection,
	messages: AIMessage[],
	signal?: AbortSignal,
	tools?: readonly unknown[] | null
): Promise<string> {
	return defaultClient.requestAIChat(connection, messages, signal, tools);
}

export async function requestAIChatTurn(
	connection: AIConnection,
	messages: AIMessage[],
	tools?: readonly unknown[] | AbortSignal | null,
	signal?: AbortSignal
): Promise<AIChatTurn> {
	return defaultClient.requestAIChatTurn(connection, messages, tools, signal);
}
