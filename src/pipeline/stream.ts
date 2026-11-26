import type { ErrorCode } from "../domain/errors.ts";
import type { KeyOutcome } from "../keys/outcome.ts";
import {
	encodeSse,
	parseSse,
	type ChatChunk,
	type ChatRequest,
	type ProtocolCodec,
	type Usage,
} from "../protocols/index.ts";
import { rec, str, type Rec } from "../protocols/util.ts";
import { sanitizeMessage } from "./sanitize.ts";
import type { ClientSink } from "./sink.ts";

const SSE_HEADERS: Record<string, string> = {
	"content-type": "text/event-stream; charset=utf-8",
	"cache-control": "no-cache",
};

export interface StreamRunContext {
	sink: ClientSink;
	signal: AbortSignal;
	upstreamCodec: Omit<ProtocolCodec, "errorBody">;
	clientCodec: ProtocolCodec;
	sameProtocol: boolean;
	model: string;
	now: () => number;
	// Exact credential literals to redact from any upstream-derived text.
	secrets?: readonly string[];
	// Drop the trailing usage-only chunk (empty choices) on same-protocol
	// passthrough when the client did not ask for usage itself.
	hideUsageChunk?: boolean;
}

function isUsageOnlyChunk(data: string): boolean {
	if (!data.includes('"usage"') || !data.includes('"choices"')) return false;
	try {
		const j = JSON.parse(data) as { choices?: unknown; usage?: unknown };
		return Array.isArray(j.choices) && j.choices.length === 0 && typeof j.usage === "object" && j.usage !== null;
	} catch {
		return false;
	}
}

export type StreamRunResult =
	| {
			kind: "success";
			usage: Usage | null;
			firstTokenAt: number | null;
			assistant: ChatRequest;
	  }
	| { kind: "retryable"; outcome: KeyOutcome; message: string }
	| {
			kind: "committed-error";
			outcome: KeyOutcome;
			code: ErrorCode;
			message: string;
	  }
	| { kind: "abort" };

function errorMessageOf(chunk: ChatChunk): string | null {
	const e = chunk.error;
	if (e === undefined || e === null) return null;
	if (typeof e === "object") {
		const m = (e as Record<string, unknown>).message;
		if (typeof m === "string" && m !== "") return m;
	}
	return "upstream stream error";
}

function observeChunk(
	chunk: ChatChunk,
	st: { firstTokenAt: number | null; sawTerminal: boolean; now: () => number },
): void {
	const choices = chunk.choices;
	if (!Array.isArray(choices)) return;
	const choice = choices[0];
	if (typeof choice !== "object" || choice === null) return;
	const c = choice as Record<string, unknown>;
	const finish = c.finish_reason;
	if (typeof finish === "string" && finish !== "") st.sawTerminal = true;
	const delta = c.delta;
	if (typeof delta !== "object" || delta === null) return;
	const d = delta as Record<string, unknown>;
	const hasContent =
		(typeof d.content === "string" && d.content !== "") ||
		(typeof d.reasoning_content === "string" && d.reasoning_content !== "") ||
		(Array.isArray(d.tool_calls) && d.tool_calls.length > 0);
	if (hasContent && st.firstTokenAt === null) st.firstTokenAt = st.now();
}

// Accumulates the chat-pivot view of the assistant turn so the pipeline can
// capture provider-required reasoning fields after a successful attempt.
type ToolCallAcc = { id: string; name: string; args: string; signature: string };
type AssistantAcc = {
	content: string;
	reasoning: string;
	signature: string;
	tools: Map<number, ToolCallAcc>;
};

function newAssistantAcc(): AssistantAcc {
	return { content: "", reasoning: "", signature: "", tools: new Map() };
}

function deltaSignature(tc: Rec): string {
	for (const path of [
		"extra_content.google.thought_signature",
		"thoughtSignature",
		"thought_signature",
	]) {
		let value: unknown = tc;
		for (const key of path.split(".")) value = rec(value)[key];
		if (typeof value === "string" && value !== "") return value;
	}
	return "";
}

