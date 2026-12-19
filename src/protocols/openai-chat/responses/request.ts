// Ported from cliproxy/internal/translator/codex/openai/chat-completions/codex_openai_request.go @ 47f18e4
// (Codex variant only; apply_patch envelope unwrapping dropped).
import { arr, rec, str, type Rec } from "../../openai-responses/util.ts";
import { shortenCodexCallId } from "../../codex-call-id.ts";
import { UserTurnDrops } from "../common.ts";
import { normalizeResponsesInputAudioPart } from "../util.ts";
import { buildShortNameMap, customToolDefinition, shortenToolName } from "./tool-names.ts";

type CallType = "function" | "custom";
type ResolvedCall = { type: CallType; name: string; input: string };
type PendingCall = { callId: string; sourceCallId: string; type: CallType; consumed: boolean };

type Context = {
	shortNames: ReadonlyMap<string, string>;
	customToolNames: ReadonlySet<string>;
	drops: UserTurnDrops;
};

const isObj = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

function shortName(ctx: Context, name: string): string {
	return ctx.shortNames.get(name) ?? shortenToolName(name);
}

function resolveToolCall(ctx: Context, call: Rec): ResolvedCall | null {
	if (call.type === "custom") {
		return { type: "custom", name: str(rec(call.custom).name), input: str(rec(call.custom).input) };
	}
	if (call.type !== "function") return null;
	const name = str(rec(call.function).name);
	return {
		type: ctx.customToolNames.has(name) ? "custom" : "function",
		name,
		input: str(rec(call.function).arguments),
	};
}

function inputFilePart(item: Rec): Rec | null {
	const file = rec(item.file);
	const fileId = str(file.file_id);
	const fileData = str(file.file_data);
	const fileUrl = str(file.file_url);
	if (fileId === "" && fileData === "" && fileUrl === "") return null;
	const part: Rec = { type: "input_file" };
	if (fileId !== "") part.file_id = fileId;
	if (fileData !== "") part.file_data = fileData;
	if (fileUrl !== "") part.file_url = fileUrl;
	const filename = str(file.filename);
	if (filename !== "") part.filename = filename;
	return part;
}

function rawOf(value: unknown): string {
	return value === undefined ? "" : JSON.stringify(value);
}

function fallbackPart(item: unknown): Rec {
	return { type: "input_text", text: rawOf(item) };
}

function toolOutputPart(item: unknown): Rec {
	const it = rec(item);
	const type = str(it.type);
	switch (type) {
		case "text":
		case "input_text":
		case "output_text":
			return { type: "input_text", text: str(it.text) };
		case "image_url":
		case "input_image": {
			const nested = type === "image_url";
			const imageUrl = nested ? str(rec(it.image_url).url) : str(it.image_url);
			const fileId = nested ? str(rec(it.image_url).file_id) : str(it.file_id);
			if (imageUrl === "" && fileId === "") return fallbackPart(item);
			const part: Rec = { type: "input_image" };
			if (imageUrl !== "") part.image_url = imageUrl;
			if (fileId !== "") part.file_id = fileId;
			const detail = nested ? str(rec(it.image_url).detail) : str(it.detail);
			if (detail !== "") part.detail = detail;
			return part;
		}
		case "file":
			return inputFilePart(it) ?? fallbackPart(item);
		case "input_audio":
			return normalizeResponsesInputAudioPart(it) ?? fallbackPart(item);
		default:
			return fallbackPart(item);
	}
}

function hasRichToolPart(content: unknown): boolean {
	return arr(content).some((item) => {
		const it = rec(item);
		if (it.type === "image_url") return str(rec(it.image_url).url) !== "" || str(rec(it.image_url).file_id) !== "";
		if (it.type === "input_image") return str(it.image_url) !== "" || str(it.file_id) !== "";
		if (it.type === "input_audio") return normalizeResponsesInputAudioPart(it) !== null;
		return false;
	});
}

function toolOutput(content: unknown): unknown {
	if (typeof content === "string") {
		let structured: unknown;
		try {
			structured = JSON.parse(content);
		} catch {
			structured = undefined;
		}
		return hasRichToolPart(structured) ? toolOutput(structured) : content;
	}
	if (Array.isArray(content)) return content.map(toolOutputPart);
	return rawOf(content);
}

