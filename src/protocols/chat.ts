import type { DirectError } from "../domain/errors.ts";
import type { SseEvent } from "./sse.ts";
import type { ChatChunk, ChatRequest, ProtocolCodec, Usage } from "./index.ts";

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function usageFromChat(usage: unknown): Usage | null {
	if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return null;
	const u = usage as Record<string, unknown>;
	const promptDetails =
		typeof u.prompt_tokens_details === "object" && u.prompt_tokens_details !== null
			? (u.prompt_tokens_details as Record<string, unknown>)
			: {};
	const completionDetails =
		typeof u.completion_tokens_details === "object" && u.completion_tokens_details !== null
			? (u.completion_tokens_details as Record<string, unknown>)
			: {};
	return {
		inputTokens: num(u.prompt_tokens),
		outputTokens: num(u.completion_tokens),
		cachedInputTokens: num(promptDetails.cached_tokens),
		reasoningTokens: num(completionDetails.reasoning_tokens),
	};
}

function errorType(status: number): string {
	if (status === 429) return "rate_limit_error";
	if (status >= 500) return "server_error";
	return "invalid_request_error";
}

export const chatCodec: ProtocolCodec = {
	requestToChat(body: unknown): ChatRequest {
		return body as ChatRequest;
	},

	requestFromChat(chat: ChatRequest, model: string): unknown {
		return { ...chat, model };
	},

	responseToChat(json: unknown) {
		const chat = json as Record<string, unknown>;
		return {
			chat,
			usage: usageFromChat(chat.usage) ?? {
				inputTokens: null,
				outputTokens: null,
				cachedInputTokens: null,
				reasoningTokens: null,
			},
		};
	},

	responseFromChat(chat: Record<string, unknown>, model: string): unknown {
		return { ...chat, model };
	},

	streamToChat() {
		let done = false;
		return {
			push(event: SseEvent): ChatChunk[] {
				if (done) return [];
				if (event.data === "[DONE]") {
					done = true;
					return [];
				}
				try {
					return [JSON.parse(event.data) as ChatChunk];
				} catch {
					return [];
				}
			},
			end(): ChatChunk[] {
				return [];
			},
		};
	},

	streamFromChat(_model: string) {
		let ended = false;
		return {
			push(chunk: ChatChunk): SseEvent[] {
				return [{ event: null, data: JSON.stringify(chunk) }];
			},
			end(): SseEvent[] {
				if (ended) return [];
				ended = true;
				return [{ event: null, data: "[DONE]" }];
			},
		};
	},

	errorBody(e: DirectError): unknown {
		return { error: { message: e.message, type: errorType(e.status), code: e.code } };
	},

	extractUsage(event: SseEvent): Usage | null {
		try {
			const data = JSON.parse(event.data) as Record<string, unknown>;
			return usageFromChat(data.usage);
		} catch {
			return null;
		}
	},
};
