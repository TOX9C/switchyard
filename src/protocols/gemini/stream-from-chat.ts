import type { ChatChunk, StreamTransform, Usage } from "../index.ts";
import type { SseEvent } from "../sse.ts";
import { arr, num, parseArgs, rec, str, type Rec } from "../util.ts";
import { finishToGemini } from "./response.ts";

function usageToGemini(u: Usage): Rec | undefined {
	const out: Rec = {};
	if (u.inputTokens !== null || u.cachedInputTokens !== null) {
		out.promptTokenCount = (u.inputTokens ?? 0) + (u.cachedInputTokens ?? 0);
	}
	if (u.outputTokens !== null) out.candidatesTokenCount = u.outputTokens;
	if (u.cachedInputTokens !== null) out.cachedContentTokenCount = u.cachedInputTokens;
	if (u.reasoningTokens !== null) out.thoughtsTokenCount = u.reasoningTokens;
	const prompt = num(out.promptTokenCount);
	const cand = num(out.candidatesTokenCount);
	if (prompt !== null || cand !== null) {
		out.totalTokenCount = (prompt ?? 0) + (cand ?? 0) + (u.reasoningTokens ?? 0);
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function usageFromChatUsage(raw: unknown): Usage | null {
	const u = rec(raw);
	const prompt = num(u.prompt_tokens);
	const cached = num(rec(u.prompt_tokens_details).cached_tokens);
	const completion = num(u.completion_tokens);
	const reasoning = num(rec(u.completion_tokens_details).reasoning_tokens);
	if (prompt === null && completion === null && cached === null && reasoning === null) return null;
	return {
		inputTokens: prompt !== null ? prompt - (cached ?? 0) : null,
		outputTokens: completion,
		cachedInputTokens: cached,
		reasoningTokens: reasoning,
	};
}

type PendingToolCall = {
	id: string;
	name: string;
	args: string;
};

export function chatStreamToGemini(model: string): StreamTransform<ChatChunk, SseEvent> {
	let started = false;
	let completed = false;
	let sawFinish = false;
	const created = Math.floor(Date.now() / 1000);
	const responseId = `gemini-${created.toString(36)}-${Math.floor(Math.random() * 1e6).toString(36)}`;
	let modelName = model;
	const usageState: Usage = {
		inputTokens: null,
		outputTokens: null,
		cachedInputTokens: null,
		reasoningTokens: null,
	};
	const pendingTools = new Map<number, PendingToolCall>();
	const pending: SseEvent[] = [];

	const emit = (data: Rec): void => {
		pending.push({ event: null, data: JSON.stringify(data) });
	};

	const chunkData = (parts: Rec[], finishReason: string | null): Rec => {
		const out: Rec = {
			candidates: [
				{
					index: 0,
					content: { role: "model", parts },
					...(finishReason !== null ? { finishReason } : {}),
				},
			],
			modelVersion: modelName,
			responseId,
		};
		const usage = usageToGemini(usageState);
		if (usage) out.usageMetadata = usage;
		return out;
	};

	const ensureStarted = (chunk: Rec): void => {
		if (started) return;
		started = true;
		modelName = str(chunk.model) || model;
	};

	const finish = (finishReason: string | null): void => {
		if (completed) return;
		completed = true;
		const parts: Rec[] = [];
		const tools = [...pendingTools.values()];
		for (const tool of tools) {
			const functionCall: Rec = { name: tool.name, args: parseArgs(tool.args) };
			if (tool.id !== "") functionCall.id = tool.id;
			parts.push({ functionCall });
		}
		const geminiReason = finishReason === null ? "STOP" : finishToGemini(finishReason);
		emit(chunkData(parts, geminiReason));
	};

	return {
		push(chunk: ChatChunk): SseEvent[] {
			pending.length = 0;
			if (completed) return [];
			const c = rec(chunk);
			if (c.error !== undefined) {
				completed = true;
				const error = rec(c.error);
				emit({
					error: {
						code: 500,
						message: str(error.message) || "upstream error",
						status: "INTERNAL",
					},
				});
				return pending;
			}
			ensureStarted(c);
			const u = usageFromChatUsage(c.usage);
			if (u) {
				usageState.inputTokens = u.inputTokens ?? usageState.inputTokens;
				usageState.outputTokens = u.outputTokens ?? usageState.outputTokens;
				usageState.cachedInputTokens = u.cachedInputTokens ?? usageState.cachedInputTokens;
				usageState.reasoningTokens = u.reasoningTokens ?? usageState.reasoningTokens;
			}

			const choice = rec(arr(c.choices)[0]);
			const delta = rec(choice.delta);
			const parts: Rec[] = [];
			const reasoning = delta.reasoning_content;
			if (typeof reasoning === "string" && reasoning !== "") {
				parts.push({ text: reasoning, thought: true });
			}
			const content = delta.content;
			if (typeof content === "string" && content !== "") {
				parts.push({ text: content });
			}
			for (const tcRaw of arr(delta.tool_calls)) {
				const tc = rec(tcRaw);
				const fn = rec(tc.function);
				const toolIndex = num(tc.index) ?? 0;
				let tool = pendingTools.get(toolIndex);
				if (!tool) {
					tool = { id: "", name: "", args: "" };
					pendingTools.set(toolIndex, tool);
				}
				const id = str(tc.id);
				const name = str(fn.name);
				if (id !== "") tool.id = id;
				if (name !== "") tool.name = name;
				tool.args += str(fn.arguments);
			}
			if (parts.length > 0) emit(chunkData(parts, null));

			const finishReason = choice.finish_reason;
			if (typeof finishReason === "string" && finishReason !== "") {
				sawFinish = true;
				finish(finishReason);
			}
			return pending;
		},
		end(): SseEvent[] {
			pending.length = 0;
			if (!started || completed) return [];
			finish(sawFinish ? "stop" : null);
			return pending;
		},
	};
}
