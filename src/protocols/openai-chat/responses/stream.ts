// Ported from cliproxy/internal/translator/codex/openai/chat-completions/codex_openai_response.go @ 47f18e4
// (ConvertCodexResponseToOpenAI; image generation and the apply_patch envelope dropped).
import { arr, eventType, num, rec, sseData, str, type Rec } from "../../openai-responses/util.ts";
import type { SseEvent } from "../../sse.ts";
import type { StreamEnd, StreamTranslator, TranslateContext } from "../../types.ts";
import {
	annotationsFromEvent,
	chatUsage,
	finishReasonOf,
	isToolCallType,
	messageText,
	rawUsage,
	serviceTierOf,
	toolCallArguments,
	urlCitations,
} from "./response.ts";
import { buildReverseNameMap } from "./tool-names.ts";

type ToolCallState = { index: number; argumentsEmitted: boolean; done: boolean };
type MessageState = { hasTextDelta: boolean; keys: string[] };

type ChatStreamState = {
	responseId: string;
	createdAt: number;
	model: string;
	serviceTier: string;
	toolCount: number;
	toolCalls: Map<string, ToolCallState>;
	currentToolCall: ToolCallState | null;
	citationKeys: Set<string>;
	emittedTextRunes: number;
	messages: Map<string, MessageState>;
	openMessages: Set<MessageState>;
	// A text delta that named no message item.
	orphanTextDelta: boolean;
	names: ReadonlyMap<string, string> | null;
	usage: unknown;
	terminated: boolean;
};

function messageKeys(event: Rec, item: Rec | null): string[] {
	const keys: string[] = [];
	const id = (item === null ? "" : str(item.id).trim()) || str(event.item_id).trim();
	if (id !== "") keys.push(`item:${id}`);
	if (typeof event.output_index === "number") keys.push(`out:${event.output_index}`);
	return keys;
}

function toolCallKeys(event: Rec, item: Rec | null): string[] {
	const keys: string[] = [];
	if (str(event.item_id) !== "") keys.push(`item:${str(event.item_id)}`);
	if (item !== null && str(item.id) !== "") keys.push(`item:${str(item.id)}`);
	if (event.output_index !== undefined) keys.push(`out:${JSON.stringify(event.output_index)}`);
	return keys;
}

function failedError(event: Rec): Rec {
	const response = rec(event.response);
	const node = response.error !== undefined && response.error !== null ? response.error : event.error;
	const errNode = rec(node);
	let message = (typeof node === "string" ? node : str(errNode.message)).trim();
	if (message === "") message = str(event.message).trim();
	if (message === "") message = "upstream response failed";
	const error: Rec = { message, type: str(errNode.type).trim() || "server_error" };
	const code = errNode.code ?? event.code;
	if (code !== undefined && code !== null && String(code).trim() !== "") error.code = String(code).trim();
	return { error };
}

class CodexChatStream implements StreamTranslator {
	private readonly ctx: TranslateContext;
	private readonly s: ChatStreamState;

	constructor(ctx: TranslateContext) {
		this.ctx = ctx;
		this.s = {
			responseId: "",
			createdAt: 0,
			model: ctx.model,
			serviceTier: "",
			toolCount: 0,
			toolCalls: new Map(),
			currentToolCall: null,
			citationKeys: new Set(),
			emittedTextRunes: 0,
			messages: new Map(),
			openMessages: new Set(),
			orphanTextDelta: false,
			names: null,
			usage: undefined,
			terminated: false,
		};
	}

	push(event: SseEvent): SseEvent[] {
		const data = sseData(event);
		if (data === null) return [];
		const chunk = this.translate(eventType(event, data), data);
		return chunk === null ? [] : [{ event: null, data: JSON.stringify(chunk) }];
	}

	get complete() { return this.s.terminated; }

	finish(): StreamEnd {
		const events: SseEvent[] = this.s.terminated ? [{ event: null, data: "[DONE]" }] : [];
		return { events, terminated: this.s.terminated, usage: rawUsage(this.s.usage) };
	}

	private restoreName(name: string): string {
		this.s.names ??= buildReverseNameMap(this.ctx.clientRequest);
		return this.s.names.get(name) ?? name;
	}

	private chunk(event: Rec, delta: Rec): Rec {
		const choice: Rec = { index: 0, delta, finish_reason: null, native_finish_reason: null };
		const out: Rec = {
			id: this.s.responseId,
			object: "chat.completion.chunk",
			created: this.s.createdAt,
			model: "model" in event ? str(event.model) : this.s.model || this.ctx.model,
			choices: [choice],
		};
		if (this.s.serviceTier !== "") out.service_tier = this.s.serviceTier;
		const usage = chatUsage(rec(event.response).usage);
		if (usage !== undefined) out.usage = usage;
		return out;
	}

