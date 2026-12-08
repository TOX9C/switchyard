// Ported from CLIProxyAPI internal/translator/gemini/openai/responses @ 47f18e4
import type { SseEvent } from "../sse.ts";
import type { RawUsage, StreamEnd, StreamTranslator, TranslateContext } from "../types.ts";
import { arr, makeSse, parseJson, rec, requestEcho, responseBase, str, type Rec } from "./util.ts";
import { buildGeminiFunctionDeclarations, unmapGeminiToolName } from "./gemini-tools.ts";
import { geminiUsageToResponses } from "./gemini-response.ts";

type Item = {
	kind: "message" | "reasoning" | "function_call";
	outputIndex: number;
	itemId: string;
	text: string;
	callId: string;
	name: string;
	namespace: string;
	custom: boolean;
	args: string;
	started: boolean;
	done: boolean;
};

export function geminiStreamToResponses(ctx: TranslateContext): StreamTranslator {
	let seq = 0;
	let started = false;
	let terminated = false;
	let completed = false;
	let sawFinish = false;
	let finishReason = "";
	let usage: Rec = {};
	let responseId = "";
	let createdAt = Math.floor(Date.now() / 1000);
	let model = ctx.model;
	const clientRequest = rec(ctx.clientRequest);
	const { maps } = buildGeminiFunctionDeclarations(clientRequest);
	const echo = requestEcho(clientRequest);
	const items = new Map<string, Item>();
	let outputSeq = 0;
	let itemSeq = 0;

	const ev = (type: string, fields: Rec): SseEvent => makeSse(type, fields, seq++);
	const emit = (type: string, fields: Rec): SseEvent[] => [ev(type, fields)];
	const responseObject = (status: string): Rec => {
		const response = responseBase(ctx, status, responseId);
		response.created_at = createdAt;
		response.model = model;
		response.output = [...items.values()]
			.sort((a, b) => a.outputIndex - b.outputIndex)
			.map((item) => {
				if (item.kind === "reasoning") {
					return { id: item.itemId, type: "reasoning", summary: [{ type: "summary_text", text: item.text }] };
				}
				if (item.kind === "function_call") {
					const out: Rec = {
						id: item.itemId,
						type: item.custom ? "custom_tool_call" : "function_call",
						status: "completed",
						call_id: item.callId,
						name: item.name,
					};
					if (item.namespace !== "") out.namespace = item.namespace;
					const customInput = (() => {
						try {
							return str(rec(JSON.parse(item.args || "{}")).input);
						} catch {
							return "";
						}
					})();
					if (item.custom) {
						out.input = customInput;
					} else {
						out.arguments = item.args || "{}";
					}
					return out;
				}
				return {
					id: item.itemId,
					type: "message",
					status: "completed",
					role: "assistant",
					content: [{ type: "output_text", text: item.text, annotations: [] }],
				};
			});
		if (Object.keys(usage).length > 0) response.usage = geminiUsageToResponses(usage);
		for (const [key, value] of Object.entries(echo)) {
			if (!(key in response)) response[key] = value;
		}
		return response;
	};

	const ensureStarted = (chunk: Rec): SseEvent[] => {
		if (started) return [];
		started = true;
		responseId = str(chunk.responseId) || `resp_${createdAt.toString(36)}`;
		model = str(chunk.modelVersion) || model;
		const response = responseObject("in_progress");
		response.output = [];
		delete response.usage;
		return [
			...emit("response.created", { response: { ...response, output: [] } }),
			...emit("response.in_progress", { response: { ...response, output: [] } }),
		];
	};

	const newItem = (kind: Item["kind"], key: string): Item => ({
		kind,
		outputIndex: outputSeq++,
		itemId: `${kind === "message" ? "msg" : kind === "reasoning" ? "rs" : "fc"}_${++itemSeq}`,
		text: "",
		callId: "",
		name: "",
		namespace: "",
		custom: false,
		args: "",
		started: false,
		done: false,
	});

	const ensureText = (): Item => {
		let item = items.get("text");
		if (!item) {
			item = newItem("message", "text");
			items.set("text", item);
		}
		return item;
	};
	const ensureThought = (): Item => {
		let item = items.get("thought");
		if (!item) {
			item = newItem("reasoning", "thought");
			items.set("thought", item);
		}
		return item;
	};

	const startEvents = (item: Item): SseEvent[] => {
		if (item.started) return [];
		item.started = true;
		if (item.kind === "message") {
			return [
				...emit("response.output_item.added", {
					output_index: item.outputIndex,
					item: { id: item.itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
				}),
				...emit("response.content_part.added", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					content_index: 0,
					part: { type: "output_text", text: "", annotations: [] },
				}),
			];
		}
		if (item.kind === "reasoning") {
			return [
				...emit("response.output_item.added", {
					output_index: item.outputIndex,
					item: { id: item.itemId, type: "reasoning", summary: [] },
				}),
				...emit("response.reasoning_summary_part.added", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					summary_index: 0,
					part: { type: "summary_text", text: "" },
				}),
			];
		}
		return [
			...emit("response.output_item.added", {
				output_index: item.outputIndex,
				item: {
					id: item.itemId,
					type: item.custom ? "custom_tool_call" : "function_call",
					status: "in_progress",
					call_id: item.callId,
					name: item.name,
					...(item.custom ? {} : { arguments: "" }),
				},
			}),
		];
	};

	const stopEvents = (item: Item): SseEvent[] => {
		if (item.done || !item.started) return [];
		item.done = true;
		if (item.kind === "message") {
			return [
				...emit("response.output_text.done", { item_id: item.itemId, output_index: item.outputIndex, content_index: 0, text: item.text }),
				...emit("response.content_part.done", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					content_index: 0,
					part: { type: "output_text", text: item.text, annotations: [] },
				}),
				...emit("response.output_item.done", {
					output_index: item.outputIndex,
					item: {
						id: item.itemId,
						type: "message",
						status: "completed",
						role: "assistant",
						content: [{ type: "output_text", text: item.text, annotations: [] }],
					},
				}),
			];
		}
		if (item.kind === "reasoning") {
			return [
				...emit("response.reasoning_summary_text.done", { item_id: item.itemId, output_index: item.outputIndex, summary_index: 0, text: item.text }),
				...emit("response.reasoning_summary_part.done", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					summary_index: 0,
					part: { type: "summary_text", text: item.text },
				}),
				...emit("response.output_item.done", {
					output_index: item.outputIndex,
					item: { id: item.itemId, type: "reasoning", summary: [{ type: "summary_text", text: item.text }] },
				}),
			];
		}
		const doneItem: Rec = {
			id: item.itemId,
			type: item.custom ? "custom_tool_call" : "function_call",
			status: "completed",
			call_id: item.callId,
			name: item.name,
		};
		if (item.namespace !== "") doneItem.namespace = item.namespace;
		if (item.custom) {
			try {
				doneItem.input = str(rec(JSON.parse(item.args || "{}")).input);
			} catch {
				doneItem.input = "";
			}
		} else {
			doneItem.arguments = item.args || "{}";
		}
		if (!item.custom) {
			return [
				...emit("response.function_call_arguments.done", { item_id: item.itemId, output_index: item.outputIndex, arguments: item.args || "{}" }),
				...emit("response.output_item.done", { output_index: item.outputIndex, item: doneItem }),
			];
		}
		return emit("response.output_item.done", { output_index: item.outputIndex, item: doneItem });
	};

	const terminalEvents = (): SseEvent[] => {
		if (completed) return [];
		completed = true;
		const out: SseEvent[] = [];
		for (const item of items.values()) out.push(...stopEvents(item));
		const upper = finishReason.toUpperCase();
		const incomplete = upper === "MAX_TOKENS" || ["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "MALFORMED_RESPONSE", "MALFORMED_FUNCTION_CALL"].includes(upper);
		const response = responseObject(incomplete ? "incomplete" : "completed");
		if (incomplete) {
			response.incomplete_details = { reason: upper === "MAX_TOKENS" ? "max_output_tokens" : "content_filter" };
		}
		out.push(ev(incomplete ? "response.incomplete" : "response.completed", { response }));
		return out;
	};

	return {
		push(event: SseEvent): SseEvent[] {
			if (completed) return [];
			const chunk = parseJson(event.data);
			if (!chunk) return [];
			const usageMeta = rec(chunk.usageMetadata ?? chunk.cpaUsageMetadata);
			if (Object.keys(usageMeta).length > 0) usage = { ...usage, ...usageMeta };
			const candidate = rec(arr(chunk.candidates)[0]);
			const content = rec(candidate.content);
			const out: SseEvent[] = ensureStarted(chunk);
			for (const partRaw of arr(content.parts)) {
				const part = rec(partRaw);
				const call = rec(part.functionCall);
				if (Object.keys(call).length > 0) {
					const geminiName = str(call.name);
					const mapped = unmapGeminiToolName(maps, geminiName);
					const key = `fc:${geminiName}:${str(call.id)}`;
					let item = items.get(key);
					if (!item) {
						item = newItem("function_call", key);
						item.callId = str(call.id) || `call_${itemSeq}`;
						item.name = mapped.name;
						item.namespace = mapped.namespace;
						item.custom = mapped.custom;
						items.set(key, item);
					}
					out.push(...startEvents(item));
					const args = call.args;
					const argsText = typeof args === "string" ? args : JSON.stringify(args ?? {});
					if (argsText !== "" && argsText !== item.args) {
						const delta = argsText.startsWith(item.args) ? argsText.slice(item.args.length) : argsText;
						item.args = argsText;
						if (!item.custom && delta !== "") {
							out.push(...emit("response.function_call_arguments.delta", { item_id: item.itemId, output_index: item.outputIndex, delta }));
						}
					}
					continue;
				}
				const text = str(part.text);
				if (text === "") continue;
				if (part.thought === true) {
					const item = ensureThought();
					out.push(...startEvents(item));
					item.text += text;
					out.push(...emit("response.reasoning_summary_text.delta", { item_id: item.itemId, output_index: item.outputIndex, summary_index: 0, delta: text }));
				} else {
					const item = ensureText();
					out.push(...startEvents(item));
					item.text += text;
					out.push(...emit("response.output_text.delta", { item_id: item.itemId, output_index: item.outputIndex, content_index: 0, delta: text }));
				}
			}
			const finish = str(candidate.finishReason);
			if (finish !== "") {
				sawFinish = true;
				finishReason = finish;
				terminated = true;
				out.push(...terminalEvents());
			}
			return out;
		},
		finish(): StreamEnd {
			const raw: RawUsage | null = Object.keys(usage).length === 0 ? null : { protocol: "gemini", usage };
			return { events: [], terminated: sawFinish || terminated, usage: raw };
		},
	};
}
