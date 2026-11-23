import type { ChatChunk, StreamTransform, Usage } from "../index.ts";
import type { SseEvent } from "../sse.ts";
import { arr, num, rec, str, type Rec } from "../util.ts";
import { usageFromResponses } from "./response.ts";

type ItemState = {
	kind: "message" | "reasoning" | "function_call";
	outputIndex: number;
	itemId: string;
	text: string;
	callId: string;
	name: string;
	args: string;
	pendingArgs: string;
	started: boolean;
	done: boolean;
};

const newItem = (
	kind: ItemState["kind"],
	outputIndex: number,
	itemId: string,
	started: boolean,
): ItemState => ({
	kind,
	outputIndex,
	itemId,
	text: "",
	callId: "",
	name: "",
	args: "",
	pendingArgs: "",
	started,
	done: false,
});

export function chatStreamToResponses(model: string): StreamTransform<ChatChunk, SseEvent> {
	let seq = 0;
	let started = false;
	let completed = false;
	let sawFinish = false;
	const createdAt = Math.floor(Date.now() / 1000);
	const responseId = `resp_${createdAt.toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
	let modelName = model;
	const pending: SseEvent[] = [];
	const usageState: Usage = {
		inputTokens: null,
		outputTokens: null,
		cachedInputTokens: null,
		reasoningTokens: null,
	};
	const items = new Map<string, ItemState>();
	let outputSeq = 0;
	let itemSeq = 0;

	const ev = (type: string, fields: Rec): SseEvent => ({
		event: type,
		data: JSON.stringify({ type, sequence_number: seq++, ...fields }),
	});
	const emit = (type: string, fields: Rec): void => {
		pending.push(ev(type, fields));
	};

	const ensureStarted = (chunk: Rec): void => {
		if (started) return;
		started = true;
		modelName = str(chunk.model) || model;
		const response = {
			id: responseId,
			object: "response",
			created_at: createdAt,
			status: "in_progress",
			model: modelName,
			output: [],
		};
		emit("response.created", { response });
		emit("response.in_progress", { response });
	};

	const ensureMessage = (): ItemState => {
		let item = items.get("msg");
		if (!item) {
			item = newItem("message", outputSeq++, `msg_${++itemSeq}`, true);
			items.set("msg", item);
			emit("response.output_item.added", {
				output_index: item.outputIndex,
				item: {
					id: item.itemId,
					type: "message",
					status: "in_progress",
					role: "assistant",
					content: [],
				},
			});
			emit("response.content_part.added", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				content_index: 0,
				part: { type: "output_text", text: "", annotations: [] },
			});
		}
		return item;
	};

	const ensureReasoning = (): ItemState => {
		let item = items.get("rs");
		if (!item) {
			item = newItem("reasoning", outputSeq++, `rs_${++itemSeq}`, true);
			items.set("rs", item);
			emit("response.output_item.added", {
				output_index: item.outputIndex,
				item: { id: item.itemId, type: "reasoning", summary: [] },
			});
			emit("response.reasoning_summary_part.added", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				summary_index: 0,
				part: { type: "summary_text", text: "" },
			});
		}
		return item;
	};

	const flushToolArgs = (item: ItemState): void => {
		if (!item.started || item.pendingArgs === "") return;
		const delta = item.pendingArgs;
		item.pendingArgs = "";
		item.args += delta;
		emit("response.function_call_arguments.delta", {
			item_id: item.itemId,
			output_index: item.outputIndex,
			delta,
		});
	};

	const ensureTool = (toolIndex: number, callId: string, name: string): ItemState => {
		const key = `tool:${toolIndex}`;
		let item = items.get(key);
		if (!item) {
			item = newItem("function_call", outputSeq++, `fc_${++itemSeq}`, false);
			item.callId = callId;
			item.name = name;
			items.set(key, item);
		}
		if (!item.started && (item.callId === "" || item.name === "")) {
			if (callId) item.callId = callId;
			if (name) item.name = name;
		}
		if (!item.started && item.callId !== "" && item.name !== "") {
			item.started = true;
			emit("response.output_item.added", {
				output_index: item.outputIndex,
				item: {
					id: item.itemId,
					type: "function_call",
					status: "in_progress",
					call_id: item.callId,
					name: item.name,
					arguments: "",
				},
			});
			flushToolArgs(item);
		}
		return item;
	};

	const closeItems = (): void => {
		for (const item of items.values()) {
			if (item.done) continue;
			item.done = true;
			if (item.kind === "reasoning") {
				emit("response.reasoning_summary_text.done", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					summary_index: 0,
					text: item.text,
				});
				emit("response.reasoning_summary_part.done", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					summary_index: 0,
					part: { type: "summary_text", text: item.text },
				});
				emit("response.output_item.done", {
					output_index: item.outputIndex,
					item: {
						id: item.itemId,
						type: "reasoning",
						summary: [{ type: "summary_text", text: item.text }],
					},
				});
			} else if (item.kind === "function_call") {
				if (!item.started) continue;
				emit("response.function_call_arguments.done", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					arguments: item.args,
				});
				emit("response.output_item.done", {
					output_index: item.outputIndex,
					item: {
						id: item.itemId,
						type: "function_call",
						status: "completed",
						call_id: item.callId,
						name: item.name,
						arguments: item.args,
					},
				});
			} else {
				emit("response.output_text.done", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					content_index: 0,
					text: item.text,
				});
				emit("response.content_part.done", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					content_index: 0,
					part: { type: "output_text", text: item.text, annotations: [] },
				});
				emit("response.output_item.done", {
					output_index: item.outputIndex,
					item: {
						id: item.itemId,
						type: "message",
						status: "completed",
						role: "assistant",
						content: [{ type: "output_text", text: item.text, annotations: [] }],
					},
				});
			}
		}
	};

	const responsesUsageDirect = (): Rec | undefined => {
		const out: Rec = {};
		if (usageState.inputTokens !== null) out.input_tokens = usageState.inputTokens;
		else if (usageState.cachedInputTokens !== null) {
			out.input_tokens = usageState.cachedInputTokens;
		}
		if (usageState.outputTokens !== null) out.output_tokens = usageState.outputTokens;
		if (out.input_tokens !== undefined || out.output_tokens !== undefined) {
			out.total_tokens = (num(out.input_tokens) ?? 0) + (num(out.output_tokens) ?? 0);
		}
		const inDetails: Rec = {};
		if (usageState.cachedInputTokens !== null) {
			inDetails.cached_tokens = usageState.cachedInputTokens;
		}
		if (Object.keys(inDetails).length > 0) out.input_tokens_details = inDetails;
		if (usageState.reasoningTokens !== null) {
			out.output_tokens_details = { reasoning_tokens: usageState.reasoningTokens };
		}
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const responseObject = (statusValue: string): Rec => ({
		id: responseId,
		object: "response",
		created_at: createdAt,
		status: statusValue,
		model: modelName,
		output: [...items.values()]
			.sort((a, b) => a.outputIndex - b.outputIndex)
			.map((item) => {
				if (item.kind === "reasoning") {
					return {
						id: item.itemId,
						type: "reasoning",
						summary: [{ type: "summary_text", text: item.text }],
					};
				}
				if (item.kind === "function_call") {
					return {
						id: item.itemId,
						type: "function_call",
						call_id: item.callId,
						name: item.name,
						arguments: item.args,
					};
				}
				return {
					id: item.itemId,
					type: "message",
					status: "completed",
					role: "assistant",
					content: [{ type: "output_text", text: item.text, annotations: [] }],
				};
			}),
		usage: responsesUsageDirect(),
	});

	const finish = (statusValue: string): void => {
		if (completed) return;
		completed = true;
		for (const item of items.values()) flushToolArgs(item);
		closeItems();
		emit(statusValue === "completed" ? "response.completed" : "response.incomplete", {
			response: responseObject(statusValue),
		});
	};

	const harvestChatUsage = (raw: unknown): void => {
		const u = rec(raw);
		if (Object.keys(u).length === 0) return;
		const u2 = usageFromResponses({
			input_tokens: num(u.input_tokens) ?? num(u.prompt_tokens),
			output_tokens: num(u.output_tokens) ?? num(u.completion_tokens),
			input_tokens_details: u.input_tokens_details ?? u.prompt_tokens_details,
			output_tokens_details: u.output_tokens_details ?? u.completion_tokens_details,
		});
		if (!u2) return;
		usageState.inputTokens = u2.inputTokens ?? usageState.inputTokens;
		usageState.outputTokens = u2.outputTokens ?? usageState.outputTokens;
		usageState.cachedInputTokens = u2.cachedInputTokens ?? usageState.cachedInputTokens;
		usageState.reasoningTokens = u2.reasoningTokens ?? usageState.reasoningTokens;
	};

	return {
		push(chunk: ChatChunk): SseEvent[] {
			pending.length = 0;
			if (completed) return [];
			const c = rec(chunk);
			if (c.error !== undefined) {
				completed = true;
				const error = rec(c.error);
				emit("response.failed", {
					response: {
						...responseObject("failed"),
						error: {
							code: str(error.code) || "server_error",
							message: str(error.message) || "upstream error",
						},
					},
				});
				return pending;
			}
			harvestChatUsage(c.usage);
			ensureStarted(c);
			const choice = rec(arr(c.choices)[0]);
			const delta = rec(choice.delta);

			const reasoning = delta.reasoning_content;
			if (typeof reasoning === "string" && reasoning !== "") {
				const item = ensureReasoning();
				item.text += reasoning;
				emit("response.reasoning_summary_text.delta", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					summary_index: 0,
					delta: reasoning,
				});
			}

			const content = delta.content;
			if (typeof content === "string" && content !== "") {
				const item = ensureMessage();
				item.text += content;
				emit("response.output_text.delta", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					content_index: 0,
					delta: content,
				});
			}

			for (const tcRaw of arr(delta.tool_calls)) {
				const tc = rec(tcRaw);
				const fn = rec(tc.function);
				const toolIndex = num(tc.index) ?? 0;
				const callId = str(tc.id);
				const name = str(fn.name);
				const args = str(fn.arguments);
				const item = ensureTool(toolIndex, callId, name);
				if (args !== "") {
					item.pendingArgs += args;
					flushToolArgs(item);
				}
			}

			const finishReason = choice.finish_reason;
			if (typeof finishReason === "string" && finishReason !== "") {
				sawFinish = true;
				finish(finishReason === "length" ? "incomplete" : "completed");
			}
			return pending;
		},
		end(): SseEvent[] {
			pending.length = 0;
			if (!started || completed) return [];
			finish(sawFinish ? "completed" : "incomplete");
			return pending;
		},
	};
}
