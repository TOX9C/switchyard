// Ported from cliproxy/internal/runtime/executor/codex_executor_request.go
// and codex_executor_terminal.go @ 47f18e4 (request shaping and terminal-event
// output patching only; websockets, image tools, SIWC and cloaking dropped).
import { sanitizeCodexInputItemIds } from "./codex-input-ids.ts";

// Smallest integer max_output_tokens the ChatGPT Codex backend accepts.
const MIN_OUTPUT_TOKENS = 16;

const WEB_SEARCH_TOOL = { type: "web_search" } as const;

export type Rec = Record<string, unknown>;

export function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWebSearchToolType(type: unknown): boolean {
	return type === "web_search" || type === "web_search_preview" || type === "web_search_preview_2025_03_11";
}

// ensureWebSearchToolForHistoryDoc: replayed web_search_call input items need a
// matching tool declaration or upstream fails with "response protection is
// unavailable". Responses-Lite stripping is skipped (no client headers here).
function ensureWebSearchTool(doc: Rec): void {
	const input = doc.input;
	if (!Array.isArray(input)) return;
	const hasCall = input.some((item) => isRecord(item) && item.type === "web_search_call");
	if (!hasCall) return;
	const tools = doc.tools;
	if (Array.isArray(tools)) {
		if (tools.some((tool) => isRecord(tool) && isWebSearchToolType(tool.type))) return;
		doc.tools = [...tools, WEB_SEARCH_TOOL];
		return;
	}
	doc.tools = [WEB_SEARCH_TOOL];
}

// normalizeCodexOutputBudgetDoc: raise tiny positive integer budgets to the
// Codex minimum; missing/non-numeric/non-integral values pass through.
function normalizeOutputBudget(doc: Rec): void {
	const value = doc.max_output_tokens;
	if (typeof value !== "number" || !Number.isInteger(value)) return;
	if (value >= 1 && value < MIN_OUTPUT_TOKENS) doc.max_output_tokens = MIN_OUTPUT_TOKENS;
}

// normalizeCodexParallelToolCallsDoc: parallel_tool_calls is meaningless
// without tools; drop it (the Responses-Lite "set false" variant needs client
// headers Switchyard does not forward to executors).
function normalizeParallelToolCalls(doc: Rec): void {
	if (!("parallel_tool_calls" in doc)) return;
	const tools = doc.tools;
	if (Array.isArray(tools) && tools.length > 0) return;
	delete doc.parallel_tool_calls;
}

// normalizeCodexInstructionsDoc: translated requests always carry an
// instructions string; native codex CLI requests already send one, so filling
// "" when absent is a no-op for them.
function normalizeInstructions(doc: Rec): void {
	const instructions = doc.instructions;
	if (instructions === undefined || instructions === null) doc.instructions = "";
}

// The HTTP Codex path always requests SSE; non-stream callers aggregate it.
export function shapeCodexRequestBody(body: unknown, sessionId: string | null, websocket = false): Rec {
	const doc: Rec = isRecord(body) ? { ...body } : {};
	normalizeOutputBudget(doc);
	doc.stream = true;
	// Upstream answers 400 "Store must be set to false" and "Input must be a list".
	doc.store = false;
	if (typeof doc.input === "string") {
		doc.input = [{ type: "message", role: "user", content: [{ type: "input_text", text: doc.input }] }];
	}
	// Only the native socket can resolve connection-local continuation state.
	if (!websocket) {
		delete doc.previous_response_id;
		delete doc.generate;
	}
	delete doc.prompt_cache_retention;
	if (websocket) delete doc.stream;
	delete doc.safety_identifier;
	// stream_options is dropped except reasoning_summary_delivery.
	const streamOptions = doc.stream_options;
	delete doc.stream_options;
	if (isRecord(streamOptions) && "reasoning_summary_delivery" in streamOptions) {
		doc.stream_options = { reasoning_summary_delivery: streamOptions.reasoning_summary_delivery };
	}
	normalizeInstructions(doc);
	ensureWebSearchTool(doc);
	normalizeParallelToolCalls(doc);
	let shaped = sanitizeCodexInputItemIds(doc);
	if (!isRecord(shaped)) shaped = doc;
	const out = shaped as Rec;
	// Session stickiness: prompt_cache_key mirrors the client's when the
	// caller supplied a session id and the body does not already pin one.
	if (sessionId !== null && sessionId !== "" && out.prompt_cache_key === undefined) {
		out.prompt_cache_key = sessionId;
	}
	return out;
}

