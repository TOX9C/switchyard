// Ported from CLIProxyAPI internal/translator/openai/openai/responses @ 47f18e4
import type { RawUsage, StreamTranslator, Translator, TranslateContext } from "../types.ts";
import type { SseEvent } from "../sse.ts";
import { requestToChat } from "./openai-chat-request.ts";
import { responseFromChat } from "./openai-chat-response.ts";
import { chatStreamToResponses } from "./openai-chat-stream.ts";
import { requestToClaude } from "./anthropic-request.ts";
import { responseFromClaude } from "./anthropic-response.ts";
import { claudeStreamToResponses } from "./anthropic-stream.ts";
import { requestToGemini } from "./gemini-request.ts";
import { responseFromGemini } from "./gemini-response.ts";
import { geminiStreamToResponses } from "./gemini-stream.ts";
import { responsesPassthrough } from "./passthrough.ts";

export const responsesToChat: Translator = {
	from: "openai-responses",
	to: "openai-chat",
	request: requestToChat,
	response(body: unknown, ctx: TranslateContext): { body: unknown; usage: RawUsage | null } {
		return responseFromChat(body, ctx);
	},
	stream(ctx: TranslateContext): StreamTranslator {
		return chatStreamToResponses(ctx);
	},
};

export const responsesToAnthropic: Translator = {
	from: "openai-responses",
	to: "anthropic",
	request: requestToClaude,
	response(body: unknown, ctx: TranslateContext): { body: unknown; usage: RawUsage | null } {
		return responseFromClaude(body, ctx);
	},
	stream(ctx: TranslateContext): StreamTranslator {
		return claudeStreamToResponses(ctx);
	},
};

export const responsesToGemini: Translator = {
	from: "openai-responses",
	to: "gemini",
	request: requestToGemini,
	response(body: unknown, ctx: TranslateContext): { body: unknown; usage: RawUsage | null } {
		return responseFromGemini(body, ctx);
	},
	stream(ctx: TranslateContext): StreamTranslator {
		return geminiStreamToResponses(ctx);
	},
};

export const responsesTranslators: readonly Translator[] = [
	responsesPassthrough,
	responsesToChat,
	responsesToAnthropic,
	responsesToGemini,
];
