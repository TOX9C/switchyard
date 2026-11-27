// Ported from CLIProxyAPI internal/translator/claude/openai/responses @ 47f18e4
import { arr, num, rec, requestEcho, responseBase, stashedRequest, str, textOfParts, type Rec } from "./util.ts";
import type { RawUsage, TranslateContext } from "../types.ts";

export function claudeUsageToResponses(usage: Rec): Rec {
	const input = num(usage.input_tokens) ?? 0;
	const output = num(usage.output_tokens) ?? 0;
	const cacheRead = num(usage.cache_read_input_tokens);
	const cacheCreation = num(usage.cache_creation_input_tokens);
	const inputDetails: Rec = {};
	const cached = cacheRead ?? cacheCreation;
	if (cached !== null) inputDetails.cached_tokens = cached;
	const total = num(usage.total_tokens) ?? input + output + (cacheRead ?? 0) + (cacheCreation ?? 0);
	return {
		input_tokens: input + (cacheCreation ?? 0),
		input_tokens_details: inputDetails,
		output_tokens: output,
		output_tokens_details: {},
		total_tokens: total,
	};
}

function stopReasonToStatus(reason: string): { status: string; details?: Rec } {
	if (reason === "max_tokens") return { status: "incomplete", details: { reason: "max_output_tokens" } };
	if (reason === "refusal" || reason === "content_filter") {
		return { status: "incomplete", details: { reason: "content_filter" } };
	}
	if (reason === "pause_turn" || reason === "tool_use") return { status: "completed" };
	return { status: "completed" };
}

export function responseFromClaude(body: unknown, ctx: TranslateContext): { body: unknown; usage: RawUsage | null } {
	const claude = rec(body);
	const echo = requestEcho(stashedRequest(ctx));
	const output: Rec[] = [];
	let seq = 0;
	for (const blockRaw of arr(claude.content)) {
		const block = rec(blockRaw);
		const type = str(block.type);
		if (type === "text") {
			const text = str(block.text);
			if (text === "") continue;
			output.push({
				id: `msg_${++seq}`,
				type: "message",
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", text, annotations: [] }],
			});
			continue;
		}
		if (type === "thinking" || type === "redacted_thinking") {
			const thinking = str(block.thinking);
			const data = str(block.data);
			const text = thinking !== "" ? thinking : data;
			const item: Rec = {
				id: `rs_${++seq}`,
				type: "reasoning",
				summary: [{ type: "summary_text", text }],
			};
			const signature = str(block.signature) || data;
			if (signature !== "") item.encrypted_content = signature;
			output.push(item);
			continue;
		}
		if (type === "tool_use") {
			output.push({
				id: `fc_${++seq}`,
				type: "function_call",
				status: "completed",
				call_id: str(block.id),
				name: str(block.name),
				arguments: JSON.stringify(block.input ?? {}),
			});
		}
	}
	const stop = stopReasonToStatus(str(claude.stop_reason));
	const response = responseBase(ctx, stop.status, str(claude.id) || `msg_${Date.now()}`);
	response.object = "response";
	response.model = str(claude.model) || ctx.model;
	response.output = output;
	for (const [key, value] of Object.entries(echo)) {
		if (!(key in response)) response[key] = value;
	}
	if (stop.details) response.incomplete_details = stop.details;
	const usage = rec(claude.usage);
	if (Object.keys(usage).length > 0) response.usage = claudeUsageToResponses(usage);
	const raw: RawUsage | null =
		Object.keys(usage).length === 0 ? null : { protocol: "anthropic", usage };
	return { body: response, usage: raw };
}
