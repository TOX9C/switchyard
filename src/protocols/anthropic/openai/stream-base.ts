// Ported from cliproxy/internal/translator/openai/claude/openai_claude_response.go @ 47f18e4
// Stream state + emit helpers for the OpenAI->Anthropic translator (split from stream.ts).

import type { SseEvent } from "../../sse.ts";
import { sanitizeClaudeToolID } from "../shared/claude.ts";
import { fixJSON, isJSONObjectText } from "../shared/jsonfix.ts";
import { sse, mapOpenAIFinishReasonToAnthropic, type ToolCallAccumulator, type InterleavedChunk } from "./common.ts";
import type { TranslateContext } from "../../types.ts";

export class OpenAIClaudeStreamBase {
	protected messageID = "";
	protected model = "";
	protected createdAt = 0;
	protected sawToolCall = false;
	protected contentAccumulator = "";
	protected toolCalls = new Map<number, ToolCallAccumulator>();
	protected textBlockStarted = false;
	protected thinkingBlockStarted = false;
	protected finishReason = "";
	protected contentBlocksStopped = false;
	protected messageDeltaSent = false;
	protected messageStarted = false;
	protected messageStopSent = false;
	protected toolCallBlockIndexes = new Map<number, number>();
	protected omittedToolCallIndexes = new Map<number, number>();
	protected textBlockIndex = -1;
	protected thinkingBlockIndex = -1;
	protected nextContentBlockIndex = 0;
	protected openToolCallIndex = -1;
	protected interleavedChunks: InterleavedChunk[] = [];
	protected usageInput = 0;
	protected usageOutput = 0;
	protected usageCached = 0;
	protected usageCacheWrite = 0;
	protected sawDone = false;
	protected lastUsage: unknown = null;
	protected ctx: TranslateContext;

	constructor(ctx: TranslateContext) {
		this.ctx = ctx;
	}
	protected toolContentBlockIndex(openAIToolIndex: number): number {
		const existing = this.toolCallBlockIndexes.get(openAIToolIndex);
		if (existing !== undefined) return existing;
		const idx = this.nextContentBlockIndex++;
		this.toolCallBlockIndexes.set(openAIToolIndex, idx);
		return idx;
	}

	protected hasValidToolCallArguments(): boolean {
		if (this.toolCalls.size === 0) return true;
		for (const acc of this.toolCalls.values()) {
			if (!acc.startEmitted && acc.name === "" && acc.id === "" && acc.args === "") continue;
			if (acc.args === "") continue;
			const argsStr = acc.args.trim();
			if (argsStr === "") return false;
			if (argsStr === "{}") continue;
			const fixed = fixJSON(argsStr);
			if (!isJSONObjectText(fixed)) return false;
		}
		return true;
	}

	protected effectiveFinishReason(): string {
		if (this.finishReason === "length" || this.finishReason === "content_filter") return this.finishReason;
		if (this.sawToolCall) {
			return this.hasValidToolCallArguments() ? "tool_calls" : "length";
		}
		return this.finishReason;
	}

	protected terminalFinishReason(): string {
		const reason = this.effectiveFinishReason();
		return reason !== "" ? reason : "stop";
	}

	protected emitThinkingDelta(text: string, results: SseEvent[]): void {
		if (text === "") return;
		if (this.openToolCallIndex !== -1) {
			const n = this.interleavedChunks.length;
			if (n > 0 && this.interleavedChunks[n - 1]!.type === "thinking") {
				this.interleavedChunks[n - 1]!.text += text;
			} else if (text.trim() !== "") {
				this.interleavedChunks.push({ type: "thinking", text });
			}
			return;
		}
		if (!this.thinkingBlockStarted && text.trim() === "") return;
		this.stopTextBlock(results);
		if (!this.thinkingBlockStarted) {
			if (this.thinkingBlockIndex === -1) {
				this.thinkingBlockIndex = this.nextContentBlockIndex++;
			}
			results.push(
				sse("content_block_start", {
					type: "content_block_start",
					index: this.thinkingBlockIndex,
					content_block: { type: "thinking", thinking: "" },
				}),
			);
			this.thinkingBlockStarted = true;
		}
		results.push(
			sse("content_block_delta", {
				type: "content_block_delta",
				index: this.thinkingBlockIndex,
				delta: { type: "thinking_delta", thinking: text },
			}),
		);
	}

	protected emitTextDelta(text: string, results: SseEvent[]): void {
		if (text === "") return;
		if (this.openToolCallIndex !== -1) {
			const n = this.interleavedChunks.length;
			if (n > 0 && this.interleavedChunks[n - 1]!.type === "text") {
				this.interleavedChunks[n - 1]!.text += text;
			} else {
				this.interleavedChunks.push({ type: "text", text });
			}
			this.contentAccumulator += text;
			return;
		}
		if (!this.textBlockStarted) {
			this.stopThinkingBlock(results);
			if (this.textBlockIndex === -1) {
				this.textBlockIndex = this.nextContentBlockIndex++;
			}
			results.push(
				sse("content_block_start", {
					type: "content_block_start",
					index: this.textBlockIndex,
					content_block: { type: "text", text: "" },
				}),
			);
			this.textBlockStarted = true;
		}
		results.push(
			sse("content_block_delta", {
				type: "content_block_delta",
				index: this.textBlockIndex,
				delta: { type: "text_delta", text },
			}),
		);
		this.contentAccumulator += text;
	}

