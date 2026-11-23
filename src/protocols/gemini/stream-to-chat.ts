import type { ChatChunk, StreamTransform, Usage } from "../index.ts";
import type { SseEvent } from "../sse.ts";
import { arr, num, rec, str, type Rec } from "../util.ts";
import { chatUsageFromGemini, finishFromGemini, usageFromGemini } from "./response.ts";

type CandidateState = {
	roleSent: boolean;
	toolSeq: number;
};

export function geminiStreamToChat(): StreamTransform<SseEvent, ChatChunk> {
	let done = false;
	let responseId = "";
	let modelName = "";
	let created = 0;
	const usageState: Usage = {
		inputTokens: null,
		outputTokens: null,
		cachedInputTokens: null,
		reasoningTokens: null,
	};
	const candidates = new Map<number, CandidateState>();
	let callSeq = 0;

	const stateFor = (index: number): CandidateState => {
		let state = candidates.get(index);
		if (!state) {
			state = { roleSent: false, toolSeq: 0 };
			candidates.set(index, state);
		}
		return state;
	};

	const harvestUsage = (raw: unknown): void => {
		const u = usageFromGemini(raw);
		if (!u) return;
		usageState.inputTokens = u.inputTokens ?? usageState.inputTokens;
		usageState.outputTokens = u.outputTokens ?? usageState.outputTokens;
		usageState.cachedInputTokens = u.cachedInputTokens ?? usageState.cachedInputTokens;
		usageState.reasoningTokens = u.reasoningTokens ?? usageState.reasoningTokens;
	};

	const chunk = (
		index: number,
		delta: Rec,
		finishReason: string | null,
		withUsage: boolean,
	): ChatChunk => {
		const out: Rec = {
			id: `chatcmpl-${responseId || "gemini"}`,
			object: "chat.completion.chunk",
			created: created || Math.floor(Date.now() / 1000),
			model: modelName || "unknown",
			choices: [{ index, delta, finish_reason: finishReason }],
		};
		if (withUsage) {
			const u = chatUsageFromGemini({ ...usageState });
			if (u) out.usage = u;
		}
		return out as ChatChunk;
	};

	const usageOnlyChunk = (): ChatChunk | null => {
		const u = chatUsageFromGemini({ ...usageState });
		if (!u) return null;
		return {
			id: `chatcmpl-${responseId || "gemini"}`,
			object: "chat.completion.chunk",
			created: created || Math.floor(Date.now() / 1000),
			model: modelName || "unknown",
			choices: [],
			usage: u,
		} as ChatChunk;
	};

	return {
		push(event: SseEvent): ChatChunk[] {
			if (done) return [];
			if (event.data === "[DONE]") {
				done = true;
				return [];
			}
			let data: Rec;
			try {
				data = rec(JSON.parse(event.data));
			} catch {
				return [];
			}
			if (data.error !== undefined) {
				done = true;
				const error = rec(data.error);
				const code = num(error.code);
				return [
					{
						error: {
							message: str(error.message) || "upstream error",
							type: "api_error",
							code: str(error.status) || (code !== null ? String(code) : "UPSTREAM_ERROR"),
						},
					} as ChatChunk,
				];
			}
			if (str(data.responseId) !== "") responseId = str(data.responseId);
			if (str(data.modelVersion) !== "") modelName = str(data.modelVersion);
			const createTime = str(data.createTime);
			if (createTime !== "") {
				const ms = Date.parse(createTime);
				if (!Number.isNaN(ms)) created = Math.floor(ms / 1000);
			}
			const hadUsage = data.usageMetadata !== undefined;
			harvestUsage(data.usageMetadata);

			const out: ChatChunk[] = [];
			const candidateList = arr(data.candidates);
			for (const candidateRaw of candidateList) {
				const candidate = rec(candidateRaw);
				const index = num(candidate.index) ?? 0;
				const state = stateFor(index);
				const delta: Rec = {};
				const texts: string[] = [];
				const reasoning: string[] = [];
				const toolCalls: Rec[] = [];
				const images: Rec[] = [];
				for (const partRaw of arr(rec(candidate.content).parts)) {
					const part = rec(partRaw);
					const fc = rec(part.functionCall);
					if (Object.keys(fc).length > 0) {
						const callIndex = state.toolSeq++;
						const args = fc.args;
						const call: Rec = {
							index: callIndex,
							id: str(fc.id) || `call_${str(fc.name)}_${++callSeq}`,
							type: "function",
							function: {
								name: str(fc.name),
								arguments:
									typeof args === "string" ? args : args === undefined ? "" : JSON.stringify(args),
							},
						};
						const signature = str(part.thoughtSignature ?? part.thought_signature);
						if (signature !== "") {
							call.extra_content = { google: { thought_signature: signature } };
						}
						toolCalls.push(call);
						continue;
					}
					const inline = rec(part.inlineData ?? part.inline_data);
					if (Object.keys(inline).length > 0 && part.thought !== true) {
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
				const hasDelta =
					texts.length > 0 ||
					reasoning.length > 0 ||
					toolCalls.length > 0 ||
					images.length > 0;
				const finishReasonRaw = str(candidate.finishReason);
				const finishReason =
					finishReasonRaw === ""
						? null
						: finishFromGemini(finishReasonRaw, false);
				if (!hasDelta && finishReason === null) {
					if (hadUsage) {
						const usageChunk = usageOnlyChunk();
						if (usageChunk) out.push(usageChunk);
					}
					continue;
				}
				if (!state.roleSent) {
					state.roleSent = true;
					delta.role = "assistant";
				}
				if (texts.length > 0) delta.content = texts.join("");
				if (reasoning.length > 0) delta.reasoning_content = reasoning.join("");
				if (toolCalls.length > 0) delta.tool_calls = toolCalls;
				if (images.length > 0) delta.images = images;
				out.push(chunk(index, delta, finishReason, finishReason !== null));
			}
			if (candidateList.length === 0 && hadUsage) {
				const usageChunk = usageOnlyChunk();
				if (usageChunk) out.push(usageChunk);
			}
			return out;
		},
		end(): ChatChunk[] {
			return [];
		},
	};
}
