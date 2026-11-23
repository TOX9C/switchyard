import { DirectError } from "../domain/errors.ts";
import type { ClientProtocol, UpstreamProtocol } from "../domain/types.ts";
import { chatCodec } from "./chat.ts";
import { anthropicCodec } from "./anthropic.ts";
import { responsesCodec } from "./responses.ts";
import type { SseEvent } from "./sse.ts";

export type { SseEvent } from "./sse.ts";
export { encodeSse, parseSse } from "./sse.ts";

export type Usage = {
	inputTokens: number | null;
	outputTokens: number | null;
	cachedInputTokens: number | null;
	reasoningTokens: number | null;
};

export type ChatRequest = Record<string, unknown>;
export type ChatChunk = Record<string, unknown>;
export type StreamTransform<I, O> = { push(i: I): O[]; end(): O[] };

export interface ProtocolCodec {
	requestToChat(body: unknown): ChatRequest;
	requestFromChat(chat: ChatRequest, model: string): unknown;
	responseToChat(json: unknown): { chat: Record<string, unknown>; usage: Usage };
	responseFromChat(chat: Record<string, unknown>, model: string): unknown;
	streamToChat(): StreamTransform<SseEvent, ChatChunk>;
	streamFromChat(model: string): StreamTransform<ChatChunk, SseEvent>;
	errorBody(e: DirectError): unknown;
	extractUsage(event: SseEvent): Usage | null;
}

export const codecs: Record<"openai-chat" | "anthropic" | "openai-responses", ProtocolCodec> = {
	"openai-chat": chatCodec,
	anthropic: anthropicCodec,
	"openai-responses": responsesCodec,
};

export function translateRequest(
	from: ClientProtocol,
	to: UpstreamProtocol,
	body: unknown,
	model: string,
): unknown {
	if (from === to) {
		return typeof body === "object" && body !== null && !Array.isArray(body)
			? { ...(body as Record<string, unknown>), model }
			: body;
	}
	const chat = codecs[from].requestToChat(body);
	if (to !== "openai-chat" && to !== "anthropic" && to !== "openai-responses") {
		throw new DirectError(501, "INVALID_REQUEST", "upstream codec not built yet");
	}
	return codecs[to].requestFromChat(chat, model);
}
