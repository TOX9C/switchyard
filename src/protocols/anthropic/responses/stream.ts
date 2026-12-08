// Ported from cliproxy/internal/translator/codex/claude/codex_claude_response.go @ 47f18e4
// (ConvertCodexResponseToClaude; web_search blocks and visible commentary
// mirroring dropped).
import type { SseEvent } from "../../sse.ts";
import type { StreamEnd, StreamTranslator, TranslateContext } from "../../types.ts";
import { isRecord } from "../shared/json.ts";
import { CODEX_COMMENTARY_SIGNATURE_MARKER } from "../signature/compat.ts";
import { sse } from "../openai/common.ts";
import {
	claudeStopReason,
	claudeToolUseId,
	claudeUsage,
	messageText,
	rawUsage,
	reasoningItemText,
	stopSequenceOf,
} from "./response.ts";
import { buildReverseNameMap } from "./tools.ts";

type Rec = Record<string, unknown>;

const asStr = (v: unknown): string => (typeof v === "string" ? v : "");

// One Codex reasoning item spans several summary parts but one thinking block.
const SUMMARY_PART_SEPARATOR = "\n\n";

type CallStream = {
	callId: string;
	name: string;
	blockIndex: number;
	args: string;
	emittedLength: number;
	hasArgsDelta: boolean;
	emitInitialEmptyDelta: boolean;
	started: boolean;
	done: boolean;
	closed: boolean;
};

type ClaudeStreamState = {
	blockIndex: number;
	open: "none" | "text" | "thinking";
	hasTextDelta: boolean;
	// The current message item is a commentary-phase preamble, relayed as thinking.
	commentary: boolean;
	thinkingSignature: string;
	thinkingSummarySeen: boolean;
	hasEmittedToolUse: boolean;
	calls: Map<string, CallStream>;
	queue: CallStream[];
	active: CallStream | null;
	last: CallStream | null;
	// Events held while a tool_use block streams, so blocks never interleave.
	deferred: Rec[];
	names: ReadonlyMap<string, string> | null;
	terminated: boolean;
	usage: unknown;
};

function callKeys(event: Rec, item: Rec): string[] {
	const keys: string[] = [];
	const add = (key: string): void => {
		if (!keys.includes(key)) keys.push(key);
	};
	if (event.output_index !== undefined) add(`output:${JSON.stringify(event.output_index)}`);
	if (asStr(item.call_id) !== "") add(`call:${asStr(item.call_id)}`);
	if (asStr(event.call_id) !== "") add(`call:${asStr(event.call_id)}`);
	if (asStr(item.id) !== "") add(`item:${asStr(item.id)}`);
	if (asStr(event.item_id) !== "") add(`item:${asStr(event.item_id)}`);
	return keys;
}

function shouldDefer(type: string, event: Rec): boolean {
	switch (type) {
		case "error":
		case "response.completed":
		case "response.incomplete":
		case "response.function_call_arguments.delta":
		case "response.function_call_arguments.done":
			return false;
		case "response.output_item.added":
		case "response.output_item.done":
			return !isRecord(event.item) || event.item.type !== "function_call";
		default:
			return true;
	}
}

const POLICY_MESSAGES: Record<string, string> = {
	bio_policy: "This content was flagged for possible biological risk.",
	cyber_policy: "This request has been flagged for possible cybersecurity risk.",
	cyber_policy_violation: "This request has been flagged for possible cybersecurity risk.",
	misalignment_policy_violation: "This request was blocked due to a misalignment policy violation.",
	invalid_prompt: "Invalid request.",
};
const INVALID_REQUEST_CODES = new Set([
	"cyber_policy",
	"cyber_policy_violation",
	"bio_policy",
	"misalignment_policy_violation",
	"invalid_prompt",
	"content_policy_violation",
	"image_content_policy_violation",
]);