function messageParts(ctx: Context, role: string, content: unknown): { parts: Rec[]; sendable: number } {
	const textType = role === "assistant" ? "output_text" : "input_text";
	if (typeof content === "string") {
		return content === "" ? { parts: [], sendable: 0 } : { parts: [{ type: textType, text: content }], sendable: 1 };
	}
	const parts: Rec[] = [];
	let sendable = 0;
	for (const item of arr(content)) {
		const it = rec(item);
		const type = str(it.type);
		if (type === "text") {
			parts.push({ type: textType, text: str(it.text) });
			if (str(it.text) !== "") sendable++;
		} else if (role !== "user") {
			continue;
		} else if (type === "image_url") {
			const part: Rec = { type: "input_image" };
			const url = rec(it.image_url).url;
			if (url !== undefined) part.image_url = str(url);
			const detail = str(rec(it.image_url).detail);
			if (detail !== "") part.detail = detail;
			parts.push(part);
			sendable++;
		} else if (type === "file") {
			const part = inputFilePart(it);
			if (part === null) ctx.drops.drop(type);
			else {
				parts.push(part);
				sendable++;
			}
		} else if (type === "input_audio") {
			const part = normalizeResponsesInputAudioPart(it);
			if (part === null) ctx.drops.drop(type);
			else {
				parts.push(part);
				sendable++;
			}
		}
	}
	return { parts, sendable };
}

function uniqueCallId(base: string, used: Set<string>, make: (attempt: number) => string): string {
	let id = base;
	for (let attempt = 1; used.has(id); attempt++) id = make(attempt);
	used.add(id);
	return id;
}

// One assistant turn's tool_calls become top-level function_call /
// custom_tool_call items. Duplicate client ids are ambiguous and skipped,
// along with their results.
function assistantToolCalls(
	ctx: Context,
	message: Rec,
	messageIndex: number,
	ambiguous: Set<string>,
): { items: Rec[]; pending: PendingCall[] } {
	const calls = arr(message.tool_calls).map(rec);
	const counts = new Map<string, number>();
	const used = new Set<string>();
	for (const call of calls) {
		const id = str(call.id);
		if (resolveToolCall(ctx, call) !== null && id !== "") {
			counts.set(id, (counts.get(id) ?? 0) + 1);
			used.add(id);
		}
	}
	for (const [id, count] of counts) if (count > 1) ambiguous.add(id);

	const items: Rec[] = [];
	const pending: PendingCall[] = [];
	calls.forEach((call, j) => {
		const resolved = resolveToolCall(ctx, call);
		if (resolved === null) return;
		const sourceCallId = str(call.id);
		if (sourceCallId !== "" && ambiguous.has(sourceCallId)) return;
		let callId = sourceCallId;
		if (callId === "") {
			const base = `call_missing_${messageIndex}_${j}`;
			callId = uniqueCallId(base, used, (n) => `${base}_${n}`);
		}
		if (shortenCodexCallId(callId) !== callId) {
			const original = callId;
			callId = uniqueCallId(shortenCodexCallId(original), used, (n) => shortenCodexCallId(`${original}_${n}`));
		}
		pending.push({ callId, sourceCallId, type: resolved.type, consumed: false });
		const name = shortName(ctx, resolved.name);
		items.push(
			resolved.type === "function"
				? { type: "function_call", call_id: callId, name, arguments: resolved.input }
				: { type: "custom_tool_call", call_id: callId, name, input: resolved.input },
		);
	});
	return { items, pending };
}

function inputItems(ctx: Context, messages: unknown[]): Rec[] {
	const items: Rec[] = [];
	let pending: PendingCall[] = [];
	let ambiguous = new Set<string>();
	messages.forEach((raw, i) => {
		const message = rec(raw);
		const role = str(message.role);
		if (role === "tool") {
			const toolCallId = str(message.tool_call_id);
			if (toolCallId !== "" && ambiguous.has(toolCallId)) return;
			const call = pending.find(
				(p) => !p.consumed && (toolCallId === "" || p.sourceCallId === toolCallId || p.callId === toolCallId),
			);
			if (call === undefined) return;
			call.consumed = true;
			items.push({
				type: call.type === "custom" ? "custom_tool_call_output" : "function_call_output",
				call_id: call.callId,
				output: toolOutput(message.content),
			});
			return;
		}
		pending = [];
		ambiguous = new Set();
		const { parts, sendable } = messageParts(ctx, role, message.content);
		if (role === "user") ctx.drops.endTurn(sendable);
		// An assistant turn with only tool_calls gets no message item, or call_id matching fails.
		if (role !== "assistant" || parts.length > 0) {
			items.push({ type: "message", role: role === "system" ? "developer" : role, content: parts });
		}
		if (role === "assistant") {
			const calls = assistantToolCalls(ctx, message, i, ambiguous);
			items.push(...calls.items);
			pending = calls.pending;
		}
	});
	return items;
}

