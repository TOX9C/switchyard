// Ported from cliproxy/internal/translator/openai/claude/openai_claude_response.go @ 47f18e4
// OpenAI Chat Completions non-streaming response -> Anthropic Messages response.
// ToolNameMap resolution needs the original request body, which the shared
// Translator contract does not pass to response(); names pass through unchanged.

import type { RawUsage } from "../../types.ts";
import { getPath, isRecord, parseBody } from "../shared/json.ts";
import { sanitizeClaudeToolID } from "../shared/claude.ts";
import { fixJSON, isJSONObjectText, parseJSONLenient } from "../shared/jsonfix.ts";
import {
	collectOpenAIObjectReasoningTexts,
	extractOpenAIContentPartThinkingText,
	extractOpenAIUsage,
	mapOpenAINonStreamFinishReasonToAnthropic,
} from "./stream.ts";

const g = getPath;

function asStr(v: unknown): string {
	return typeof v === "string" ? v : "";
}

function appendToolUseBlock(
	blocks: unknown[],
	toolCall: unknown,
	toolNameMap: Map<string, string> | null,
): void {
	if (!isRecord(toolCall)) return;
	const fn = isRecord(toolCall.function) ? toolCall.function : {};
	const toolUse: Record<string, unknown> = {
		type: "tool_use",
		id: sanitizeClaudeToolID(asStr(toolCall.id)),
		name: mapToolName(toolNameMap, asStr(fn.name)),
		input: {},
	};
	const argsStr = fixJSON(asStr(fn.arguments));
	if (argsStr !== "" && isJSONObjectText(argsStr)) {
		const parsed = parseJSONLenient(argsStr);
		toolUse.input = parsed;
	} else {
		toolUse.input = {};
	}
	blocks.push(toolUse);
}

function mapToolName(toolNameMap: Map<string, string> | null, name: string): string {
	if (name === "" || toolNameMap === null) return name;
	const mapped = toolNameMap.get(canonicalToolName(name));
	return mapped !== undefined && mapped !== "" ? mapped : name;
}

function canonicalToolName(name: string): string {
	return name.trim().replace(/^_+/, "").toLowerCase();
}

function appendNonStreamingMessageContent(
	content: unknown,
	toolNameMap: Map<string, string> | null,
	blocks: unknown[],
	hasToolCall: { value: boolean },
): void {
	if (content === undefined || content === null) return;
	if (Array.isArray(content)) {
		let textBuilder = "";
		let thinkingBuilder = "";
		const flushText = (): void => {
			if (textBuilder === "") return;
			blocks.push({ type: "text", text: textBuilder });
			textBuilder = "";
		};
		const flushThinking = (): void => {
			if (thinkingBuilder === "") return;
			blocks.push({ type: "thinking", thinking: thinkingBuilder });
			thinkingBuilder = "";
		};
		for (const item of content) {
			if (!isRecord(item)) continue;
			switch (item.type) {
				case "text": {
					const text = asStr(item.text);
					if (text !== "") {
						flushThinking();
						textBuilder += text;
					}
					break;
				}
				case "tool_calls": {
					flushThinking();
					flushText();
					const toolCalls = item.tool_calls;
					if (Array.isArray(toolCalls)) {
						for (const tc of toolCalls) {
							hasToolCall.value = true;
							appendToolUseBlock(blocks, tc, toolNameMap);
						}
					}
					break;
				}
				case "reasoning":
				case "thinking": {
					const thinkingText = extractOpenAIContentPartThinkingText(item);
					if (thinkingBuilder !== "" || thinkingText.trim() !== "") {
						flushText();
						thinkingBuilder += thinkingText;
					}
					break;
				}
				default:
					flushThinking();
					flushText();
			}
		}
		flushThinking();
		flushText();
	} else if (typeof content === "string") {
		if (content !== "") blocks.push({ type: "text", text: content });
	}
}

export function convertOpenAIResponseToClaudeNonStream(body: unknown): unknown {
	const root = parseBody(body);
	const outDoc: Record<string, unknown> = {
		id: "",
		type: "message",
		role: "assistant",
		model: "",
		content: [],
		stop_reason: null,
		stop_sequence: null,
		usage: { input_tokens: 0, output_tokens: 0 },
	};
	outDoc.id = asStr(g(root, "id"));
	outDoc.model = asStr(g(root, "model"));

	const hasToolCall = { value: false };
	const blocks: unknown[] = [];
	let finishReason = "";

	const choices = g(root, "choices");
	if (Array.isArray(choices) && choices.length > 0) {
		const choice = choices[0];
		finishReason = asStr(g(choice, "finish_reason"));
		const message = isRecord(choice) ? choice.message : undefined;
		if (message !== undefined && message !== null) {
			for (const reasoningText of collectOpenAIObjectReasoningTexts(message)) {
				if (reasoningText.trim() === "") continue;
				blocks.push({ type: "thinking", thinking: reasoningText });
			}
			appendNonStreamingMessageContent(isRecord(message) ? message.content : undefined, null, blocks, hasToolCall);
			const toolCalls = isRecord(message) ? message.tool_calls : undefined;
			if (Array.isArray(toolCalls)) {
				for (const tc of toolCalls) {
					hasToolCall.value = true;
					appendToolUseBlock(blocks, tc, null);
				}
			}
		}
	}

	if (blocks.length > 0) outDoc.content = blocks;

	const respUsage = g(root, "usage");
	if (respUsage !== undefined && respUsage !== null) {
		const u = extractOpenAIUsage(respUsage);
		(outDoc.usage as Record<string, unknown>).input_tokens = u.input;
		(outDoc.usage as Record<string, unknown>).output_tokens = u.output;
		if (u.cached > 0) (outDoc.usage as Record<string, unknown>).cache_read_input_tokens = u.cached;
		if (u.cacheWrite > 0) (outDoc.usage as Record<string, unknown>).cache_creation_input_tokens = u.cacheWrite;
	}

	outDoc.stop_reason = mapOpenAINonStreamFinishReasonToAnthropic(finishReason, hasToolCall.value);
	return outDoc;
}

export function openAIUsage(body: unknown): RawUsage | null {
	const root = parseBody(body);
	const usage = g(root, "usage");
	if (usage === undefined || usage === null) return null;
	return { protocol: "openai-chat", usage };
}