// --- SSE terminal-event patching (patchCodexCompletedOutput) ---------------

export type OutputItems = {
	byIndex: Map<number, Rec>;
	fallback: Rec[];
};

export function newOutputItems(): OutputItems {
	return { byIndex: new Map(), fallback: [] };
}

export function collectOutputItemDone(event: Rec, items: OutputItems): void {
	const item = event.item;
	if (!isRecord(item)) return;
	const index = event.output_index;
	if (typeof index === "number" && Number.isInteger(index)) {
		items.byIndex.set(index, item);
	} else {
		items.fallback.push(item);
	}
}

// response.completed sometimes arrives with an empty response.output while
// the items already streamed via response.output_item.done; rebuild it.
export function patchCompletedResponse(event: Rec, items: OutputItems): Rec {
	const response = event.response;
	if (!isRecord(response)) return event;
	const output = response.output;
	if (Array.isArray(output) && output.length > 0) {
		// Hydrate missing item ids from the done events at the same index.
		let changed = false;
		const patched = output.map((entry, index) => {
			if (!isRecord(entry)) return entry;
			const id = entry.id;
			if (typeof id === "string" && id.trim() !== "") return entry;
			const done = items.byIndex.get(index);
			const doneId = done?.id;
			if (typeof doneId !== "string" || doneId.trim() === "") return entry;
			changed = true;
			return { ...entry, id: doneId };
		});
		return changed ? { ...event, response: { ...response, output: patched } } : event;
	}
	if (items.byIndex.size === 0 && items.fallback.length === 0) return event;
	const merged = [...items.byIndex.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([, item]) => item)
		.concat(items.fallback);
	return { ...event, response: { ...response, output: merged } };
}

export const CODEX_TERMINAL_TYPES = new Set([
	"response.completed",
	"response.incomplete",
	"response.done",
]);

// --- non-stream aggregation -----------------------------------------------

const encoder = new TextEncoder();

export function sseDataPayload(line: string): string | null {
	if (!line.startsWith("data:")) return null;
	return line.slice(5).replace(/^ /, "");
}

// Reads a full upstream SSE body and returns the terminal response object as
// JSON, or null when the stream carried no terminal event. Terminal failure
// events surface as { error } so the caller can map a status.
export async function aggregateCodexSse(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
): Promise<{ kind: "response"; response: unknown } | { kind: "error"; status: number; error: unknown } | { kind: "empty" }> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	const items = newOutputItems();
	let buffer = "";
	const state: {
		terminal: Rec | null;
		failure: { status: number; error: unknown } | null;
	} = { terminal: null, failure: null };

	const handleLine = (line: string): void => {
		const payload = sseDataPayload(line.trimEnd());
		if (payload === null || payload === "" || payload === "[DONE]") return;
		let event: unknown;
		try {
			event = JSON.parse(payload);
		} catch {
			return;
		}
		if (!isRecord(event)) return;
		const type = event.type;
		if (type === "response.output_item.done") {
			collectOutputItemDone(event, items);
			return;
		}
		if (typeof type !== "string") return;
		if (type === "error" || type === "response.failed") {
			state.failure ??= { status: codexErrorStatus(event), error: event.error ?? event.response ?? event };
			return;
		}
		if (CODEX_TERMINAL_TYPES.has(type)) {
			state.terminal = patchCompletedResponse(event, items);
		}
	};

	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let newline = buffer.indexOf("\n");
			while (newline !== -1) {
				let line = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				handleLine(line);
				newline = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.length > 0) handleLine(buffer);
	} finally {
		reader.releaseLock();
	}
	if (signal.aborted) throw new Error("upstream read aborted");
	if (state.failure !== null) return { kind: "error", status: state.failure.status, error: state.failure.error };
	if (state.terminal === null) return { kind: "empty" };
	const response = state.terminal.response;
	return { kind: "response", response: isRecord(response) ? response : state.terminal };
}