function observeAssistant(chunk: ChatChunk, acc: AssistantAcc): void {
	const choices = chunk.choices;
	if (!Array.isArray(choices)) return;
	const choice = rec(choices[0]);
	const delta = rec(choice.delta);
	const content = delta.content;
	if (typeof content === "string") acc.content += content;
	const reasoning = delta.reasoning_content;
	if (typeof reasoning === "string") acc.reasoning += reasoning;
	const signature = delta.reasoning_signature;
	if (typeof signature === "string" && signature !== "") acc.signature = signature;
	for (const [ti, tcRaw] of (Array.isArray(delta.tool_calls) ? delta.tool_calls : []).entries()) {
		const tc = rec(tcRaw);
		const index = typeof tc.index === "number" ? tc.index : ti;
		let entry = acc.tools.get(index);
		if (entry === undefined) {
			entry = { id: "", name: "", args: "", signature: "" };
			acc.tools.set(index, entry);
		}
		const id = str(tc.id);
		if (id !== "" && entry.id === "") entry.id = id;
		const fn = rec(tc.function);
		const name = str(fn.name);
		if (name !== "") entry.name = name;
		const args = fn.arguments;
		if (typeof args === "string") entry.args += args;
		const sig = deltaSignature(tc);
		if (sig !== "") entry.signature = sig;
	}
}

function buildAssistant(acc: AssistantAcc): ChatRequest {
	const out: Rec = { role: "assistant", content: acc.content };
	if (acc.reasoning !== "") out.reasoning_content = acc.reasoning;
	if (acc.signature !== "") out.reasoning_signature = acc.signature;
	const toolCalls = [...acc.tools.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([, t]) => {
			const call: Rec = {
				id: t.id,
				type: "function",
				function: { name: t.name, arguments: t.args },
			};
			if (t.signature !== "") {
				call.extra_content = { google: { thought_signature: t.signature } };
			}
			return call;
		})
		.filter((t) => str(t.id) !== "" || str(rec(t.function).name) !== "");
	if (toolCalls.length > 0) out.tool_calls = toolCalls;
	return out;
}

// undici reports a socket the upstream closed mid-body as a bare
// "terminated" TypeError; say what actually happened.
function streamFailureMessage(e: unknown): string {
	if (!(e instanceof Error)) return "upstream stream failed";
	if (e.message === "terminated") return "upstream closed the connection mid-stream (terminated)";
	return e.message;
}

function mergeUsage(a: Usage | null, b: Usage): Usage {
	if (a === null) return { ...b };
	return {
		inputTokens: b.inputTokens ?? a.inputTokens,
		outputTokens: b.outputTokens ?? a.outputTokens,
		cachedInputTokens: b.cachedInputTokens ?? a.cachedInputTokens,
		reasoningTokens: b.reasoningTokens ?? a.reasoningTokens,
	};
}

