import type { DirectError } from "../domain/errors.ts";
import type { ClientProtocol, UpstreamProtocol } from "../domain/types.ts";
import { chatCodec } from "./chat.ts";
import { anthropicCodec } from "./anthropic.ts";
import { responsesCodec } from "./responses.ts";
import { geminiCodec } from "./gemini.ts";
import { antigravityCodec } from "./antigravity.ts";
import type { SseEvent } from "./sse.ts";
import type { AntigravityContext } from "./antigravity.ts";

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

export const upstreamCodecs = {
	gemini: geminiCodec,
	antigravity: antigravityCodec,
} satisfies Record<"gemini" | "antigravity", Omit<ProtocolCodec, "errorBody">>;

export function translateChat(
	chat: ChatRequest,
	to: UpstreamProtocol,
	model: string,
	ctx?: AntigravityContext,
): unknown {
	if (to === "gemini") {
		return upstreamCodecs.gemini.requestFromChat(chat, model);
	}
	if (to === "antigravity") {
		return antigravityCodec.requestFromChat(chat, model, ctx);
	}
	return codecs[to].requestFromChat(chat, model);
}

export function translateRequest(
	from: ClientProtocol,
	to: UpstreamProtocol,
	body: unknown,
	model: string,
	ctx?: AntigravityContext,
): unknown {
	if (from === to) {
		return typeof body === "object" && body !== null && !Array.isArray(body)
			? { ...(body as Record<string, unknown>), model }
			: body;
	}
	return translateChat(codecs[from].requestToChat(body), to, model, ctx);
}
