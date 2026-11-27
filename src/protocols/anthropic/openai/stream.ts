// Ported from cliproxy/internal/translator/openai/claude/openai_claude_response.go @ 47f18e4
// OpenAI Chat Completions streaming chunks -> Anthropic Messages SSE events.
// ToolNameMap resolution needs the original request body, which the shared
// Translator contract does not pass to stream(); names pass through unchanged.

import type { StreamEnd, StreamTranslator, TranslateContext } from "../../types.ts";
import type { SseEvent } from "../../sse.ts";
import { getPath, isRecord, parseBody, stringifyGo } from "../shared/json.ts";
import {
	collectOpenAIObjectReasoningTexts,
	extractOpenAIContentPartThinkingText,
	extractOpenAIUsage,
	sse,
	asInt,
	asStr,
} from "./common.ts";
import { OpenAIClaudeStreamBase } from "./stream-base.ts";

const g = getPath;

export class OpenAIClaudeStream extends OpenAIClaudeStreamBase implements StreamTranslator {
	private convertChunk(rawJSON: string): SseEvent[] {
		const results: SseEvent[] = [];
		let root: unknown;
		try {
			root = JSON.parse(rawJSON);
		} catch {
			return results;
		}
		if (!isRecord(root)) return results;

		if (this.messageID === "") this.messageID = asStr(root.id);
		if (this.model === "") this.model = asStr(root.model);
		if (this.createdAt === 0) this.createdAt = asInt(root.created);

		const delta = g(root, "choices.0.delta");
		if (delta !== undefined && delta !== null) {
			if (!this.messageStarted) {
				results.push(
					sse("message_start", {
						type: "message_start",
						message: {
							id: this.messageID,
							type: "message",
							role: "assistant",
							model: this.model,
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 0, output_tokens: 0 },
						},
					}),
				);
				this.messageStarted = true;
			}

			for (const reasoningText of collectOpenAIObjectReasoningTexts(delta)) {
				this.emitThinkingDelta(reasoningText, results);
			}

			const content = isRecord(delta) ? delta.content : undefined;
			if (content !== undefined && content !== null) {
				if (Array.isArray(content)) {
					for (const part of content) {
						if (typeof part === "string") {
							this.emitTextDelta(part, results);
							continue;
						}
						if (!isRecord(part)) continue;
						switch (part.type) {
							case "thinking":
							case "reasoning":
								this.emitThinkingDelta(extractOpenAIContentPartThinkingText(part), results);
								break;
							case "text":
								this.emitTextDelta(asStr(part.text), results);
								break;
							default:
								this.emitTextDelta(stringifyGo(part), results);
						}
					}
				} else if (typeof content === "string" && content !== "") {
					this.emitTextDelta(content, results);
				}
			}

			const toolCalls = isRecord(delta) ? delta.tool_calls : undefined;
			if (Array.isArray(toolCalls)) {
				for (let arrayIndex = 0; arrayIndex < toolCalls.length; arrayIndex++) {
					const toolCall = toolCalls[arrayIndex];
					if (!isRecord(toolCall)) continue;
					let incomingID = "";
					if (typeof toolCall.id === "string") incomingID = toolCall.id;

					let index = asInt(toolCall.index);
					if (!("index" in toolCall)) {
						const pos = arrayIndex;
						index = pos;
						const mapped = this.omittedToolCallIndexes.get(pos);
						if (mapped !== undefined) index = mapped;
						const existing = this.toolCalls.get(index);
						if (existing !== undefined && incomingID !== "" && existing.id !== "" && existing.id !== incomingID) {
							let nextIndex = index + 1;
							for (const k of this.toolCalls.keys()) {
								if (k >= nextIndex) nextIndex = k + 1;
							}
							index = nextIndex;
							this.omittedToolCallIndexes.set(pos, index);
						}
					}

					let acc = this.toolCalls.get(index);
					if (acc === undefined) {
						acc = { id: "", name: "", args: "", startEmitted: false };
						this.toolCalls.set(index, acc);
					}
					if (incomingID !== "" && !acc.startEmitted) acc.id = incomingID;

					const fn = toolCall.function;
					if (isRecord(fn)) {
						if (!acc.startEmitted && typeof fn.name === "string" && fn.name !== "") {
							acc.name = fn.name;
						}
						if (fn.arguments !== undefined && fn.arguments !== null) {
							const argsText = typeof fn.arguments === "string" ? fn.arguments : stringifyGo(fn.arguments);
							if (argsText !== "") acc.args += argsText;
						}
					}

					if (!acc.startEmitted && acc.name !== "" && acc.id !== "" && !this.contentBlocksStopped) {
						if (this.openToolCallIndex === -1) {
							this.emitToolUseStart(index, acc, results);
						}
					}
				}
			}
		}

		const finishReason = g(root, "choices.0.finish_reason");
		if (finishReason !== undefined && finishReason !== null && asStr(finishReason) !== "") {
			const reason = asStr(finishReason);
			if (reason === "length") this.finishReason = "length";
			else if (reason === "content_filter") this.finishReason = "content_filter";
			else if (this.sawToolCall) this.finishReason = this.hasValidToolCallArguments() ? "tool_calls" : "length";
			else if (reason === "tool_calls") this.finishReason = "stop";
			else this.finishReason = reason;
			this.finalizeContentBlocks(results);
		}

		const usage = root.usage;
		const hasUsage = usage !== undefined && usage !== null;
		if (hasUsage) {
			const u = extractOpenAIUsage(usage);
			this.usageInput = u.input;
			this.usageOutput = u.output;
			this.usageCached = u.cached;
			this.usageCacheWrite = u.cacheWrite;
			this.lastUsage = usage;
		}

		const isTrailingUsageChunk =
			hasUsage &&
			g(root, "choices.0") === undefined &&
			(this.finishReason !== "" ||
				this.sawToolCall ||
				this.textBlockStarted ||
				this.thinkingBlockStarted ||
				this.contentAccumulator !== "" ||
				this.interleavedChunks.length > 0);

		if (!this.messageDeltaSent && isTrailingUsageChunk) {
			this.finalizeContentBlocks(results);
			this.emitMessageDelta(results);
			this.emitMessageStop(results);
		}

		return results;
	}

	push(event: SseEvent): SseEvent[] {
		let data = event.data;
		if (data.startsWith("data:")) data = data.slice(5).trim();
		if (data === "") return [];
		if (data === "[DONE]") {
			this.sawDone = true;
			const results: SseEvent[] = [];
			this.finalizeContentBlocks(results);
			if (!this.messageDeltaSent) this.emitMessageDelta(results);
			this.emitMessageStop(results);
			return results;
		}
		return this.convertChunk(data);
	}

	finish(): StreamEnd {
		const terminated = this.sawDone || this.finishReason !== "";
		if (!terminated) {
			return { events: [], terminated: false, usage: this.lastUsage === null ? null : { protocol: "openai-chat", usage: this.lastUsage } };
		}
		const results: SseEvent[] = [];
		this.finalizeContentBlocks(results);
		if (!this.messageDeltaSent) this.emitMessageDelta(results);
		this.emitMessageStop(results);
		return {
			events: results,
			terminated: true,
			usage: this.lastUsage === null ? null : { protocol: "openai-chat", usage: this.lastUsage },
		};
	}
}

export {
	collectOpenAIObjectReasoningTexts,
	collectOpenAIReasoningTexts,
	extractOpenAIContentPartThinkingText,
	extractOpenAIUsage,
	mapOpenAIFinishReasonToAnthropic,
	mapOpenAINonStreamFinishReasonToAnthropic,
} from "./common.ts";