	private translate(type: string, event: Rec): Rec | null {
		const tier = serviceTierOf(rec(event.response)) || serviceTierOf(event);
		if (tier !== "") this.s.serviceTier = tier;
		switch (type) {
			case "response.created": {
				const response = rec(event.response);
				this.s.responseId = str(response.id);
				this.s.createdAt = Math.trunc(num(response.created_at) ?? 0);
				this.s.model = str(response.model);
				this.resetMessages();
				return null;
			}
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta":
				return "delta" in event ? this.chunk(event, { role: "assistant", reasoning_content: str(event.delta) }) : null;
			case "response.reasoning_summary_text.done":
			case "response.reasoning_text.done":
				return this.chunk(event, { role: "assistant", reasoning_content: "\n\n" });
			case "response.output_text.delta":
			case "response.refusal.delta":
				return this.textDelta(event);
			case "response.output_text.annotation.added":
			case "response.output_text.done":
			case "response.content_part.done":
				return this.citations(event);
			case "response.completed":
			case "response.incomplete":
				return this.terminal(type, event);
			case "response.failed":
			case "error":
				// Terminal, as in the Responses passthrough: the client already has
				// the upstream error, so the pipeline must not add a truncation one.
				this.s.terminated = true;
				return failedError(event);
			case "response.output_item.added":
				return this.itemAdded(event);
			case "response.function_call_arguments.delta":
			case "response.custom_tool_call_input.delta":
				return this.argumentsDelta(event);
			case "response.function_call_arguments.done":
			case "response.custom_tool_call_input.done":
				return this.argumentsDone(type, event);
			case "response.output_item.done":
				return this.itemDone(event);
			default:
				return null;
		}
	}

	private textDelta(event: Rec): Rec | null {
		if (!("delta" in event)) return null;
		const delta = str(event.delta);
		this.s.emittedTextRunes += [...delta].length;
		if (delta !== "") this.markTextDelta(event);
		return this.chunk(event, { role: "assistant", content: delta });
	}

	private citations(event: Rec): Rec | null {
		const citations = urlCitations(annotationsFromEvent(event), this.s.emittedTextRunes, this.s.citationKeys);
		return citations.length === 0 ? null : this.chunk(event, { role: "assistant", annotations: citations });
	}

	private terminal(type: string, event: Rec): Rec {
		this.s.terminated = true;
		const response = rec(event.response);
		if (response.usage !== undefined) this.s.usage = response.usage;
		const reason = finishReasonOf(
			type === "response.completed" ? "completed" : "incomplete",
			str(rec(response.incomplete_details).reason),
			this.s.toolCount > 0,
		);
		const out = this.chunk(event, {});
		const choice = rec(arr(out.choices)[0]);
		choice.finish_reason = reason.finish;
		choice.native_finish_reason = reason.native;
		return out;
	}

	private itemAdded(event: Rec): Rec | null {
		const item = rec(event.item);
		if (item.type === "message") {
			this.startMessage(event, item);
			return null;
		}
		if (!isToolCallType(item.type)) return null;
		const state = this.registerToolCall(event, item, false);
		return this.chunk(event, {
			role: "assistant",
			tool_calls: [
				{
					index: state.index,
					id: str(item.call_id),
					type: "function",
					function: { name: this.restoreName(str(item.name)), arguments: "" },
				},
			],
		});
	}

	private argumentsChunk(event: Rec, state: ToolCallState, args: string): Rec {
		return this.chunk(event, { tool_calls: [{ index: state.index, function: { arguments: args } }] });
	}

	private argumentsDelta(event: Rec): Rec | null {
		const state = this.findToolCall(event, null);
		const delta = str(event.delta);
		if (state === null || state.done || delta === "") return null;
		state.argumentsEmitted = true;
		return this.argumentsChunk(event, state, delta);
	}

	// Fallback when no delta arrived: the full arguments in one chunk.
	private argumentsDone(type: string, event: Rec): Rec | null {
		const state = this.findToolCall(event, null);
		if (state === null || state.done || state.argumentsEmitted) return null;
		state.argumentsEmitted = true;
		const args = str(type === "response.custom_tool_call_input.done" ? event.input : event.arguments);
		return args === "" ? null : this.argumentsChunk(event, state, args);
	}

