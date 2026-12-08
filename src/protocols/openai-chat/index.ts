import type { Translator } from "../types.ts";
import { openaiChatTranslator } from "./openai.ts";
import { claudeTranslator } from "./claude.ts";
import { geminiTranslator } from "./gemini.ts";
import { chatToResponsesTranslator } from "./responses/index.ts";

export const chatTranslators: readonly Translator[] = [
	openaiChatTranslator,
	claudeTranslator,
	geminiTranslator,
	chatToResponsesTranslator,
];