function claudeError(event: Rec): SseEvent {
	const error = isRecord(event.error) ? event.error : {};
	let type = asStr(error.type).trim() || asStr(event.error_type).trim() || "api_error";
	const code = asStr(error.code).trim().toLowerCase();
	let message = asStr(error.message).trim() || asStr(event.message).trim();
	if (message === "") message = POLICY_MESSAGES[code] ?? asStr(error.code).trim();
	if (message === "") message = type;
	if (INVALID_REQUEST_CODES.has(code) || type === "invalid_request") type = "invalid_request_error";
	return sse("error", { type: "error", error: { type, message } });
}

class CodexClaudeStream implements StreamTranslator {
	private readonly ctx: TranslateContext;
	private readonly s: ClaudeStreamState = {
		blockIndex: 0,
		open: "none",
		hasTextDelta: false,
		commentary: false,
		thinkingSignature: "",
		thinkingSummarySeen: false,
		hasEmittedToolUse: false,
		calls: new Map(),
		queue: [],
		active: null,
		last: null,
		deferred: [],
		names: null,
		terminated: false,
		usage: undefined,
	};

	constructor(ctx: TranslateContext) {
		this.ctx = ctx;
	}

	push(event: SseEvent): SseEvent[] {
		let data: unknown;
		try {
			data = JSON.parse(event.data);
		} catch {
			return [];
		}
		if (!isRecord(data)) return [];
		const out: SseEvent[] = [];
		this.handle(data, out);
		return out;
	}

	finish(): StreamEnd {
		return { events: [], terminated: this.s.terminated, usage: rawUsage(this.s.usage) };
	}

	private handle(event: Rec, out: SseEvent[]): void {
		const type = asStr(event.type);
		if (this.s.active !== null && shouldDefer(type, event)) {
			this.s.deferred.push(event);
			return;
		}
		this.dispatch(type, event, out);
		if (this.s.queue.length === 0) this.drainDeferred(out);
	}

	private drainDeferred(out: SseEvent[]): void {
		const deferred = this.s.deferred;
		this.s.deferred = [];
		for (const event of deferred) this.handle(event, out);
	}

	private dispatch(type: string, event: Rec, out: SseEvent[]): void {
		const item = isRecord(event.item) ? event.item : {};
		switch (type) {
			case "error":
				out.push(claudeError(event));
				return;
			case "response.created":
				out.push(this.messageStart(event));
				return;
			case "response.reasoning_summary_part.added":
				this.stopText(out);
				this.endCommentary(out);
				if (this.s.open === "thinking") this.thinkingDelta(out, SUMMARY_PART_SEPARATOR);
				else this.startThinking(out);
				this.s.thinkingSummarySeen = true;
				return;
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta":
				this.stopText(out);
				this.endCommentary(out);
				this.startThinking(out);
				this.thinkingDelta(out, asStr(event.delta));
				this.s.thinkingSummarySeen = true;
				return;
			case "response.content_part.added":
				this.contentPartAdded(event, out);
				return;
			case "response.output_text.delta":
			case "response.refusal.delta":
				this.textDelta(asStr(event.delta), out);
				return;
			case "response.content_part.done":
				if (isTextPart(event)) {
					if (this.s.commentary) this.finalizeCommentary(out);
					else this.stopText(out);
				}
				return;
			case "response.completed":
			case "response.incomplete":
				this.terminal(event, out);
				return;
			case "response.output_item.added":
				this.itemAdded(event, item, out);
				return;
			case "response.output_item.done":
				this.itemDone(event, item, out);
				return;
			case "response.function_call_arguments.delta":
				this.argumentsUpdate(event, asStr(event.delta), true, out);
				return;
			case "response.function_call_arguments.done":
				this.argumentsUpdate(event, asStr(event.arguments), false, out);
				return;
		}
	}

	private messageStart(event: Rec): SseEvent {
		const response = isRecord(event.response) ? event.response : {};
		return sse("message_start", {
			type: "message_start",
			message: {
				id: asStr(response.id),
				type: "message",
				role: "assistant",
				model: asStr(response.model),
				stop_sequence: null,
				usage: { input_tokens: 0, output_tokens: 0 },
				content: [],
				stop_reason: null,
			},
		});
	}

