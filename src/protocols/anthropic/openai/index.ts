// Ported from cliproxy/internal/translator/openai/claude @ 47f18e4
// anthropic -> openai-chat translator wiring.

import type { StreamTranslator, TranslateContext, Translator } from "../../types.ts";
import { convertClaudeRequestToOpenAI } from "./request.ts";
import { convertOpenAIResponseToClaudeNonStream, openAIUsage } from "./response.ts";
import { OpenAIClaudeStream } from "./stream.ts";

export const anthropicToOpenAIChat: Translator = {
	from: "anthropic",
	to: "openai-chat",
	request(body: unknown, ctx: TranslateContext): unknown {
		return convertClaudeRequestToOpenAI(ctx.model, body, ctx.stream);
	},
	response(body: unknown) {
		return { body: convertOpenAIResponseToClaudeNonStream(body), usage: openAIUsage(body) };
	},
	stream(_ctx: TranslateContext): StreamTranslator {
		return new OpenAIClaudeStream(_ctx);
	},
};
