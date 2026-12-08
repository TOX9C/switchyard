// Ported from cliproxy/internal/translator/codex/openai/chat-completions @ 47f18e4
// openai-chat -> openai-responses (ChatGPT Codex) translator wiring.
import type { StreamTranslator, TranslateContext, Translator } from "../../types.ts";
import { rec } from "../../openai-responses/util.ts";
import { chatRequestToResponses } from "./request.ts";
import { rawUsage, responsesToChatCompletion } from "./response.ts";
import { codexChatStream } from "./stream.ts";

export const chatToResponsesTranslator: Translator = {
	from: "openai-chat",
	to: "openai-responses",
	request(body: unknown, ctx: TranslateContext): unknown {
		return chatRequestToResponses(body, ctx.model, ctx.stream);
	},
	response(body: unknown, ctx: TranslateContext) {
		return { body: responsesToChatCompletion(body, ctx.clientRequest), usage: rawUsage(rec(body).usage) };
	},
	stream(ctx: TranslateContext): StreamTranslator {
		return codexChatStream(ctx);
	},
};
