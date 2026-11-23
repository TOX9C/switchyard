import type { ChatChunk, StreamTransform, Usage } from "../index.ts";
import type { SseEvent } from "../sse.ts";
import { num, rec, str, type Rec } from "../util.ts";
import { chatUsageFromResponses, usageFromResponses } from "./response.ts";

export function responsesStreamToChat(): StreamTransform<SseEvent, ChatChunk> {
	let done = false;
	let started = false;
	let responseId = "";
	let model = "";
	let toolSeq = 0;
	let sawToolCall = false;
	const outputIndexToTool = new Map<number, number>();
	const usageState: Usage = {
		inputTokens: null,
		outputTokens: null,
		cachedInputTokens: null,
		reasoningTokens: null,
	};

	const chunk = (delta: Rec, finishReason: string | null, withUsage = false): ChatChunk => {
		const out: Rec = {
			id: `chatcmpl-${responseId || "resp"}`,
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model: model || "unknown",
			choices: [{ index: 0, delta, finish_reason: finishReason }],
		};
		if (withUsage) {
			const u = chatUsageFromResponses({ ...usageState });
			if (u) out.usage = u;
		}
		return out as ChatChunk;
	};

	const harvestUsage = (raw: unknown): void => {
		const u = usageFromResponses(raw);
		if (!u) return;
		usageState.inputTokens = u.inputTokens ?? usageState.inputTokens;
		usageState.outputTokens = u.outputTokens ?? usageState.outputTokens;
		usageState.cachedInputTokens = u.cachedInputTokens ?? usageState.cachedInputTokens;
		usageState.reasoningTokens = u.reasoningTokens ?? usageState.reasoningTokens;
	};

	const toolIndexFor = (outputIndex: number): number => {
		let idx = outputIndexToTool.get(outputIndex);
		if (idx === undefined) {
			idx = toolSeq++;
			outputIndexToTool.set(outputIndex, idx);
		}
		return idx;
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
			const type = str(data.type);
			if (type === "response.created" || type === "response.in_progress") {
				if (!started) {
					started = true;
					const response = rec(data.response);
					responseId = str(response.id);
					model = str(response.model);
				}
				return [chunk({ role: "assistant" }, null)];
			}
			switch (type) {
				case "response.output_item.added": {
					const item = rec(data.item);
					const itemType = str(item.type);
					const outputIndex = num(data.output_index) ?? 0;
					if (itemType === "function_call" || itemType === "custom_tool_call") {
						sawToolCall = true;
						const chatIndex = toolIndexFor(outputIndex);
						return [
							chunk(
								{
									tool_calls: [
										{
											index: chatIndex,
											id: str(item.call_id) || str(item.id),
											type: "function",
											function: { name: str(item.name), arguments: "" },
										},
									],
								},
								null,
							),
						];
					}
					return [];
				}
				case "response.output_text.delta":
					return str(data.delta) !== "" ? [chunk({ content: data.delta }, null)] : [];
				case "response.reasoning_summary_text.delta":
				case "response.reasoning_text.delta":
					return str(data.delta) !== "" ? [chunk({ reasoning_content: data.delta }, null)] : [];
				case "response.function_call_arguments.delta": {
					const outputIndex = num(data.output_index) ?? 0;
					return [
						chunk(
							{
								tool_calls: [
									{
										index: toolIndexFor(outputIndex),
										function: { arguments: str(data.delta) },
									},
								],
							},
							null,
						),
					];
				}
				case "response.completed":
				case "response.incomplete": {
					const response = rec(data.response);
					harvestUsage(response.usage);
					done = true;
					const finish =
						type === "response.incomplete" ? "length" : sawToolCall ? "tool_calls" : "stop";
					return [chunk({}, finish, true)];
				}
				case "response.failed": {
					const response = rec(data.response);
					harvestUsage(response.usage);
					done = true;
					const error = rec(response.error);
					return [
						{
							error: {
								message: str(error.message) || "upstream request failed",
								type: "server_error",
								code: str(error.code) || "UPSTREAM_ERROR",
							},
						} as ChatChunk,
					];
				}
				case "error": {
					done = true;
					const code = str(data.code);
					const message = str(data.message);
					return [
						{
							error: {
								message: message || "upstream error",
								type: "server_error",
								code: code || "UPSTREAM_ERROR",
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
