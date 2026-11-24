import type { Usage } from "../index.ts";
import { arr, num, rec, str, type Rec } from "../util.ts";
import { chatContentBlocks, parseArguments } from "./request.ts";

export function usageFromAnthropic(usage: unknown): Usage | null {
	const u = rec(usage);
	if (Object.keys(u).length === 0) return null;
	const details = rec(u.output_tokens_details);
	return {
		inputTokens: num(u.input_tokens),
		outputTokens: num(u.output_tokens),
		cachedInputTokens: num(u.cache_read_input_tokens),
		reasoningTokens: num(details.thinking_tokens),
	};
}

export function emptyUsage(): Usage {
	return { inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null };
}

function chatUsageObject(u: Usage | null): Rec | undefined {
	if (!u) return undefined;
	const known =
		u.inputTokens !== null || u.outputTokens !== null || u.cachedInputTokens !== null;
	if (!known && u.reasoningTokens === null) return undefined;
	const out: Rec = {};
	const details: Rec = {};
	if (u.cachedInputTokens !== null) details.cached_tokens = u.cachedInputTokens;
	if (Object.keys(details).length > 0) out.prompt_tokens_details = details;
	if (u.inputTokens !== null || u.cachedInputTokens !== null) {
		out.prompt_tokens = (u.inputTokens ?? 0) + (u.cachedInputTokens ?? 0);
	}
	if (u.outputTokens !== null) out.completion_tokens = u.outputTokens;
	if (out.prompt_tokens !== undefined || out.completion_tokens !== undefined) {
		out.total_tokens = (num(out.prompt_tokens) ?? 0) + (num(out.completion_tokens) ?? 0);
	}
	if (u.reasoningTokens !== null) {
		out.completion_tokens_details = { reasoning_tokens: u.reasoningTokens };
	}
	return out;
}

export function stopToFinish(reason: unknown): string {
	switch (reason) {
		case "end_turn":
		case "stop_sequence":
			return "stop";
		case "max_tokens":
		case "model_context_window_exceeded":
			return "length";
		case "tool_use":
			return "tool_calls";
		case "refusal":
			return "content_filter";
		default:
			return "stop";
	}
}

export function finishToStop(reason: unknown): string {
	switch (reason) {
		case "length":
			return "max_tokens";
		case "tool_calls":
		case "function_call":
			return "tool_use";
		case "content_filter":
			return "refusal";
		default:
			return "end_turn";
	}
}

export function responseToChat(json: unknown) {
	const j = rec(json);
	const texts: string[] = [];
	const reasoning: string[] = [];
	const signatures: string[] = [];
	const toolCalls: Rec[] = [];
	for (const block of arr(j.content)) {
		const b = rec(block);
		if (b.type === "text") texts.push(str(b.text));
		else if (b.type === "thinking") {
			reasoning.push(str(b.thinking));
			const signature = str(b.signature);
			if (signature !== "") signatures.push(signature);
		}
		else if (b.type === "tool_use") {
			toolCalls.push({
				id: str(b.id),
				type: "function",
				function: {
					name: str(b.name),
					arguments:
						typeof b.input === "string" ? str(b.input) : JSON.stringify(b.input ?? {}),
				},
			});
		}
	}
	const message: Rec = { role: "assistant", content: texts.join("") };
	if (reasoning.length > 0) message.reasoning_content = reasoning.join("\n\n");
	// The chat pivot carries one signature per message; keep the last block's.
	if (signatures.length > 0) message.reasoning_signature = signatures[signatures.length - 1];
	if (toolCalls.length > 0) message.tool_calls = toolCalls;
	const usage = usageFromAnthropic(j.usage);
	const chat: Rec = {
		id: `chatcmpl-${str(j.id) || "msg"}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: str(j.model) || "unknown",
		choices: [{ index: 0, message, finish_reason: stopToFinish(j.stop_reason) }],
	};
	const chatUsage = chatUsageObject(usage);
	if (chatUsage) chat.usage = chatUsage;
	return { chat, usage: usage ?? emptyUsage() };
}

function usageFromChatUsage(raw: unknown): Usage {
	const u = rec(raw);
	const promptDetails = rec(u.prompt_tokens_details);
	const completionDetails = rec(u.completion_tokens_details);
	const promptTokens = num(u.prompt_tokens);
	return {
		inputTokens:
			promptTokens !== null ? promptTokens - (num(promptDetails.cached_tokens) ?? 0) : null,
		outputTokens: num(u.completion_tokens),
		cachedInputTokens: num(promptDetails.cached_tokens),
		reasoningTokens: num(completionDetails.reasoning_tokens),
	};
}

export function responseFromChat(chat: Record<string, unknown>, model: string): unknown {
	const choice = rec(arr(chat.choices)[0]);
	const message = rec(choice.message);
	const blocks: Rec[] = [];
	const reasoning = str(message.reasoning_content);
	if (reasoning) {
		const thinking: Rec = { type: "thinking", thinking: reasoning };
		if (typeof message.reasoning_signature === "string") {
			thinking.signature = message.reasoning_signature;
		}
		blocks.push(thinking);
	}
	blocks.push(...chatContentBlocks(message.content));
	for (const tc of arr(message.tool_calls)) {
		const call = rec(tc);
		const fn = rec(call.function);
		blocks.push({
			type: "tool_use",
			id: str(call.id),
			name: str(fn.name),
			input: parseArguments(fn.arguments),
		});
	}
	const u = usageFromChatUsage(chat.usage);
	const usage: Rec = {
		input_tokens: (u.inputTokens ?? 0) + (u.cachedInputTokens ?? 0),
		output_tokens: u.outputTokens ?? 0,
	};
	if (u.cachedInputTokens !== null) usage.cache_read_input_tokens = u.cachedInputTokens;
	const out: Rec = {
		id: `msg_${str(chat.id).replace(/^chatcmpl-/, "") || Date.now()}`,
		type: "message",
		role: "assistant",
		model,
		content: blocks,
		stop_reason: finishToStop(choice.finish_reason),
		stop_sequence: null,
		usage,
	};
	return out;
}