	private contentPartAdded(event: Rec, out: SseEvent[]): void {
		if (!isTextPart(event)) {
			this.finalizeThinking(out);
			return;
		}
		if (this.s.commentary) {
			this.startThinking(out);
			return;
		}
		this.finalizeThinking(out);
		this.startText(out);
	}

	private textDelta(text: string, out: SseEvent[]): void {
		if (text !== "") this.s.hasTextDelta = true;
		if (this.s.commentary) {
			this.startThinking(out);
			this.thinkingDelta(out, text);
			return;
		}
		this.finalizeThinking(out);
		this.startText(out);
		out.push(this.delta({ type: "text_delta", text }));
	}

	private terminal(event: Rec, out: SseEvent[]): void {
		const response = isRecord(event.response) ? event.response : {};
		this.finalizeThinking(out);
		this.stopText(out);
		this.callsFromTerminal(response, out);
		this.drainDeferred(out);
		this.finalizeThinking(out);
		this.stopText(out);
		out.push(
			sse("message_delta", {
				type: "message_delta",
				delta: { stop_reason: claudeStopReason(response, this.s.hasEmittedToolUse), stop_sequence: stopSequenceOf(response) },
				usage: claudeUsage(response.usage),
			}),
		);
		out.push(sse("message_stop", { type: "message_stop" }));
		this.s.terminated = true;
		if (response.usage !== undefined) this.s.usage = response.usage;
	}

	private itemAdded(event: Rec, item: Rec, out: SseEvent[]): void {
		switch (item.type) {
			case "message":
				// Each message item streams its own text; reset the done fallback.
				this.finalizeThinking(out);
				this.stopText(out);
				this.s.hasTextDelta = false;
				this.s.commentary = item.phase === "commentary";
				return;
			case "function_call": {
				this.finalizeThinking(out);
				this.stopText(out);
				this.s.commentary = false;
				const call = this.recordCall(event, item);
				this.updateIdentity(call, event, item);
				if (call.name !== "") call.emitInitialEmptyDelta = true;
				this.pumpQueue(out);
				return;
			}
			case "reasoning":
				this.stopText(out);
				this.finalizeThinking(out);
				this.s.commentary = false;
				this.s.thinkingSummarySeen = false;
				// Fallback only: output_item.done carries the final encrypted_content.
				this.s.thinkingSignature = asStr(item.encrypted_content);
				return;
		}
	}

	private itemDone(event: Rec, item: Rec, out: SseEvent[]): void {
		switch (item.type) {
			case "message":
				this.messageDone(item, out);
				this.s.commentary = false;
				this.s.hasTextDelta = false;
				return;
			case "function_call": {
				this.finalizeThinking(out);
				this.stopText(out);
				const call = this.callFor(event, item) ?? this.recordCall(event, item);
				this.updateIdentity(call, event, item);
				updateArguments(call, asStr(item.arguments), false);
				call.done = true;
				this.pumpQueue(out);
				return;
			}
			case "reasoning":
				this.reasoningDone(item, out);
				return;
		}
	}

	private messageDone(item: Rec, out: SseEvent[]): void {
		const commentary = this.s.commentary || item.phase === "commentary";
		if (this.s.hasTextDelta) {
			if (commentary) this.finalizeCommentary(out);
			return;
		}
		const text = messageText(item);
		if (text === "") return;
		this.finalizeThinking(out);
		if (commentary) {
			// Whole on done, nothing streamed: relay it as thinking.
			this.stopText(out);
			this.s.commentary = true;
			this.startThinking(out);
			this.thinkingDelta(out, text);
			this.finalizeCommentary(out);
			return;
		}
		this.startText(out);
		out.push(this.delta({ type: "text_delta", text }));
		this.stopText(out);
	}

	private reasoningDone(item: Rec, out: SseEvent[]): void {
		this.stopText(out);
		this.endCommentary(out);
		const signature = asStr(item.encrypted_content);
		if (signature !== "") this.s.thinkingSignature = signature;
		if (!this.s.thinkingSummarySeen) {
			const text = reasoningItemText(item);
			if (text !== "") {
				this.startThinking(out);
				this.thinkingDelta(out, text);
				this.s.thinkingSummarySeen = true;
			}
		}
		if (this.s.thinkingSummarySeen) this.finalizeThinking(out);
		else if (this.s.thinkingSignature !== "") {
			this.startThinking(out);
			this.finalizeThinking(out);
		}
		this.s.thinkingSignature = "";
		this.s.thinkingSummarySeen = false;
	}