// Reads the upstream SSE stream for one attempt. Client output is buffered
// until the first non-error translated event exists (the commit rule); before
// that point every failure is retryable, after it failures become terminal
// client-protocol error events.
export async function runUpstreamStream(
	body: ReadableStream<Uint8Array>,
	ctx: StreamRunContext,
): Promise<StreamRunResult> {
	const toChat = ctx.upstreamCodec.streamToChat();
	const fromChat = ctx.clientCodec.streamFromChat(ctx.model);
	const pending: Uint8Array[] = [];
	const st = { firstTokenAt: null as number | null, sawTerminal: false, now: ctx.now };
	const acc = newAssistantAcc();
	let usage: Usage | null = null;

	const flush = (): void => {
		if (pending.length === 0) return;
		ctx.sink.start(200, SSE_HEADERS);
		for (const b of pending) ctx.sink.write(b);
		pending.length = 0;
	};

	// Events without content (a role-only opening chunk, say) are held back,
	// so an upstream that drops before producing anything is still retryable.
	const writeOut = (bytes: Uint8Array): void => {
		if (ctx.sink.committed) {
			ctx.sink.write(bytes);
			return;
		}
		pending.push(bytes);
		if (st.firstTokenAt !== null || st.sawTerminal) flush();
	};

	const emitErrorTail = (message: string, code: ErrorCode): void => {
		const chunk: ChatChunk = {
			error: { message: sanitizeMessage(message, ctx.secrets), type: "server_error", code },
		};
		for (const e of fromChat.push(chunk)) writeOut(encodeSse(e));
		for (const e of fromChat.end()) writeOut(encodeSse(e));
		ctx.sink.end();
	};

	// Observes chunks, detects upstream error chunks, and (for cross-protocol
	// requests) emits the translated client events. Returns a result when the
	// attempt must end, null to continue.
	const processChunks = (chunks: ChatChunk[]): StreamRunResult | null => {
		for (const c of chunks) {
			observeChunk(c, st);
			observeAssistant(c, acc);
		}
		const errChunk = chunks.find((c) => errorMessageOf(c) !== null);
		if (errChunk !== undefined) {
			const msg = errorMessageOf(errChunk) ?? "upstream stream error";
			if (!ctx.sink.committed) {
				return { kind: "retryable", outcome: { kind: "server-error" }, message: msg };
			}
			emitErrorTail(msg, "UPSTREAM_ERROR");
			return {
				kind: "committed-error",
				outcome: { kind: "server-error" },
				code: "UPSTREAM_ERROR",
				message: sanitizeMessage(msg, ctx.secrets),
			};
		}
		if (ctx.sameProtocol) return null;
		for (const c of chunks) {
			for (const e of fromChat.push(c)) writeOut(encodeSse(e));
		}
		return null;
	};

	try {
		for await (const ev of parseSse(body, ctx.signal)) {
			if (ctx.signal.aborted) return { kind: "abort" };
			const isDone = ev.data === "[DONE]";
			const u = ctx.upstreamCodec.extractUsage(ev);
			if (u !== null) usage = mergeUsage(usage, u);
			const r = processChunks(toChat.push(ev));
			if (r !== null) return r;
			if (ctx.sameProtocol && !(ctx.hideUsageChunk === true && isUsageOnlyChunk(ev.data))) {
				writeOut(encodeSse(ev));
			}
			// [DONE] is the terminal upstream event: stop reading immediately
			// even if the upstream keeps the socket open.
			if (isDone) {
				flush();
				break;
			}
		}
	} catch (e) {
		if (ctx.signal.aborted) return { kind: "abort" };
		const msg = sanitizeMessage(streamFailureMessage(e), ctx.secrets);
		if (ctx.sink.committed) {
			emitErrorTail(msg, "UPSTREAM_STREAM_ERROR");
			return {
				kind: "committed-error",
				outcome: { kind: "network-error" },
				code: "UPSTREAM_STREAM_ERROR",
				message: msg,
			};
		}
		return { kind: "retryable", outcome: { kind: "network-error" }, message: msg };
	} finally {
		// The upstream may hold the socket open after [DONE] or after an
		// attempt-ending error; cancel so the connection is released.
		void body.cancel().catch(() => {});
	}

	const tail = processChunks(toChat.end());
	if (tail !== null) return tail;

	if (!st.sawTerminal) {
		const msg = "upstream stream ended without a terminal marker";
		if (!ctx.sink.committed) {
			return { kind: "retryable", outcome: { kind: "network-error" }, message: msg };
		}
		emitErrorTail(msg, "UPSTREAM_STREAM_ERROR");
		return {
			kind: "committed-error",
			outcome: { kind: "network-error" },
			code: "UPSTREAM_STREAM_ERROR",
			message: msg,
		};
	}

	if (!ctx.sameProtocol) {
		for (const e of fromChat.end()) writeOut(encodeSse(e));
	}
	flush();
	ctx.sink.end();
	return { kind: "success", usage, firstTokenAt: st.firstTokenAt, assistant: buildAssistant(acc) };
}
