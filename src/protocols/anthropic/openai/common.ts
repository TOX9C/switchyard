// Ported from cliproxy/internal/translator/openai/claude/openai_claude_response.go @ 47f18e4
// Shared helpers for the OpenAI->Anthropic response translators.

import type { SseEvent } from "../../sse.ts";
import { getPath, isRecord, stringifyGo } from "../shared/json.ts";
import { fixJSON, isJSONObjectText } from "../shared/jsonfix.ts";

const g = getPath;

export interface ToolCallAccumulator {
	id: string;
	name: string;
	args: string;
	startEmitted: boolean;
}

export interface InterleavedChunk {
	type: "text" | "thinking";
	text: string;
}

export function sse(event: string, payload: unknown): SseEvent {
	return { event, data: stringifyGo(payload) };
}

export function asStr(v: unknown): string {
	return typeof v === "string" ? v : "";
}

export function asInt(v: unknown): number {
	return typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0;
}

// ---------- reasoning text collection ----------

export function collectOpenAIReasoningTexts(node: unknown): string[] {
	const texts: string[] = [];
	if (node === undefined || node === null) return texts;
	if (Array.isArray(node)) {
		for (const item of node) texts.push(...collectOpenAIReasoningTexts(item));
		return texts;
	}
	if (typeof node === "string") {
		if (node !== "") texts.push(node);
		return texts;
	}
	if (isRecord(node)) {
		if ("text" in node) {
			const text = node.text;
			if (typeof text === "string" && text !== "") texts.push(text);
		} else {
			// ojson .Raw for scalars; approximate with JSON text when not object/array.
			const t = typeof node;
			if (t !== "object") {
				const raw = stringifyGo(node);
				if (raw !== "" && !raw.startsWith("{") && !raw.startsWith("[")) texts.push(raw);
			}
		}
	}
	return texts;
}

export function collectOpenAIObjectReasoningTexts(obj: unknown): string[] {
	if (!isRecord(obj) && !Array.isArray(obj)) return [];
	for (const path of ["reasoning_content", "reasoning", "reasoning_details"]) {
		const texts = collectOpenAIReasoningTexts(getPath(obj, path));
		if (texts.length > 0) return texts;
	}
	return [];
}

export function extractOpenAIContentPartThinkingText(part: unknown): string {
	for (const field of ["thinking", "reasoning", "reasoning_content", "text"]) {
		const texts = collectOpenAIReasoningTexts(isRecord(part) ? part[field] : undefined);
		if (texts.length > 0) return texts.join("");
	}
	return "";
}

// ---------- usage ----------

export function extractOpenAIUsage(usage: unknown): { input: number; output: number; cached: number; cacheWrite: number } {
	if (usage === undefined || usage === null || !isRecord(usage)) {
		return { input: 0, output: 0, cached: 0, cacheWrite: 0 };
	}
	let input = asInt(getPath(usage, "prompt_tokens"));
	const output = asInt(getPath(usage, "completion_tokens"));
	const cached = asInt(getPath(usage, "prompt_tokens_details.cached_tokens"));
	let cacheWrite = asInt(getPath(usage, "prompt_tokens_details.cache_write_tokens"));
	if (cacheWrite <= 0) cacheWrite = asInt(getPath(usage, "prompt_tokens_details.cache_creation_tokens"));
	let deduct = 0;
	if (cached > 0) deduct += cached;
	if (cacheWrite > 0) deduct += cacheWrite;
	if (deduct > 0) input = Math.max(0, input - deduct);
	if (input < 0) input = 0;
	return { input, output, cached, cacheWrite };
}

// ---------- finish reason mapping ----------

export function mapOpenAIFinishReasonToAnthropic(reason: string): string {
	switch (reason) {
		case "stop":
			return "end_turn";
		case "length":
			return "max_tokens";
		case "tool_calls":
		case "function_call":
			return "tool_use";
		default:
			return "end_turn";
	}
}

export function mapOpenAINonStreamFinishReasonToAnthropic(reason: string, hasToolCall: boolean): string {
	if (hasToolCall && reason !== "length" && reason !== "content_filter") return "tool_use";
	return mapOpenAIFinishReasonToAnthropic(reason);
}

// ---------- stream state ----------
