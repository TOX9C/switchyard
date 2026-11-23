import type { Usage } from "../index.ts";
import { argsString, arr, num, parseArgs, rec, str, type Rec } from "../util.ts";

export function usageFromGemini(usage: unknown): Usage | null {
	const u = rec(usage);
	if (Object.keys(u).length === 0) return null;
	return {
		inputTokens: num(u.promptTokenCount),
		outputTokens: num(u.candidatesTokenCount),
		cachedInputTokens: num(u.cachedContentTokenCount),
		reasoningTokens: num(u.thoughtsTokenCount),
	};
}

export function emptyUsage(): Usage {
	return { inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null };
}

export function chatUsageFromGemini(u: Usage | null): Rec | undefined {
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

const CONTENT_FILTER_REASONS = new Set([
	"SAFETY",
	"RECITATION",
	"BLOCKLIST",
	"PROHIBITED_CONTENT",
	"SPII",
	"IMAGE_SAFETY",
	"MALFORMED_RESPONSE",
	"MALFORMED_FUNCTION_CALL",
]);

export function finishFromGemini(reason: unknown, sawToolCall: boolean): string {
	if (sawToolCall) return "tool_calls";
	const r = str(reason).toUpperCase();
	if (r === "MAX_TOKENS") return "length";
	if (CONTENT_FILTER_REASONS.has(r)) return "content_filter";
	return "stop";
}

export function finishToGemini(reason: unknown): string {
	switch (reason) {
		case "length":
			return "MAX_TOKENS";
		case "content_filter":
			return "SAFETY";
		default:
			return "STOP";
	}
}

function thoughtSignatureOf(part: Rec): string {
	for (const key of ["thoughtSignature", "thought_signature"]) {
		const v = part[key];
		if (typeof v === "string" && v !== "") return v;
	}
	return "";
}

function toolCallFromFunctionCall(fcRaw: unknown, fallbackId: string): Rec {
	const fc = rec(fcRaw);
	const id = str(fc.id) || fallbackId;
	const call: Rec = {
		id,
		type: "function",
		function: { name: str(fc.name), arguments: argsString(fc.args) },
	};
	const signature = thoughtSignatureOf(fc);
	if (signature !== "") {
		call.extra_content = { google: { thought_signature: signature } };
	}
	return call;
}

function partsToMessage(parts: unknown[]): {
	texts: string[];
	reasoning: string[];
	toolCalls: Rec[];
	images: Rec[];
} {
	const texts: string[] = [];
	const reasoning: string[] = [];
	const toolCalls: Rec[] = [];
	const images: Rec[] = [];
	for (const partRaw of parts) {
		const part = rec(partRaw);
		const fc = part.functionCall;
		if (fc !== undefined && Object.keys(rec(fc)).length > 0) {
			toolCalls.push(toolCallFromFunctionCall(fc, `call_${str(rec(fc).name)}_${toolCalls.length}`));
			continue;
		}
		const inline = rec(part.inlineData ?? part.inline_data);
		if (Object.keys(inline).length > 0) {
			const mime = str(inline.mime_type) || str(inline.mimeType) || "image/png";
			images.push({
				type: "image_url",
				image_url: { url: `data:${mime};base64,${str(inline.data)}` },
			});
			continue;
		}
		const text = str(part.text);
		if (text === "") continue;
		if (part.thought === true) reasoning.push(text);
		else texts.push(text);
	}
	return { texts, reasoning, toolCalls, images };
}

export function responseToChat(json: unknown) {
	const j = rec(json);
	const candidate = rec(arr(j.candidates)[0]);
	const { texts, reasoning, toolCalls, images } = partsToMessage(
		arr(rec(candidate.content).parts),
	);
	const message: Rec = { role: "assistant", content: texts.join("") };
	if (reasoning.length > 0) message.reasoning_content = reasoning.join("\n\n");
	if (toolCalls.length > 0) message.tool_calls = toolCalls;
	if (images.length > 0) message.images = images;
	const finishReason = str(candidate.finishReason);
	const createdRaw = str(j.createTime);
	const createdMs = createdRaw === "" ? NaN : Date.parse(createdRaw);
	const responseIdRaw = str(j.responseId).replace(/^chatcmpl-/, "");
	const chat: Rec = {
		id: `chatcmpl-${responseIdRaw || "gemini"}`,
		object: "chat.completion",
		created: Number.isNaN(createdMs) ? Math.floor(Date.now() / 1000) : Math.floor(createdMs / 1000),
		model: str(j.modelVersion) || "unknown",
		choices: [
			{
				index: 0,
				message,
				finish_reason: finishFromGemini(finishReason, toolCalls.length > 0),
			},
		],
	};
	const usage = usageFromGemini(j.usageMetadata);
	const chatUsage = chatUsageFromGemini(usage);
	if (chatUsage) chat.usage = chatUsage;
	return { chat, usage: usage ?? emptyUsage() };
}

function usageFromChatUsage(raw: unknown): Rec {
	const u = rec(raw);
	const promptDetails = rec(u.prompt_tokens_details);
	const completionDetails = rec(u.completion_tokens_details);
	const promptTokens = num(u.prompt_tokens);
	const cached = num(promptDetails.cached_tokens);
	const reasoning = num(completionDetails.reasoning_tokens);
	const candidates = num(u.completion_tokens);
	const out: Rec = {};
	if (promptTokens !== null) out.promptTokenCount = promptTokens;
	if (candidates !== null) out.candidatesTokenCount = candidates;
	if (cached !== null) out.cachedContentTokenCount = cached;
	if (reasoning !== null) out.thoughtsTokenCount = reasoning;
	const prompt = num(out.promptTokenCount);
	const cand = num(out.candidatesTokenCount);
	if (prompt !== null || cand !== null) {
		out.totalTokenCount = (prompt ?? 0) + (cand ?? 0) + (reasoning ?? 0);
	}
	return out;
}

export function responseFromChat(chat: Record<string, unknown>, model: string): unknown {
	const choice = rec(arr(chat.choices)[0]);
	const message = rec(choice.message);
	const parts: Rec[] = [];
	const reasoning = str(message.reasoning_content);
	if (reasoning !== "") parts.push({ text: reasoning, thought: true });
	const content = message.content;
	if (typeof content === "string") {
		if (content !== "") parts.push({ text: content });
	} else {
		for (const partRaw of arr(content)) {
			const p = rec(partRaw);
			if (str(p.type) === "text" && str(p.text) !== "") parts.push({ text: str(p.text) });
			else if (str(p.type) === "image_url") {
				const url = str(rec(p.image_url).url);
				const inline = /^data:([^;,]+);base64,(.*)$/s.exec(url);
				if (inline) parts.push({ inlineData: { mime_type: inline[1], data: inline[2] } });
			}
		}
	}
	for (const tcRaw of arr(message.tool_calls)) {
		const tc = rec(tcRaw);
		const fn = rec(tc.function);
		const name = str(fn.name);
		if (name === "") continue;
		const functionCall: Rec = { name, args: parseArgs(fn.arguments) };
		const id = str(tc.id);
		if (id !== "") functionCall.id = id;
		const part: Rec = { functionCall };
		const signature = rec(rec(tc.extra_content).google).thought_signature;
		if (typeof signature === "string" && signature !== "") {
			part.thoughtSignature = signature;
		}
		parts.push(part);
	}
	const usage = usageFromChatUsage(chat.usage);
	const out: Rec = {
		candidates: [
			{
				index: 0,
				content: { role: "model", parts },
				finishReason: finishToGemini(choice.finish_reason),
			},
		],
		modelVersion: model,
		responseId: `gemini-${str(chat.id).replace(/^chatcmpl-/, "") || Date.now()}`,
	};
	if (Object.keys(usage).length > 0) out.usageMetadata = usage;
	return out;
}
