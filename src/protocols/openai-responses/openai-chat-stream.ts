// Ported from CLIProxyAPI internal/translator/openai/openai/responses @ 47f18e4
import type { SseEvent } from "../sse.ts";
import type { RawUsage, StreamEnd, StreamTranslator, TranslateContext } from "../types.ts";
import { arr, makeSse, num, parseJson, rec, requestEcho, stashedRequest, str, type Rec } from "./util.ts";
import { chatUsageToResponses } from "./openai-chat-response.ts";

type Item = {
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

const newItem = (kind: Item["kind"], outputIndex: number, itemId: string, started: boolean): Item => ({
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

export function chatStreamToResponses(ctx: TranslateContext): StreamTranslator {
	let seq = 0;
	let started = false;
	let terminated = false;
	let completed = false;
	let sawFinish = false;
	let finishReason = "";
	let usage: unknown;
	const createdAt = Math.floor(Date.now() / 1000);
	const responseId = `resp_${createdAt.toString(36)}_${Math.floor(Math.random() * 1e6).toString(36)}`;
	let model = ctx.model;
	const echo = requestEcho(stashedRequest(ctx));
	const items = new Map<string, Item>();
	let outputSeq = 0;
	let itemSeq = 0;

	const ev = (type: string, fields: Rec): SseEvent => makeSse(type, fields, seq++);
	const responseObject = (status: string): Rec => {
		const response: Rec = {
			id: responseId,
			object: "response",
			created_at: createdAt,
			status,
			model,
			output: [...items.values()]
				.sort((a, b) => a.outputIndex - b.outputIndex)
				.map((item) => {
					if (item.kind === "reasoning") {
						return { id: item.itemId, type: "reasoning", summary: [{ type: "summary_text", text: item.text }] };
					}
					if (item.kind === "function_call") {
						return { id: item.itemId, type: "function_call", call_id: item.callId, name: item.name, arguments: item.args };
					}
					return {
						id: item.itemId,
						type: "message",
						status: "completed",
						role: "assistant",
						content: [{ type: "output_text", text: item.text, annotations: [] }],
					};
				}),
		};
		for (const [key, value] of Object.entries(echo)) {
			if (!(key in response)) response[key] = value;
		}
		if (chatUsageToResponses(usage)) response.usage = chatUsageToResponses(usage);
		return response;
	};

	const ensureStarted = (chunk: Rec): SseEvent[] => {
		if (started) return [];
		started = true;
		model = str(chunk.model) || model;
		const response = responseObject("in_progress");
		delete response.output;
		delete response.usage;
		return [
			...emit("response.created", { response: { ...response, output: [] } }),
			...emit("response.in_progress", { response: { ...response, output: [] } }),
		];
	};

	const emit = (type: string, fields: Rec): SseEvent[] => [ev(type, fields)];

	const ensureMessage = (): Item => {
		let item = items.get("msg");
		if (!item) {
			item = newItem("message", outputSeq++, `msg_${++itemSeq}`, true);
			items.set("msg", item);
			return item;
		}
		return item;
	};

	const ensureReasoning = (): Item => {
		let item = items.get("rs");
		if (!item) {
			item = newItem("reasoning", outputSeq++, `rs_${++itemSeq}`, true);
			items.set("rs", item);
		}
		return item;
	};

	const messageAdded = (item: Item): SseEvent[] => [
		ev("response.output_item.added", {
			output_index: item.outputIndex,
			item: { id: item.itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
		}),
		ev("response.content_part.added", {
			item_id: item.itemId,
			output_index: item.outputIndex,
			content_index: 0,
			part: { type: "output_text", text: "", annotations: [] },
		}),
	];
	const reasoningAdded = (item: Item): SseEvent[] => [
		ev("response.output_item.added", {
			output_index: item.outputIndex,
			item: { id: item.itemId, type: "reasoning", summary: [] },
		}),
		ev("response.reasoning_summary_part.added", {
			item_id: item.itemId,
			output_index: item.outputIndex,
			summary_index: 0,
			part: { type: "summary_text", text: "" },
		}),
	];
	const toolAdded = (item: Item): SseEvent[] => [
		ev("response.output_item.added", {
			output_index: item.outputIndex,
			item: {
				id: item.itemId,
				type: "function_call",
				status: "in_progress",
				call_id: item.callId,
				name: item.name,
				arguments: "",
			},
		}),
	];

	const flushToolArgs = (item: Item): SseEvent[] => {
		if (!item.started || item.pendingArgs === "") return [];
		const delta = item.pendingArgs;
		item.pendingArgs = "";
		item.args += delta;
		return emit("response.function_call_arguments.delta", {
			item_id: item.itemId,
			output_index: item.outputIndex,
			delta,
		});
	};

	const ensureTool = (index: number, callIdValue: string, name: string): { item: Item; events: SseEvent[] } => {
		const key = `tool:${index}`;
		let item = items.get(key);
		let events: SseEvent[] = [];
		if (!item) {
			item = newItem("function_call", outputSeq++, `fc_${++itemSeq}`, false);
			item.callId = callIdValue;
			item.name = name;
			items.set(key, item);
		}
		if (!item.started && (item.callId === "" || item.name === "")) {
			if (callIdValue !== "") item.callId = callIdValue;
			if (name !== "") item.name = name;
		}
		if (!item.started && item.callId !== "" && item.name !== "") {
			item.started = true;
			events = toolAdded(item);
			events.push(...flushToolArgs(item));
		}
		return { item, events };
	};

	const closeItems = (): SseEvent[] => {
		const out: SseEvent[] = [];
		for (const item of items.values()) {
			if (item.done) continue;
			item.done = true;
			if (item.kind === "reasoning") {
				out.push(
					ev("response.reasoning_summary_text.done", {
						item_id: item.itemId,
						output_index: item.outputIndex,
						summary_index: 0,
						text: item.text,
					}),
					ev("response.reasoning_summary_part.done", {
						item_id: item.itemId,
						output_index: item.outputIndex,
						summary_index: 0,
						part: { type: "summary_text", text: item.text },
					}),
					ev("response.output_item.done", {
						output_index: item.outputIndex,
						item: { id: item.itemId, type: "reasoning", summary: [{ type: "summary_text", text: item.text }] },
					}),
				);
			} else if (item.kind === "function_call") {
				if (!item.started) continue;
				out.push(
					ev("response.function_call_arguments.done", {
						item_id: item.itemId,
						output_index: item.outputIndex,
						arguments: item.args || "{}",
					}),
					ev("response.output_item.done", {
						output_index: item.outputIndex,
						item: {
							id: item.itemId,
							type: "function_call",
							status: "completed",
							call_id: item.callId,
							name: item.name,
							arguments: item.args || "{}",
						},
					}),
				);
			} else {
				out.push(
					ev("response.output_text.done", {
						item_id: item.itemId,
						output_index: item.outputIndex,
						content_index: 0,
						text: item.text,
					}),
					ev("response.content_part.done", {
						item_id: item.itemId,
						output_index: item.outputIndex,
						content_index: 0,
						part: { type: "output_text", text: item.text, annotations: [] },
					}),
					ev("response.output_item.done", {
						output_index: item.outputIndex,
						item: {
							id: item.itemId,
							type: "message",
							status: "completed",
							role: "assistant",
							content: [{ type: "output_text", text: item.text, annotations: [] }],
						},
					}),
				);
			}
		}
		return out;
	};

	const terminalEvents = (): SseEvent[] => {
		if (completed) return [];
		completed = true;
		const out: SseEvent[] = [];
		for (const item of items.values()) out.push(...flushToolArgs(item));
		out.push(...closeItems());
		const incomplete = finishReason === "length" || finishReason === "max_tokens" || finishReason === "content_filter";
		const status = incomplete ? "incomplete" : "completed";
		const response = responseObject(status);
		if (incomplete) {
			response.incomplete_details = {
				reason: finishReason === "content_filter" ? "content_filter" : "max_output_tokens",
			};
		}
		out.push(ev(incomplete ? "response.incomplete" : "response.completed", { response }));
		return out;
	};

	return {
		push(event: SseEvent): SseEvent[] {
			if (completed) return [];
			if (event.data.trim() === "[DONE]") {
				terminated = true;
				return terminalEvents();
			}
			const chunk = parseJson(event.data);
			if (!chunk) return [];
			if (chunk.usage !== undefined) usage = chunk.usage;
			const out: SseEvent[] = ensureStarted(chunk);
			const choice = rec(arr(chunk.choices)[0]);
			const delta = rec(choice.delta);
			const reasoning = delta.reasoning_content ?? delta.reasoning;
			if (typeof reasoning === "string" && reasoning !== "") {
				const item = ensureReasoning();
				if (!item.started) {
					item.started = true;
					out.push(...reasoningAdded(item));
				}
				item.text += reasoning;
				out.push(...emit("response.reasoning_summary_text.delta", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					summary_index: 0,
					delta: reasoning,
				}));
			}
			const content = delta.content;
			if (typeof content === "string" && content !== "") {
				const item = ensureMessage();
				if (!item.started) {
					item.started = true;
					out.push(...messageAdded(item));
				}
				item.text += content;
				out.push(...emit("response.output_text.delta", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					content_index: 0,
					delta: content,
				}));
			}
			for (const callRaw of arr(delta.tool_calls)) {
				const call = rec(callRaw);
				const fn = rec(call.function);
				const index = num(call.index) ?? 0;
				const ensured = ensureTool(index, str(call.id), str(fn.name));
				out.push(...ensured.events);
				const args = str(fn.arguments);
				if (args !== "") {
					ensured.item.pendingArgs += args;
					out.push(...flushToolArgs(ensured.item));
				}
			}
			const finish = choice.finish_reason;
			if (typeof finish === "string" && finish !== "") {
				sawFinish = true;
				finishReason = finish;
			}
			return out;
		},
		finish(): StreamEnd {
			if (completed) {
				return { events: [], terminated, usage: usage === undefined ? null : { protocol: "openai-chat", usage } };
			}
			if (!started || !sawFinish) {
				return { events: [], terminated: false, usage: usage === undefined ? null : { protocol: "openai-chat", usage } };
			}
			terminated = true;
			const events = terminalEvents();
			return {
				events,
				terminated,
				usage: usage === undefined ? null : { protocol: "openai-chat" as const, usage },
			};
		},
	};
}