function textSettings(body: Rec): Rec | undefined {
	const format = body.response_format;
	const verbosity = rec(body.text).verbosity;
	if (format === undefined && verbosity === undefined) return undefined;
	const text: Rec = {};
	if (format !== undefined) {
		const rf = rec(format);
		if (rf.type === "text") text.format = { type: "text" };
		else if (rf.type === "json_schema" && rf.json_schema !== undefined) {
			const js = rec(rf.json_schema);
			const out: Rec = { type: "json_schema" };
			for (const key of ["name", "strict", "schema"]) if (key in js) out[key] = js[key];
			text.format = out;
		}
	}
	if (verbosity !== undefined) text.verbosity = verbosity;
	return text;
}

function convertTool(ctx: Context, tool: unknown): Rec | null {
	const t = rec(tool);
	const type = str(t.type);
	if (type === "custom") {
		const definition = customToolDefinition(tool);
		const item: Rec = { ...definition, type: "custom" };
		const format = rec(definition.format);
		if (format.type === "grammar" && isObj(format.grammar)) item.format = { ...format.grammar, type: "grammar" };
		item.name = shortName(ctx, str(definition.name));
		return item;
	}
	// Built-in tools (e.g. web_search) are already Responses-shaped.
	if (type !== "" && type !== "function" && isObj(tool)) return t;
	if (type !== "function") return null;
	const item: Rec = { type: "function" };
	if (!("function" in t)) return item;
	const fn = rec(t.function);
	if ("name" in fn) item.name = shortName(ctx, str(fn.name));
	if ("description" in fn) item.description = fn.description;
	if ("parameters" in fn) item.parameters = fn.parameters;
	// Chat defaults strict to false; Responses defaults it to true.
	item.strict = "strict" in fn ? fn.strict : false;
	return item;
}

function toolChoice(ctx: Context, choice: unknown): unknown {
	if (typeof choice === "string") return choice;
	if (!isObj(choice)) return undefined;
	let type = str(choice.type);
	if (type !== "function" && type !== "custom") return type === "" ? undefined : choice;
	let name = str(customToolDefinition(choice).name);
	if (type === "function") {
		name = str(rec(choice.function).name);
		if (ctx.customToolNames.has(name)) type = "custom";
	}
	return name === "" ? { type } : { type, name: shortName(ctx, name) };
}

function customToolNames(tools: unknown[]): Set<string> {
	const functions = new Set<string>();
	const customs = new Set<string>();
	for (const tool of tools) {
		const type = rec(tool).type;
		if (type === "function") functions.add(str(rec(rec(tool).function).name));
		else if (type === "custom") customs.add(str(customToolDefinition(tool).name));
	}
	// A function envelope cannot disambiguate same-named declarations; prefer function.
	for (const name of functions) customs.delete(name);
	return customs;
}

function maxOutputTokens(body: Rec): number | undefined {
	for (const key of ["max_completion_tokens", "max_tokens", "max_output_tokens"]) {
		const value = body[key];
		if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
	}
	return undefined;
}

function serviceTier(value: unknown): string {
	if (typeof value !== "string") return "";
	const tier = value.trim().toLowerCase();
	if (tier === "fast" || tier === "priority") return "priority";
	return tier === "ultrafast" ? "ultrafast" : "";
}

export function chatRequestToResponses(body: unknown, model: string, stream: boolean): Rec {
	const root = rec(body);
	const tools = arr(root.tools);
	const ctx: Context = {
		shortNames: buildShortNameMap(root),
		customToolNames: customToolNames(tools),
		drops: new UserTurnDrops(),
	};
	const out: Rec = { instructions: "", stream };
	const maxTokens = maxOutputTokens(root);
	if (maxTokens !== undefined) out.max_output_tokens = maxTokens;
	const effort = typeof root.reasoning_effort === "string" ? root.reasoning_effort.trim() : "";
	out.reasoning = { effort: effort === "" ? "medium" : effort };
	const tier = serviceTier(root.service_tier);
	if (tier !== "") out.service_tier = tier;
	out.parallel_tool_calls = root.parallel_tool_calls !== false;
	out.include = ["reasoning.encrypted_content"];
	out.model = model;
	out.input = inputItems(ctx, arr(root.messages));
	const text = textSettings(root);
	if (text !== undefined) out.text = text;
	if (tools.length > 0) out.tools = tools.map((tool) => convertTool(ctx, tool)).filter((t): t is Rec => t !== null);
	const choice = toolChoice(ctx, root.tool_choice);
	if (choice !== undefined) out.tool_choice = choice;
	out.store = false;
	const err = ctx.drops.err();
	if (err !== null) throw err;
	return out;
}
