// Anthropic Messages API protocol translators.
// Ported from cliproxy/internal/translator/{openai/claude,gemini/claude} @ 47f18e4.

import type { StreamTranslator, TranslateContext, Translator } from "../types.ts";
import {
	anthropicPassthroughRequest,
	anthropicPassthroughResponse,
	anthropicPassthroughStream,
} from "./passthrough.ts";
import { anthropicToOpenAIChat } from "./openai/index.ts";
import { anthropicToGemini } from "./gemini/index.ts";
import { anthropicToResponses } from "./responses/index.ts";

const anthropicToAnthropic: Translator = {
	from: "anthropic",
	to: "anthropic",
	request(body: unknown): unknown {
		return anthropicPassthroughRequest(body);
	},
	response(body: unknown) {
		return anthropicPassthroughResponse(body);
	},
	stream(ctx: TranslateContext): StreamTranslator {
		return anthropicPassthroughStream(ctx);
	},
};

export const anthropicTranslators: readonly Translator[] = [
	anthropicToAnthropic,
	anthropicToOpenAIChat,
	anthropicToGemini,
	anthropicToResponses,
];
