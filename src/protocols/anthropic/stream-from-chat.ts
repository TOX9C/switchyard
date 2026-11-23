import type { ChatChunk, StreamTransform } from "../index.ts";
import type { SseEvent } from "../sse.ts";
import { arr, num, rec, str, type Rec } from "../util.ts";
import { finishToStop } from "./response.ts";

type ToolState = {
	block: number;
	id: string;
	name: string;
	pendingArgs: string;
	started: boolean;
	closed: boolean;
};

export function chatStreamToAnthropic(model: string): StreamTransform<ChatChunk, SseEvent> {
	let started = false;
	let finished = false;
	let messageId = "";
	let modelName = model;
	let nextIndex = 0;
	let openBlock: { kind: "text" | "thinking"; index: number } | null = null;
	const tools = new Map<number, ToolState>();
	const usage = {
		inputTokens: null as number | null,
		outputTokens: null as number | null,
		cached: null as number | null,
		cacheCreation: null as number | null,
		reasoning: null as number | null,
	};
	let sawUsage = false;

	const ev = (type: string, fields: Rec): SseEvent => ({
		event: type,
		data: JSON.stringify({ type, ...fields }),
	});

	const harvestUsage = (raw: unknown): void => {
		const u = rec(raw);
		if (Object.keys(u).length === 0) return;
		sawUsage = true;
		const promptDetails = rec(u.prompt_tokens_details);
		const inputDetails = rec(u.input_tokens_details);
		const completionDetails = rec(u.completion_tokens_details);
		const outputDetails = rec(u.output_tokens_details);
		const promptTokens = num(u.prompt_tokens) ?? num(u.input_tokens);
		const cached = num(promptDetails.cached_tokens) ?? num(inputDetails.cached_tokens);
		const cacheCreation =
			num(promptDetails.cache_creation_tokens) ?? num(inputDetails.cache_creation_tokens);
		usage.inputTokens =
			promptTokens !== null
				? Math.max(0, promptTokens - (cached ?? 0) - (cacheCreation ?? 0))
				: null;
		usage.outputTokens = num(u.completion_tokens) ?? num(u.output_tokens);
		usage.cached = cached;
		usage.cacheCreation = cacheCreation;
		usage.reasoning =
			num(completionDetails.reasoning_tokens) ??
			num(outputDetails.reasoning_tokens) ??
			num(u.reasoning_tokens);
	};

	const anthropicUsage = (): Rec | undefined => {
		if (!sawUsage) return undefined;
		const out: Rec = {};
		if (usage.inputTokens !== null) out.input_tokens = usage.inputTokens;
		if (usage.outputTokens !== null) out.output_tokens = usage.outputTokens;
		if (usage.cached !== null) out.cache_read_input_tokens = usage.cached;
		if (usage.cacheCreation !== null) out.cache_creation_input_tokens = usage.cacheCreation;
		return Object.keys(out).length > 0 ? out : undefined;
	};

	const closeOpen = (): SseEvent[] => {
		if (!openBlock) return [];
		const event = ev("content_block_stop", { index: openBlock.index });
		openBlock = null;
		return [event];
	};

	const startBlock = (kind: "text" | "thinking", block: Rec): SseEvent[] => {
		const events = closeOpen();
		const index = nextIndex++;
		openBlock = { kind, index };
		events.push(ev("content_block_start", { index, content_block: block }));
		return events;
	};

	const closeAll = (): SseEvent[] => {
		const events = closeOpen();
		const pending = [...tools.values()]
			.filter((t) => t.started && !t.closed)
			.sort((a, b) => a.block - b.block);
		for (const t of pending) {
			t.closed = true;
			events.push(ev("content_block_stop", { index: t.block }));
		}
		return events;
	};

	const emitToolDelta = (toolIndex: number, partialJson: string): SseEvent[] => {
		const t = tools.get(toolIndex);
		if (!t || !t.started || t.closed) return [];
		return [
			ev("content_block_delta", {
				index: t.block,
				delta: { type: "input_json_delta", partial_json: partialJson },
			}),
		];
	};

	const startTool = (t: ToolState, out: SseEvent[]): void => {
		out.push(...closeOpen());
		t.block = nextIndex++;
		t.started = true;
		out.push(
			ev("content_block_start", {
				index: t.block,
				content_block: { type: "tool_use", id: t.id, name: t.name, input: {} },
			}),
		);
		if (t.pendingArgs) {
			out.push(
				ev("content_block_delta", {
					index: t.block,
					delta: { type: "input_json_delta", partial_json: t.pendingArgs },
				}),
			);
			t.pendingArgs = "";
		}
	};

	return {
		push(chunk: ChatChunk): SseEvent[] {
			if (finished) return [];
			const c = rec(chunk);
			if (c.error !== undefined) {
				finished = true;
				const error = rec(c.error);
				return [
					ev("error", {
						error: {
							type: "api_error",
							message: str(error.message) || "upstream error",
						},
					}),
				];
			}
			harvestUsage(c.usage);
			const out: SseEvent[] = [];
			if (!started) {
				started = true;
				messageId = str(c.id).replace(/^chatcmpl-/, "") || `msg_${Date.now()}`;
				modelName = str(c.model) || model;
				out.push(
					ev("message_start", {
						message: {
							id: messageId,
							type: "message",
							role: "assistant",
							model: modelName,
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 0, output_tokens: 0 },
						},
					}),
				);
			}
			const choice = rec(arr(c.choices)[0]);
			const delta = rec(choice.delta);

			const reasoning = delta.reasoning_content;
			if (typeof reasoning === "string" && reasoning !== "") {
				if (openBlock?.kind !== "thinking") {
					out.push(...startBlock("thinking", { type: "thinking", thinking: "" }));
				}
				out.push(
					ev("content_block_delta", {
						index: openBlock?.index ?? -1,
						delta: { type: "thinking_delta", thinking: reasoning },
					}),
				);
				if (
					typeof delta.reasoning_signature === "string" &&
					delta.reasoning_signature !== ""
				) {
					out.push(
						ev("content_block_delta", {
							index: openBlock?.index ?? -1,
							delta: { type: "signature_delta", signature: delta.reasoning_signature },
						}),
					);
				}
			}

			const content = delta.content;
			if (typeof content === "string" && content !== "") {
				if (openBlock?.kind !== "text") {
					out.push(...startBlock("text", { type: "text", text: "" }));
				}
				out.push(
					ev("content_block_delta", {
						index: openBlock?.index ?? -1,
						delta: { type: "text_delta", text: content },
					}),
				);
			}

			for (const tcRaw of arr(delta.tool_calls)) {
				const tc = rec(tcRaw);
				const toolIndex = num(tc.index) ?? 0;
				const fn = rec(tc.function);
				let tool = tools.get(toolIndex);
				if (!tool) {
					tool = { block: -1, id: "", name: "", pendingArgs: "", started: false, closed: false };
					tools.set(toolIndex, tool);
				}
				if (!tool.started) {
					if (typeof tc.id === "string" && tc.id !== "") tool.id = tc.id;
					if (typeof fn.name === "string" && fn.name !== "") tool.name = fn.name;
				}
				const args = fn.arguments;
				const argText = typeof args === "string" ? args : "";
				if (!tool.started) {
					tool.pendingArgs += argText;
					if (tool.id !== "" && tool.name !== "") startTool(tool, out);
				} else {
					out.push(...emitToolDelta(toolIndex, argText));
				}
			}

			const finishReason = choice.finish_reason;
			if (typeof finishReason === "string" && finishReason !== "") {
				for (const [toolIndex, tool] of tools) {
					if (!tool.started) {
						if (tool.id === "") tool.id = `toolu_${toolIndex}`;
						startTool(tool, out);
					}
				}
				out.push(...closeAll());
				const fields: Rec = {
					delta: { stop_reason: finishToStop(finishReason), stop_sequence: null },
				};
				const u = anthropicUsage();
				if (u) fields.usage = u;
				out.push(ev("message_delta", fields));
				out.push(ev("message_stop", {}));
				finished = true;
			}
			return out;
		},
		end(): SseEvent[] {
			if (!started || finished) return [];
			finished = true;
			return [
				...closeAll(),
				ev("error", {
					error: {
						type: "api_error",
						message: "Upstream stream ended without a terminal marker",
					},
				}),
			];
		},
	};
}
