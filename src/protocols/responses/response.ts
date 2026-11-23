import type { Usage } from "../index.ts";
import { arr, num, rec, str, type Rec } from "../util.ts";
import { textOfParts } from "./request.ts";

export function usageFromResponses(usage: unknown): Usage | null {
	const u = rec(usage);
	if (Object.keys(u).length === 0) return null;
	const inputDetails = rec(u.input_tokens_details);
	const outputDetails = rec(u.output_tokens_details);
	return {
		inputTokens: num(u.input_tokens),
		outputTokens: num(u.output_tokens),
		cachedInputTokens: num(inputDetails.cached_tokens),
		reasoningTokens: num(outputDetails.reasoning_tokens),
	};
}

export function emptyUsage(): Usage {
	return { inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null };
}

export function chatUsageFromResponses(u: Usage | null): Rec | undefined {
	if (!u) return undefined;
	const known =
		u.inputTokens !== null || u.outputTokens !== null || u.cachedInputTokens !== null;
	if (!known && u.reasoningTokens === null) return undefined;
	const out: Rec = {};
	if (u.inputTokens !== null) out.prompt_tokens = u.inputTokens;
	else if (u.cachedInputTokens !== null) out.prompt_tokens = u.cachedInputTokens;
	if (u.outputTokens !== null) out.completion_tokens = u.outputTokens;
	if (out.prompt_tokens !== undefined || out.completion_tokens !== undefined) {
		out.total_tokens = (num(out.prompt_tokens) ?? 0) + (num(out.completion_tokens) ?? 0);
	}
	const promptDetails: Rec = {};
	if (u.cachedInputTokens !== null) promptDetails.cached_tokens = u.cachedInputTokens;
	if (Object.keys(promptDetails).length > 0) out.prompt_tokens_details = promptDetails;
	if (u.reasoningTokens !== null) {
		out.completion_tokens_details = { reasoning_tokens: u.reasoningTokens };
	}
	return out;
}

export function responsesUsageFromChat(raw: unknown): Rec | undefined {
	const u = rec(raw);
	if (Object.keys(u).length === 0) return undefined;
	const promptDetails = rec(u.prompt_tokens_details);
	const completionDetails = rec(u.completion_tokens_details);
	const inputDetails = rec(u.input_tokens_details);
	const outputDetails = rec(u.output_tokens_details);
	const inputTokens = num(u.input_tokens) ?? num(u.prompt_tokens);
	const outputTokens = num(u.output_tokens) ?? num(u.completion_tokens);
	const cached =
		num(inputDetails.cached_tokens) ??
		num(promptDetails.cached_tokens) ??
		num(u.cached_input_tokens);
	const reasoning =
		num(outputDetails.reasoning_tokens) ??
		num(completionDetails.reasoning_tokens) ??
		num(u.reasoning_tokens);
	if (
		inputTokens === null &&
		outputTokens === null &&
		cached === null &&
		reasoning === null &&
		num(u.total_tokens) === null
	) {
		return undefined;
	}
	const out: Rec = {};
	if (inputTokens !== null) out.input_tokens = inputTokens;
	if (outputTokens !== null) out.output_tokens = outputTokens;
	if (inputTokens !== null || outputTokens !== null) {
		out.total_tokens = (inputTokens ?? 0) + (outputTokens ?? 0);
	}
	const inDetails: Rec = {};
	if (cached !== null) inDetails.cached_tokens = cached;
	if (Object.keys(inDetails).length > 0) out.input_tokens_details = inDetails;
	if (reasoning !== null) out.output_tokens_details = { reasoning_tokens: reasoning };
	return out;
}

export function responseToChat(json: unknown) {
	const j = rec(json);
	const texts: string[] = [];
	const reasoning: string[] = [];
	const toolCalls: Rec[] = [];
	for (const itemRaw of arr(j.output)) {
		const item = rec(itemRaw);
		if (item.type === "message") {
			for (const part of arr(item.content)) {
				const p = rec(part);
				if (p.type === "output_text") texts.push(str(p.text));
				else if (p.type === "refusal") texts.push(str(p.refusal));
			}
		} else if (item.type === "function_call" || item.type === "custom_tool_call") {
			toolCalls.push({
				id: str(item.call_id) || str(item.id),
				type: "function",
				function: {
					name: str(item.name),
					arguments:
						item.type === "custom_tool_call"
							? JSON.stringify({ input: item.input })
							: str(item.arguments) || "{}",
				},
			});
		} else if (item.type === "reasoning") {
			for (const s of arr(item.summary)) reasoning.push(str(rec(s).text));
			for (const c of arr(item.content)) reasoning.push(str(rec(c).text));
		}
	}
	const message: Rec = { role: "assistant", content: texts.join("") };
	if (reasoning.length > 0) message.reasoning_content = reasoning.join("\n\n");
	if (toolCalls.length > 0) message.tool_calls = toolCalls;
	const usage = usageFromResponses(j.usage);
	const status = str(j.status);
	const finish =
		status === "incomplete" ? "length" : toolCalls.length > 0 ? "tool_calls" : "stop";
	const chat: Rec = {
		id: `chatcmpl-${str(j.id) || "resp"}`,
		object: "chat.completion",
		created: num(j.created_at) ?? Math.floor(Date.now() / 1000),
		model: str(j.model) || "unknown",
		choices: [{ index: 0, message, finish_reason: finish }],
	};
	const chatUsage = chatUsageFromResponses(usage);
	if (chatUsage) chat.usage = chatUsage;
	return { chat, usage: usage ?? emptyUsage() };
}

export function responseFromChat(chat: Record<string, unknown>, model: string): unknown {
	const choice = rec(arr(chat.choices)[0]);
	const message = rec(choice.message);
	const output: Rec[] = [];
	let n = 0;
	const nextId = (prefix: string) => `${prefix}_${++n}`;

	const reasoning = str(message.reasoning_content);
	if (reasoning) {
		output.push({
			id: nextId("rs"),
			type: "reasoning",
			summary: [{ type: "summary_text", text: reasoning }],
		});
	}
	const text = textOfParts(message.content);
	if (text) {
		output.push({
			id: nextId("msg"),
			type: "message",
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", text, annotations: [] }],
		});
	}
	for (const tcRaw of arr(message.tool_calls)) {
		const tc = rec(tcRaw);
		const fn = rec(tc.function);
		output.push({
			id: nextId("fc"),
			type: "function_call",
			call_id: str(tc.id),
			name: str(fn.name),
			arguments: str(fn.arguments) || "{}",
			status: "completed",
		});
	}
	const out: Rec = {
		id: `resp_${str(chat.id).replace(/^chatcmpl-/, "") || Date.now()}`,
		object: "response",
		created_at: num(chat.created) ?? Math.floor(Date.now() / 1000),
		status: "completed",
		model,
		output,
	};
	const usage = responsesUsageFromChat(chat.usage);
	if (usage) out.usage = usage;
	return out;
}