	protected stopThinkingBlock(results: SseEvent[]): void {
		if (!this.thinkingBlockStarted) return;
		results.push(sse("content_block_stop", { type: "content_block_stop", index: this.thinkingBlockIndex }));
		this.thinkingBlockStarted = false;
		this.thinkingBlockIndex = -1;
	}

	protected stopTextBlock(results: SseEvent[]): void {
		if (!this.textBlockStarted) return;
		results.push(sse("content_block_stop", { type: "content_block_stop", index: this.textBlockIndex }));
		this.textBlockStarted = false;
		this.textBlockIndex = -1;
	}

	protected emitToolUseStart(openAIToolIndex: number, acc: ToolCallAccumulator, results: SseEvent[]): void {
		this.stopThinkingBlock(results);
		this.stopTextBlock(results);
		const blockIndex = this.toolContentBlockIndex(openAIToolIndex);
		results.push(
			sse("content_block_start", {
				type: "content_block_start",
				index: blockIndex,
				content_block: { type: "tool_use", id: sanitizeClaudeToolID(acc.id), name: acc.name, input: {} },
			}),
		);
		acc.startEmitted = true;
		this.sawToolCall = true;
		this.openToolCallIndex = openAIToolIndex;
	}

	protected emitBelatedToolUseStart(openAIToolIndex: number, acc: ToolCallAccumulator, results: SseEvent[]): boolean {
		if (acc.startEmitted) return true;
		if (acc.name === "" && acc.id === "" && acc.args === "") return false;
		if (acc.name === "") acc.name = `tool_${openAIToolIndex}`;
		this.emitToolUseStart(openAIToolIndex, acc, results);
		return true;
	}

	protected finalizeSingleToolCall(openAIToolIndex: number, results: SseEvent[]): void {
		const acc = this.toolCalls.get(openAIToolIndex);
		if (acc === undefined) return;
		if (!acc.startEmitted && !this.emitBelatedToolUseStart(openAIToolIndex, acc, results)) return;
		const blockIndex = this.toolContentBlockIndex(openAIToolIndex);
		if (acc.args !== "") {
			results.push(
				sse("content_block_delta", {
					type: "content_block_delta",
					index: blockIndex,
					delta: { type: "input_json_delta", partial_json: fixJSON(acc.args) },
				}),
			);
		}
		results.push(sse("content_block_stop", { type: "content_block_stop", index: blockIndex }));
		this.toolCallBlockIndexes.delete(openAIToolIndex);
		this.openToolCallIndex = -1;
	}

	protected emitBufferedInterleavedContent(results: SseEvent[]): void {
		for (const chunk of this.interleavedChunks) {
			if (chunk.text === "") continue;
			const idx = this.nextContentBlockIndex++;
			const blockType = chunk.type === "thinking" ? "thinking" : "text";
			const deltaType = chunk.type === "thinking" ? "thinking_delta" : "text_delta";
			const field = chunk.type === "thinking" ? "thinking" : "text";
			results.push(
				sse("content_block_start", {
					type: "content_block_start",
					index: idx,
					content_block: { type: blockType, [field]: "" },
				}),
				sse("content_block_delta", {
					type: "content_block_delta",
					index: idx,
					delta: { type: deltaType, [field]: chunk.text },
				}),
				sse("content_block_stop", { type: "content_block_stop", index: idx }),
			);
		}
		this.interleavedChunks = [];
	}

	protected finalizeContentBlocks(results: SseEvent[]): void {
		this.stopThinkingBlock(results);
		this.stopTextBlock(results);
		if (this.contentBlocksStopped) return;
		if (this.openToolCallIndex !== -1) {
			this.finalizeSingleToolCall(this.openToolCallIndex, results);
		}
		const indexes = [...this.toolCalls.keys()].sort((a, b) => a - b);
		for (const index of indexes) {
			const acc = this.toolCalls.get(index);
			if (acc === undefined || acc.startEmitted) continue;
			this.finalizeSingleToolCall(index, results);
		}
		this.contentBlocksStopped = true;
		this.emitBufferedInterleavedContent(results);
	}

	protected emitMessageDelta(results: SseEvent[]): void {
		if (this.messageDeltaSent) return;
		const usage: Record<string, unknown> = {
			type: "message_delta",
			delta: { stop_reason: mapOpenAIFinishReasonToAnthropic(this.terminalFinishReason()), stop_sequence: null },
			usage: { input_tokens: this.usageInput, output_tokens: this.usageOutput },
		};
		if (this.usageCached > 0) (usage.usage as Record<string, unknown>).cache_read_input_tokens = this.usageCached;
		if (this.usageCacheWrite > 0) (usage.usage as Record<string, unknown>).cache_creation_input_tokens = this.usageCacheWrite;
		results.push(sse("message_delta", usage));
		this.messageDeltaSent = true;
	}

	protected emitMessageStop(results: SseEvent[]): void {
		if (this.messageStopSent) return;
		results.push(sse("message_stop", { type: "message_stop" }));
		this.messageStopSent = true;
	}
}