	private argumentsUpdate(event: Rec, args: string, isDelta: boolean, out: SseEvent[]): void {
		const call = this.callFor(event, {}) ?? this.recordCall(event, {});
		updateArguments(call, args, isDelta);
		this.emitBufferedArguments(call, out);
	}

	// ---------- blocks ----------

	private delta(delta: Rec): SseEvent {
		return sse("content_block_delta", { type: "content_block_delta", index: this.s.blockIndex, delta });
	}

	private stopBlock(out: SseEvent[]): void {
		out.push(sse("content_block_stop", { type: "content_block_stop", index: this.s.blockIndex }));
		this.s.blockIndex++;
		this.s.open = "none";
	}

	private startText(out: SseEvent[]): void {
		if (this.s.open === "text") return;
		out.push(
			sse("content_block_start", {
				type: "content_block_start",
				index: this.s.blockIndex,
				content_block: { type: "text", text: "" },
			}),
		);
		this.s.open = "text";
	}

	private stopText(out: SseEvent[]): void {
		if (this.s.open === "text") this.stopBlock(out);
	}

	private startThinking(out: SseEvent[]): void {
		if (this.s.open === "thinking") return;
		out.push(
			sse("content_block_start", {
				type: "content_block_start",
				index: this.s.blockIndex,
				content_block: { type: "thinking", thinking: "" },
			}),
		);
		this.s.open = "thinking";
	}

	private thinkingDelta(out: SseEvent[], text: string): void {
		if (text !== "") out.push(this.delta({ type: "thinking_delta", thinking: text }));
	}

	// A commentary block's signature is the commentary marker, never the
	// pending reasoning signature.
	private finalizeThinking(out: SseEvent[]): void {
		if (this.s.open !== "thinking") return;
		let signature = "";
		if (this.s.commentary) signature = CODEX_COMMENTARY_SIGNATURE_MARKER;
		else if (this.s.thinkingSignature !== "") {
			signature = this.s.thinkingSignature;
			this.s.thinkingSignature = "";
		}
		if (signature !== "") out.push(this.delta({ type: "signature_delta", signature }));
		this.stopBlock(out);
	}

	private finalizeCommentary(out: SseEvent[]): void {
		if (this.s.commentary) this.finalizeThinking(out);
	}

	private endCommentary(out: SseEvent[]): void {
		this.finalizeCommentary(out);
		this.s.commentary = false;
	}

	// ---------- tool calls ----------

	private restoreName(name: string): string {
		this.s.names ??= buildReverseNameMap(this.ctx.clientRequest);
		return this.s.names.get(name) ?? name;
	}

	private callForKeys(keys: string[]): CallStream | null {
		for (const key of keys) {
			const call = this.s.calls.get(key);
			if (call !== undefined) return call;
		}
		return null;
	}

	private callFor(event: Rec, item: Rec): CallStream | null {
		const keys = callKeys(event, item);
		return keys.length > 0 ? this.callForKeys(keys) : this.s.last;
	}

	private recordCall(event: Rec, item: Rec): CallStream {
		const keys = callKeys(event, item);
		let call = this.callForKeys(keys);
		if (call === null) {
			call = newCall();
			this.s.queue.push(call);
		}
		for (const key of keys) this.s.calls.set(key, call);
		this.s.last = call;
		return call;
	}

	private updateIdentity(call: CallStream, event: Rec, item: Rec): void {
		if (asStr(item.call_id) !== "") call.callId = asStr(item.call_id);
		if (asStr(item.name) !== "") call.name = asStr(item.name);
		for (const key of callKeys(event, item)) this.s.calls.set(key, call);
	}