function codexErrorStatus(event: Rec): number {
	const error = isRecord(event.error) ? event.error : isRecord(event.response) && isRecord(event.response.error) ? event.response.error : event;
	for (const key of ["status_code", "status"]) {
		const value = error[key];
		if (typeof value === "number" && value >= 400 && value <= 599) return value;
	}
	const type = strOf(error.type).toLowerCase();
	const code = strOf(error.code).toLowerCase();
	if (type === "invalid_request_error" || type === "bad_request_error" || code === "invalid_request_error" || code === "invalid_value") {
		return 400;
	}
	if (type === "authentication_error" || code === "invalid_api_key" || code === "unauthorized") return 401;
	if (type === "permission_error" || code === "forbidden" || code === "permission_denied") return 403;
	if (type === "rate_limit_error" || code === "rate_limit_exceeded") return 429;
	if (type === "not_found_error" || code === "not_found" || code === "model_not_found") return 404;
	return 502;
}

function strOf(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export function jsonStream(text: string): ReadableStream<Uint8Array> {
	const bytes = encoder.encode(text);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

// Re-emits the upstream SSE stream with response.completed/incomplete events
// patched by the output_item.done items seen earlier in the same stream.
// Event blocks are reassembled on blank lines; non-data lines pass through.
export function patchCodexSseStream(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
	const decoder = new TextDecoder();
	const out = new TransformStream<Uint8Array, Uint8Array>();
	const writer = out.writable.getWriter();
	void (async () => {
		// Cancelling the HTTP SSE response must also wake an upstream read.
		const reader = stream.getReader();
		void writer.closed.catch(() => reader.cancel()).catch(() => {});
		const items = newOutputItems();
		let buffer = "";
		let block: string[] = [];

		const flushBlock = async (): Promise<void> => {
			if (block.length === 0) return;
			const lines = block;
			block = [];
			const emitted: string[] = [];
			for (const line of lines) {
				const payload = sseDataPayload(line);
				if (payload === null || payload === "" || payload === "[DONE]") {
					emitted.push(line);
					continue;
				}
				let event: unknown;
				try {
					event = JSON.parse(payload);
				} catch {
					emitted.push(line);
					continue;
				}
				if (!isRecord(event) || typeof event.type !== "string") {
					emitted.push(line);
					continue;
				}
				if (event.type === "response.output_item.done") {
					collectOutputItemDone(event, items);
					emitted.push(line);
					continue;
				}
				if (CODEX_TERMINAL_TYPES.has(event.type)) {
					const patched = patchCompletedResponse(event, items);
					emitted.push(`data: ${JSON.stringify(patched)}`);
					continue;
				}
				emitted.push(line);
			}
			await writer.write(encoder.encode(`${emitted.join("\n")}\n\n`));
		};

		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				buffer += decoder.decode(value, { stream: true });
				let newline = buffer.indexOf("\n");
				while (newline !== -1) {
					let line = buffer.slice(0, newline);
					buffer = buffer.slice(newline + 1);
					if (line.endsWith("\r")) line = line.slice(0, -1);
					if (line === "") await flushBlock();
					else block.push(line);
					newline = buffer.indexOf("\n");
				}
			}
			buffer += decoder.decode();
			if (buffer.length > 0) {
				let line = buffer;
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (line === "") await flushBlock();
				else block.push(line);
			}
			await flushBlock();
		} catch {
			// upstream stream failed; the reader side sees truncated output
		} finally {
			reader.releaseLock();
			await writer.close().catch(() => {});
		}
	})();
	return out.readable;
}
