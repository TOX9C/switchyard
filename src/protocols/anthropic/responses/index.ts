// Ported from cliproxy/internal/translator/codex/claude @ 47f18e4
// anthropic -> openai-responses (ChatGPT Codex) translator wiring.
import type { StreamTranslator, TranslateContext, Translator } from "../../types.ts";
import { isRecord } from "../shared/json.ts";
import { claudeRequestToResponses } from "./request.ts";
import { rawUsage, responsesToClaudeMessage } from "./response.ts";
import { codexClaudeStream } from "./stream.ts";

export const anthropicToResponses: Translator = {
	from: "anthropic",
	to: "openai-responses",
	request(body: unknown, ctx: TranslateContext): unknown {
		return claudeRequestToResponses(body, ctx.model);
	},
	response(body: unknown, ctx: TranslateContext) {
		const usage = isRecord(body) ? body.usage : undefined;
		return { body: responsesToClaudeMessage(body, ctx.clientRequest), usage: rawUsage(usage) };
	},
	stream(ctx: TranslateContext): StreamTranslator {
		return codexClaudeStream(ctx);
	},
};