	private emitBufferedArguments(call: CallStream, out: SseEvent[]): void {
		if (this.s.active !== call || !call.started || call.closed) return;
		if (call.emittedLength >= call.args.length) return;
		out.push(argumentsDelta(call.args.slice(call.emittedLength), call.blockIndex));
		call.emittedLength = call.args.length;
	}

	// Tool calls stream one at a time, in arrival order; a call opens only once
	// its name is known and closes once its item is done.
	private pumpQueue(out: SseEvent[]): void {
		for (;;) {
			const active = this.s.active;
			if (active !== null) {
				this.emitBufferedArguments(active, out);
				if (!active.done) return;
				out.push(sse("content_block_stop", { type: "content_block_stop", index: active.blockIndex }));
				if (this.s.blockIndex <= active.blockIndex) this.s.blockIndex = active.blockIndex + 1;
				active.closed = true;
				this.s.active = null;
				this.s.queue = this.s.queue.filter((call) => call !== active);
			}
			this.s.queue = dropLeadingClosed(this.s.queue);
			const call = this.s.queue[0];
			if (call === undefined || call.name === "") return;
			call.blockIndex = this.s.blockIndex;
			out.push(
				sse("content_block_start", {
					type: "content_block_start",
					index: call.blockIndex,
					content_block: { type: "tool_use", id: claudeToolUseId(call.callId), name: this.restoreName(call.name), input: {} },
				}),
			);
			if (call.emitInitialEmptyDelta) out.push(argumentsDelta("", call.blockIndex));
			call.started = true;
			this.s.active = call;
			this.s.hasEmittedToolUse = true;
			this.emitBufferedArguments(call, out);
		}
	}

	// response.completed lists every function_call; close any the stream left open.
	private callsFromTerminal(response: Rec, out: SseEvent[]): void {
		const output = Array.isArray(response.output) ? response.output : [];
		output.forEach((raw, index) => {
			if (!isRecord(raw) || raw.type !== "function_call") return;
			const keys = callKeys({}, raw);
			const indexKeys = raw.output_index === undefined ? [`output:${index}`] : [`output:${JSON.stringify(raw.output_index)}`, `output:${index}`];
			for (const key of indexKeys) if (!keys.includes(key)) keys.push(key);
			let call = this.callForKeys(keys);
			if (call === null) {
				call = newCall();
				this.s.queue.push(call);
			}
			for (const key of keys) this.s.calls.set(key, call);
			this.updateIdentity(call, {}, raw);
			updateArguments(call, asStr(raw.arguments), false);
			call.done = true;
		});
		this.s.queue = this.s.queue.filter((call) => {
			if (call.closed) return false;
			if (call.name === "") {
				call.closed = true;
				return false;
			}
			call.done = true;
			return true;
		});
		this.pumpQueue(out);
		this.s.calls.clear();
		this.s.queue = [];
		this.s.active = null;
		this.s.last = null;
	}
}

function isTextPart(event: Rec): boolean {
	const part = isRecord(event.part) ? event.part : {};
	return part.type === "output_text" || part.type === "refusal";
}

function newCall(): CallStream {
	return {
		callId: "",
		name: "",
		blockIndex: -1,
		args: "",
		emittedLength: 0,
		hasArgsDelta: false,
		emitInitialEmptyDelta: false,
		started: false,
		done: false,
		closed: false,
	};
}

function dropLeadingClosed(queue: CallStream[]): CallStream[] {
	const first = queue.findIndex((call) => !call.closed);
	return first === -1 ? [] : queue.slice(first);
}

function argumentsDelta(partialJson: string, index: number): SseEvent {
	return sse("content_block_delta", {
		type: "content_block_delta",
		index,
		delta: { type: "input_json_delta", partial_json: partialJson },
	});
}

// A done event's full arguments replace the deltas only when they extend them.
function updateArguments(call: CallStream, args: string, isDelta: boolean): void {
	if (args === "") return;
	if (isDelta) {
		call.args += args;
		call.hasArgsDelta = true;
	} else if (!call.hasArgsDelta || args.startsWith(call.args)) {
		call.args = args;
	}
}

export function codexClaudeStream(ctx: TranslateContext): StreamTranslator {
	return new CodexClaudeStream(ctx);
}
