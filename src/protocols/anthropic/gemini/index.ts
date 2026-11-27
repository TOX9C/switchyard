// Ported from cliproxy/internal/translator/gemini/claude @ 47f18e4
// anthropic -> gemini translator wiring.

import type { StreamTranslator, TranslateContext, Translator } from "../../types.ts";
import { convertClaudeRequestToGemini } from "./request.ts";
import { convertGeminiResponseToClaudeNonStream, geminiUsage } from "./response.ts";
import { GeminiClaudeStream } from "./stream.ts";

export const anthropicToGemini: Translator = {
	from: "anthropic",
	to: "gemini",
	request(body: unknown, ctx: TranslateContext): unknown {
		return convertClaudeRequestToGemini(ctx.model, body);
	},
	response(body: unknown) {
		return { body: convertGeminiResponseToClaudeNonStream(body), usage: geminiUsage(body) };
	},
	stream(_ctx: TranslateContext): StreamTranslator {
		return new GeminiClaudeStream(_ctx);
	},
};
