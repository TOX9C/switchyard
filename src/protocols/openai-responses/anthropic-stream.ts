// Ported from CLIProxyAPI internal/translator/claude/openai/responses @ 47f18e4
import type { SseEvent } from "../sse.ts";
import type { RawUsage, StreamEnd, StreamTranslator, TranslateContext } from "../types.ts";
import { arr, makeSse, parseJson, rec, requestEcho, responseBase, stashedRequest, str, type Rec } from "./util.ts";
import { claudeUsageToResponses } from "./anthropic-response.ts";

type Block = {
	kind: "message" | "reasoning" | "function_call";
	index: number;
	outputIndex: number;
	itemId: string;
	text: string;
	callId: string;
	name: string;
	args: string;
	started: boolean;
	done: boolean;
};

export function claudeStreamToResponses(ctx: TranslateContext): StreamTranslator {
	let seq = 0;
	let started = false;
	let terminated = false;
	let completed = false;
	let sawMessageStop = false;
	let stopReason = "";
	let usage: Rec = {};
	let responseId = "";
	let createdAt = Math.floor(Date.now() / 1000);
	let model = ctx.model;
	const blocks = new Map<number, Block>();
	let outputSeq = 0;
	let itemSeq = 0;
	const echo = requestEcho(stashedRequest(ctx));

	const ev = (type: string, fields: Rec): SseEvent => makeSse(type, fields, seq++);
	const responseObject = (status: string): Rec => {
		const response = responseBase(ctx, status, responseId);
		response.created_at = createdAt;
		response.model = model;
		response.output = [...blocks.values()]
			.sort((a, b) => a.outputIndex - b.outputIndex)
			.map((block) => {
				if (block.kind === "reasoning") {
					return { id: block.itemId, type: "reasoning", summary: [{ type: "summary_text", text: block.text }] };
				}
				if (block.kind === "function_call") {
					return {
						id: block.itemId,
						type: "function_call",
						status: "completed",
						call_id: block.callId,
						name: block.name,
						arguments: block.args || "{}",
					};
				}
				return {
					id: block.itemId,
					type: "message",
					status: "completed",
					role: "assistant",
					content: [{ type: "output_text", text: block.text, annotations: [] }],
				};
			});
		if (Object.keys(usage).length > 0) response.usage = claudeUsageToResponses(usage);
		for (const [key, value] of Object.entries(echo)) {
			if (!(key in response)) response[key] = value;
		}
		return response;
	};
	const ensureStarted = (message: Rec): SseEvent[] => {
		if (started) return [];
		started = true;
		const msg = rec(message);
		responseId = str(msg.id) || `msg_${createdAt.toString(36)}`;
		model = str(msg.model) || model;
		createdAt = numSeconds(msg.created_at) ?? createdAt;
		const initialUsage = rec(msg.usage);
		if (Object.keys(initialUsage).length > 0) usage = { ...usage, ...initialUsage };
		const response = responseObject("in_progress");
		response.output = [];
		delete response.usage;
		return [
			...emit("response.created", { response: { ...response, output: [] } }),
			...emit("response.in_progress", { response: { ...response, output: [] } }),
		];
	};
	function numSeconds(value: unknown): number | null {
		return typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : null;
	}
	const emit = (type: string, fields: Rec): SseEvent[] => [ev(type, fields)];

	const newBlock = (kind: Block["kind"], index: number): Block => ({
		kind,
		index,
		outputIndex: outputSeq++,
		itemId: `${kind === "message" ? "msg" : kind === "reasoning" ? "rs" : "fc"}_${++itemSeq}`,
		text: "",
		callId: "",
		name: "",
		args: "",
		started: false,
		done: false,
	});

	const startEvents = (block: Block): SseEvent[] => {
		block.started = true;
		if (block.kind === "message") {
			return [
				...emit("response.output_item.added", {
					output_index: block.outputIndex,
					item: { id: block.itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
				}),
				...emit("response.content_part.added", {
					item_id: block.itemId,
					output_index: block.outputIndex,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				}),
			];
		}
		if (block.kind === "reasoning") {
			return [
				...emit("response.output_item.added", {
					output_index: block.outputIndex,
					item: { id: block.itemId, type: "reasoning", summary: [] },
				}),
				...emit("response.reasoning_summary_part.added", {
					item_id: block.itemId,
					output_index: block.outputIndex,
					summary_index: 0,
					part: { type: "summary_text", text: "" },
				}),
			];
		}
		return [
			...emit("response.output_item.added", {
				output_index: block.outputIndex,
				item: {
					id: block.itemId,
					type: "function_call",
					status: "in_progress",
					call_id: block.callId,
					name: block.name,
					arguments: "",
				},
			}),
		];
	};

	const stopEvents = (block: Block): SseEvent[] => {
		if (block.done || !block.started) return [];
		block.done = true;
		if (block.kind === "message") {
			return [
				...emit("response.output_text.done", {
					item_id: block.itemId,
					output_index: block.outputIndex,
					content_index: 0,
					text: block.text,
				}),
				...emit("response.content_part.done", {
					item_id: block.itemId,
					output_index: block.outputIndex,
					content_index: 0,
					part: { type: "output_text", text: block.text, annotations: [] },
				}),
				...emit("response.output_item.done", {
					output_index: block.outputIndex,
					item: {
						id: block.itemId,
						type: "message",
						status: "completed",
						role: "assistant",
						content: [{ type: "output_text", text: block.text, annotations: [] }],
					},
				}),
			];
		}
		if (block.kind === "reasoning") {
			return [
				...emit("response.reasoning_summary_text.done", {
					item_id: block.itemId,
					output_index: block.outputIndex,
					summary_index: 0,
					text: block.text,
				}),
				...emit("response.reasoning_summary_part.done", {
					item_id: block.itemId,
					output_index: block.outputIndex,
					summary_index: 0,
					part: { type: "summary_text", text: block.text },
				}),
				...emit("response.output_item.done", {
					output_index: block.outputIndex,
					item: { id: block.itemId, type: "reasoning", summary: [{ type: "summary_text", text: block.text }] },
				}),
			];
		}
		return [
			...emit("response.function_call_arguments.done", {
				item_id: block.itemId,
				output_index: block.outputIndex,
				arguments: block.args || "{}",
			}),
			...emit("response.output_item.done", {
				output_index: block.outputIndex,
				item: {
					id: block.itemId,
					type: "function_call",
					status: "completed",
					call_id: block.callId,
					name: block.name,
					arguments: block.args || "{}",
				},
			}),
		];
	};

	const terminalEvents = (type: "response.completed" | "response.incomplete" | "response.failed"): SseEvent[] => {
		if (completed) return [];
		completed = true;
		const out: SseEvent[] = [];
		for (const block of blocks.values()) out.push(...stopEvents(block));
		out.push(ev(type, { response: responseObject(type === "response.completed" ? "completed" : type === "response.incomplete" ? "incomplete" : "failed") }));
		return out;
	};

	return {
		push(event: SseEvent): SseEvent[] {
			if (completed) return [];
			const data = parseJson(event.data);
			if (!data) return [];
			const type = str(event.event) || str(data.type);
			const out: SseEvent[] = [];
			if (type === "message_start") {
				out.push(...ensureStarted(rec(data.message)));
				return out;
			}
			if (type === "content_block_start") {
				const index = typeof data.index === "number" ? data.index : 0;
				const content = rec(data.content_block);
				const kind = str(content.type) === "tool_use" ? "function_call" : str(content.type) === "thinking" || str(content.type) === "redacted_thinking" ? "reasoning" : "message";
				const block = newBlock(kind, index);
				block.callId = str(content.id);
				block.name = str(content.name);
				blocks.set(index, block);
				out.push(...startEvents(block));
				return out;
			}
			if (type === "content_block_delta") {
				const index = typeof data.index === "number" ? data.index : 0;
				const block = blocks.get(index);
				if (!block) return [];
				const delta = rec(data.delta);
				const deltaType = str(delta.type);
				if (deltaType === "text_delta" && block.kind === "message") {
					const text = str(delta.text);
					block.text += text;
					out.push(...emit("response.output_text.delta", { item_id: block.itemId, output_index: block.outputIndex, content_index: 0, delta: text }));
				} else if (deltaType === "thinking_delta" && block.kind === "reasoning") {
					const text = str(delta.thinking);
					block.text += text;
					out.push(...emit("response.reasoning_summary_text.delta", { item_id: block.itemId, output_index: block.outputIndex, summary_index: 0, delta: text }));
				} else if (deltaType === "input_json_delta" && block.kind === "function_call") {
					const text = str(delta.partial_json);
					block.args += text;
					out.push(...emit("response.function_call_arguments.delta", { item_id: block.itemId, output_index: block.outputIndex, delta: text }));
				}
				return out;
			}
			if (type === "content_block_stop") {
				const index = typeof data.index === "number" ? data.index : 0;
				const block = blocks.get(index);
				if (block) out.push(...stopEvents(block));
				return out;
			}
			if (type === "message_delta") {
				const deltaUsage = rec(data.usage);
				if (Object.keys(deltaUsage).length > 0) usage = { ...usage, ...deltaUsage };
				stopReason = str(rec(data.delta).stop_reason) || stopReason;
				return [];
			}
			if (type === "message_stop") {
				sawMessageStop = true;
				terminated = true;
				const status = stopReason === "max_tokens" ? "response.incomplete" : "response.completed";
				if (stopReason === "refusal" || stopReason === "content_filter") {
					return terminalEvents("response.incomplete");
				}
				return terminalEvents(status as "response.completed" | "response.incomplete");
			}
			if (type === "error") {
				terminated = true;
				return terminalEvents("response.failed");
			}
			return [];
		},
		finish(): StreamEnd {
			const raw: RawUsage | null = Object.keys(usage).length === 0 ? null : { protocol: "anthropic", usage };
			return { events: [], terminated: sawMessageStop || terminated, usage: raw };
		},
	};
}