	private itemDone(event: Rec): Rec | null {
		if (!("item" in event)) return null;
		const item = rec(event.item);
		if (item.type === "message") return this.messageDone(event, item);
		if (!isToolCallType(item.type)) return null;
		const existing = this.findToolCall(event, item);
		if (existing !== null) {
			if (existing.done) return null;
			existing.done = true;
			if (existing.argumentsEmitted) return null;
			existing.argumentsEmitted = true;
			const args = toolCallArguments(item);
			return args === "" ? null : this.argumentsChunk(event, existing, args);
		}
		// output_item.added was skipped: emit the whole call now.
		const state = this.registerToolCall(event, item, true);
		return this.chunk(event, {
			role: "assistant",
			tool_calls: [
				{
					index: state.index,
					id: str(item.call_id),
					type: "function",
					function: { name: this.restoreName(str(item.name)), arguments: toolCallArguments(item) },
				},
			],
		});
	}

	private messageDone(event: Rec, item: Rec): Rec | null {
		const fallback = this.consumeTextDelta(event, item) ? "" : messageText(item);
		const citations = urlCitations(annotationsFromEvent(event), this.s.emittedTextRunes, this.s.citationKeys);
		if (fallback === "" && citations.length === 0) return null;
		const delta: Rec = { role: "assistant" };
		if (fallback !== "") {
			delta.content = fallback;
			this.s.emittedTextRunes += [...fallback].length;
		}
		if (citations.length > 0) delta.annotations = citations;
		return this.chunk(event, delta);
	}

	private registerToolCall(event: Rec, item: Rec, done: boolean): ToolCallState {
		const state: ToolCallState = { index: this.s.toolCount, argumentsEmitted: done, done };
		this.s.toolCount++;
		for (const key of toolCallKeys(event, item)) this.s.toolCalls.set(key, state);
		this.s.currentToolCall = state;
		return state;
	}

	private findToolCall(event: Rec, item: Rec | null): ToolCallState | null {
		for (const key of toolCallKeys(event, item)) {
			const state = this.s.toolCalls.get(key);
			if (state !== undefined) return state;
		}
		return this.s.currentToolCall;
	}

	private resetMessages(): void {
		this.s.messages.clear();
		this.s.openMessages.clear();
		this.s.orphanTextDelta = false;
	}

	private findMessage(keys: string[]): MessageState | null {
		for (const key of keys) {
			const state = this.s.messages.get(key);
			if (state !== undefined) return state;
		}
		return null;
	}

	private registerMessage(state: MessageState): void {
		for (const key of state.keys) this.s.messages.set(key, state);
		this.s.openMessages.add(state);
	}

	private unlinkMessage(state: MessageState): void {
		for (const key of state.keys) if (this.s.messages.get(key) === state) this.s.messages.delete(key);
		this.s.openMessages.delete(state);
	}

	private onlyOpenMessage(): MessageState | null {
		return this.s.openMessages.size === 1 ? [...this.s.openMessages][0]! : null;
	}

	private startMessage(event: Rec, item: Rec): void {
		const keys = messageKeys(event, item);
		if (keys.length === 0) {
			this.s.orphanTextDelta = false;
			return;
		}
		const existing = this.findMessage(keys);
		if (existing !== null) this.unlinkMessage(existing);
		this.registerMessage({ hasTextDelta: false, keys });
	}

	private markTextDelta(event: Rec): void {
		const keys = messageKeys(event, null);
		if (keys.length === 0) {
			const only = this.onlyOpenMessage();
			if (only !== null) only.hasTextDelta = true;
			else this.s.orphanTextDelta = true;
			return;
		}
		const state = this.findMessage(keys) ?? { hasTextDelta: false, keys };
		state.keys = [...new Set([...state.keys, ...keys])];
		state.hasTextDelta = true;
		this.registerMessage(state);
	}

	private consumeOrphan(): boolean {
		const had = this.s.orphanTextDelta;
		this.s.orphanTextDelta = false;
		return had;
	}

	// Whether the message item already streamed its text as deltas.
	private consumeTextDelta(event: Rec, item: Rec): boolean {
		const keys = messageKeys(event, item);
		const state = keys.length === 0 ? this.onlyOpenMessage() : this.findMessage(keys);
		if (state === null) return this.consumeOrphan();
		this.unlinkMessage(state);
		return state.hasTextDelta || this.consumeOrphan();
	}
}

export function codexChatStream(ctx: TranslateContext): StreamTranslator {
	return new CodexChatStream(ctx);
}
