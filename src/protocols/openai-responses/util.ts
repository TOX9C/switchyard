// Ported from CLIProxyAPI internal/translator/common/responses.go @ 47f18e4
import type { SseEvent } from "../sse.ts";
import type { TranslateContext } from "../types.ts";

export type Rec = Record<string, unknown>;

export const rec = (value: unknown): Rec =>
	typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : {};
export const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
export const str = (value: unknown): string => (typeof value === "string" ? value : "");
export const num = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;
export const bool = (value: unknown): boolean => value === true;

export function statelessRequest(body: unknown): Rec {
	const request = rec(body);
	if (request.previous_response_id != null) {
		throw new Error("previous_response_id is not supported by this adapter; send the full input instead");
	}
	if (rec(request.tool_choice).type === "allowed_tools") {
		throw new Error("tool_choice.type=allowed_tools is not supported by this adapter");
	}
	return request;
}

export function parseJson(data: string): Rec | null {
	const trimmed = data.trim();
	if (trimmed === "" || trimmed === "[DONE]") return null;
	try {
		const parsed: unknown = JSON.parse(trimmed);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Rec)
			: null;
	} catch {
		return null;
	}
}

export function sseData(event: SseEvent): Rec | null {
	return parseJson(event.data);
}

export function eventType(event: SseEvent, data: Rec | null): string {
	return str(event.event) || str(data?.type);
}

export function callId(item: Rec): string {
	for (const key of ["call_id", "tool_call_id", "callId"]) {
		const value = str(item[key]).trim();
		if (value !== "") return value;
	}
	const id = str(item.id).trim();
	return id.startsWith("fco_") ? "" : id;
}

export function toolName(tool: Rec): string {
	const direct = str(tool.name).trim();
	if (direct !== "") return direct;
	return str(rec(tool.function).name).trim();
}

export function toolDescription(tool: Rec): string {
	const direct = str(tool.description);
	if (direct !== "") return direct;
	return str(rec(tool.function).description);
}

export function toolParameters(tool: Rec): unknown {
	for (const key of [
		"parameters",
		"parametersJsonSchema",
		"input_schema",
		"function.parameters",
		"function.parametersJsonSchema",
	]) {
		const value = getPath(tool, key);
		if (value !== undefined) return value;
	}
	return undefined;
}

function getPath(root: Rec, path: string): unknown {
	let current: unknown = root;
	for (const part of path.split(".")) {
		const object = rec(current);
		if (!(part in object)) return undefined;
		current = object[part];
	}
	return current;
}

export function qualifyToolName(namespace: string, name: string): string {
	const child = name.trim();
	const ns = namespace.trim();
	if (child === "" || ns === "" || child.startsWith("mcp__")) return child;
	if (child === ns || child.startsWith(`${ns}__`)) return child;
	return ns.endsWith("__") ? `${ns}${child}` : `${ns}__${child}`;
}

export function sanitizeToolName(name: string): string {
	const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
	return cleaned === "" ? "tool" : cleaned;
}

export function textOfParts(content: unknown): string {
	if (typeof content === "string") return content;
	return arr(content)
		.map((part) => {
			const p = rec(part);
			return str(p.text) || str(p.output_text) || str(p.refusal);
		})
		.filter((text) => text !== "")
		.join("\n");
}

export function outputText(output: unknown): string {
	if (typeof output === "string") return output;
	if (Array.isArray(output)) {
		const text = output
			.map((part) => {
				const p = rec(part);
				return str(p.text) || str(p.output_text);
			})
			.filter((part) => part !== "")
			.join("\n");
		if (text !== "") return text;
	}
	if (output === undefined || output === null) return "";
	try {
		return JSON.stringify(output);
	} catch {
		return "";
	}
}

export function inputItems(body: Rec): unknown[] {
	const input = body.input;
	if (typeof input === "string") {
		return input.trim() === ""
			? []
			: [{ type: "message", role: "user", content: [{ type: "input_text", text: input }] }];
	}
	return arr(input);
}

export function reasoningText(item: Rec): string {
	const parts: string[] = [];
	for (const summary of arr(item.summary)) {
		const text = str(rec(summary).text);
		if (text !== "") parts.push(text);
	}
	for (const content of arr(item.content)) {
		const text = str(rec(content).text);
		if (text !== "") parts.push(text);
	}
	return parts.join("\n");
}

export function requestEcho(body: Rec): Rec {
	const keys = [
		"instructions",
		"max_output_tokens",
		"max_tokens",
		"max_tool_calls",
		"model",
		"parallel_tool_calls",
		"previous_response_id",
		"prompt_cache_key",
		"reasoning",
		"safety_identifier",
		"service_tier",
		"store",
		"temperature",
		"text",
		"tool_choice",
		"tools",
		"top_logprobs",
		"top_p",
		"truncation",
		"user",
		"metadata",
	];
	const out: Rec = {};
	for (const key of keys) {
		if (key in body) out[key] = body[key];
	}
	return out;
}

export function responseBase(ctx: TranslateContext, status: string, id: string): Rec {
	const response: Rec = {
		id,
		object: "response",
		created_at: Math.floor(Date.now() / 1000),
		status,
		model: ctx.model,
		output: [],
	};
	return response;
}

export function makeSse(type: string, fields: Rec, sequence: number): SseEvent {
	return {
		event: type,
		data: JSON.stringify({ type, sequence_number: sequence, ...fields }),
	};
}

export function usageNumber(usage: Rec, path: string): number | null {
	const parts = path.split(".");
	let current: unknown = usage;
	for (const part of parts) {
		current = rec(current)[part];
	}
	return num(current);
}

export function usageObject(value: unknown): Rec {
	return rec(value);
}

const requestByContext = new WeakMap<TranslateContext, Rec>();

export function stashRequest(ctx: TranslateContext, body: unknown): void {
	requestByContext.set(ctx, rec(body));
}

export function stashedRequest(ctx: TranslateContext): Rec {
	return requestByContext.get(ctx) ?? {};
}
