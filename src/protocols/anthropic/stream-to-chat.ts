import type { ChatChunk } from "../index.ts";
import type { SseEvent } from "../sse.ts";
import type { StreamTransform } from "../index.ts";
import { num, rec, str, type Rec } from "../util.ts";
import { stopToFinish } from "./response.ts";

type StreamUsage = {
	input: number | null;
	output: number | null;
	cached: number | null;
	cacheCreation: number | null;
	reasoning: number | null;
};

function mergeStreamUsage(state: StreamUsage, u: unknown): void {
	const usage = rec(u);
	if (Object.keys(usage).length === 0) return;
	const details = rec(usage.output_tokens_details);
	state.input = num(usage.input_tokens) ?? state.input;
	state.output = num(usage.output_tokens) ?? state.output;
	state.cached = num(usage.cache_read_input_tokens) ?? state.cached;
	state.cacheCreation = num(usage.cache_creation_input_tokens) ?? state.cacheCreation;
	state.reasoning = num(details.thinking_tokens) ?? state.reasoning;
}

function streamUsageObject(state: StreamUsage): Rec | undefined {
	const out: Rec = {};
	const promptDetails: Rec = {};
	if (state.cached !== null) promptDetails.cached_tokens = state.cached;
	if (state.cacheCreation !== null) promptDetails.cache_creation_tokens = state.cacheCreation;
	if (Object.keys(promptDetails).length > 0) out.prompt_tokens_details = promptDetails;
	if (state.input !== null || state.cached !== null || state.cacheCreation !== null) {
		out.prompt_tokens = (state.input ?? 0) + (state.cached ?? 0);
	}
	if (state.output !== null) out.completion_tokens = state.output;
	if (out.prompt_tokens !== undefined || out.completion_tokens !== undefined) {
		out.total_tokens = (num(out.prompt_tokens) ?? 0) + (num(out.completion_tokens) ?? 0);
	}
	if (state.reasoning !== null) {
		out.completion_tokens_details = { reasoning_tokens: state.reasoning };
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

export function anthropicStreamToChat(): StreamTransform<SseEvent, ChatChunk> {
	let done = false;
	let finishSent = false;
	let messageId = "";
	let model = "";
	let toolSeq = 0;
	const blockToTool = new Map<number, number>();
	const usage: StreamUsage = {
		input: null,
		output: null,
		cached: null,
		cacheCreation: null,
		reasoning: null,
	};

	const chunk = (delta: Rec, finishReason: string | null, withUsage = false): ChatChunk => {
		const out: Rec = {
			id: `chatcmpl-${messageId || "msg"}`,
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model: model || "unknown",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		};
		if (withUsage) {
			const u = streamUsageObject(usage);
			if (u) out.usage = u;
		}
		return out as ChatChunk;
	};

	return {
		push(event: SseEvent): ChatChunk[] {
			if (done) return [];
			let data: Rec;
			try {
				data = rec(JSON.parse(event.data));
			} catch {
				return [];
			}
			switch (data.type) {
				case "message_start": {
					const message = rec(data.message);
					messageId = str(message.id);
					model = str(message.model);
					mergeStreamUsage(usage, message.usage);
					return [chunk({ role: "assistant" }, null)];
				}
				case "content_block_start": {
					const block = rec(data.content_block);
					const index = num(data.index) ?? 0;
					if (block.type === "tool_use") {
						const chatIndex = toolSeq++;
						blockToTool.set(index, chatIndex);
						return [
							chunk(
								{
									tool_calls: [
										{
											index: chatIndex,
											id: str(block.id),
											type: "function",
											function: { name: str(block.name), arguments: "" },
										},
									],
								},
								null,
							),
						];
					}
					if (block.type === "thinking") return [chunk({ reasoning_content: "" }, null)];
					return [];
				}
				case "content_block_delta": {
					const delta = rec(data.delta);
					const index = num(data.index) ?? 0;
					if (delta.type === "text_delta" && str(delta.text) !== "") {
						return [chunk({ content: delta.text }, null)];
					}
					if (delta.type === "thinking_delta" && str(delta.thinking) !== "") {
						return [chunk({ reasoning_content: delta.thinking }, null)];
					}
					if (delta.type === "signature_delta" && typeof delta.signature === "string") {
						return [chunk({ reasoning_signature: delta.signature }, null)];
					}
					if (delta.type === "input_json_delta") {
						const chatIndex = blockToTool.get(index);
						if (chatIndex === undefined) return [];
						return [
							chunk(
								{
									tool_calls: [
										{
											index: chatIndex,
											function: { arguments: str(delta.partial_json) },
										},
									],
								},
								null,
							),
						];
					}
					return [];
				}
				case "message_delta": {
					mergeStreamUsage(usage, data.usage);
					const stopReason = str(rec(data.delta).stop_reason);
					if (stopReason !== "") {
						finishSent = true;
						return [chunk({}, stopToFinish(stopReason), true)];
					}
					return [];
				}
				case "message_stop": {
					done = true;
					if (!finishSent) return [chunk({}, "stop", true)];
					return [];
				}
				case "error": {
					done = true;
					const error = rec(data.error);
					return [
						{
							error: {
								message: str(error.message) || "upstream error",
								type: str(error.type) || "api_error",
								code: str(error.type) || "UPSTREAM_ERROR",
							},
						} as ChatChunk,
					];
				}
				default:
					return [];
			}
		},
		end(): ChatChunk[] {
			return [];
		},
	};
}
