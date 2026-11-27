// Ported from CLIProxyAPI internal/translator/openai/openai/responses @ 47f18e4
import { arr, num, rec, requestEcho, responseBase, stashedRequest, str, textOfParts, usageNumber, type Rec } from "./util.ts";
import type { RawUsage, TranslateContext } from "../types.ts";

export function chatUsageToResponses(raw: unknown): Rec | undefined {
	const u = rec(raw);
	const inputTokens = usageNumber(u, "input_tokens") ?? usageNumber(u, "prompt_tokens");
	const outputTokens = usageNumber(u, "output_tokens") ?? usageNumber(u, "completion_tokens");
	const cached =
		usageNumber(u, "input_tokens_details.cached_tokens") ??
		usageNumber(u, "prompt_tokens_details.cached_tokens") ??
		usageNumber(u, "cached_input_tokens");
	const reasoning =
		usageNumber(u, "output_tokens_details.reasoning_tokens") ??
		usageNumber(u, "completion_tokens_details.reasoning_tokens") ??
		usageNumber(u, "reasoning_tokens");
	const total = usageNumber(u, "total_tokens");
	if (
		inputTokens === null &&
		outputTokens === null &&
		cached === null &&
		reasoning === null &&
		total === null
	) {
		return undefined;
	}
	const out: Rec = {};
	if (inputTokens !== null) out.input_tokens = inputTokens;
	if (outputTokens !== null) out.output_tokens = outputTokens;
	if (inputTokens !== null || outputTokens !== null || total !== null) {
		out.total_tokens = total ?? (inputTokens ?? 0) + (outputTokens ?? 0);
	}
	const inputDetails: Rec = {};
	if (cached !== null) inputDetails.cached_tokens = cached;
	if (Object.keys(inputDetails).length > 0) out.input_tokens_details = inputDetails;
	const outputDetails: Rec = {};
	if (reasoning !== null) outputDetails.reasoning_tokens = reasoning;
	if (Object.keys(outputDetails).length > 0) out.output_tokens_details = outputDetails;
	return out;
}

function incompleteDetails(finishReason: string): { status: string; details?: Rec } {
	if (finishReason === "length" || finishReason === "max_tokens") {
		return { status: "incomplete", details: { reason: "max_output_tokens" } };
	}
	if (finishReason === "content_filter") {
		return { status: "incomplete", details: { reason: "content_filter" } };
	}
	return { status: "completed" };
}

export function responseFromChat(body: unknown, ctx: TranslateContext): { body: unknown; usage: RawUsage | null } {
	const chat = rec(body);
	const echo = requestEcho(stashedRequest(ctx));
	const choice = rec(arr(chat.choices)[0]);
	const message = rec(choice.message ?? choice.delta);
	const output: Rec[] = [];
	let seq = 0;
	const nextId = (prefix: string) => `${prefix}_${++seq}`;

	const reasoning = str(message.reasoning_content) || str(message.reasoning);
	if (reasoning !== "") {
		output.push({
			id: nextId("rs"),
			type: "reasoning",
			summary: [{ type: "summary_text", text: reasoning }],
		});
	}
	const text = textOfParts(message.content);
	if (text !== "") {
		output.push({
			id: nextId("msg"),
			type: "message",
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", text, annotations: [] }],
		});
	}
	for (const callRaw of arr(message.tool_calls)) {
		const call = rec(callRaw);
		const fn = rec(call.function);
		const id = str(call.id) || nextId("call");
		output.push({
			id: nextId("fc"),
			type: "function_call",
			status: "completed",
			call_id: id,
			name: str(fn.name),
			arguments: str(fn.arguments) || "{}",
		});
	}
	const finishReason = str(choice.finish_reason);
	const terminal = incompleteDetails(finishReason);
	const response: Rec = responseBase(ctx, terminal.status, `resp_${str(chat.id).replace(/^chatcmpl-/, "") || Date.now()}`);
	response.created_at = num(chat.created) ?? Math.floor(Date.now() / 1000);
	response.output = output;
	for (const [key, value] of Object.entries(echo)) {
		if (!(key in response)) response[key] = value;
	}
	if (terminal.details) response.incomplete_details = terminal.details;
	const usage = chatUsageToResponses(chat.usage);
	if (usage) response.usage = usage;
	const rawUsage = chat.usage;
	return {
		body: response,
		usage: rawUsage === undefined ? null : { protocol: "openai-chat", usage: rawUsage },
	};
}
