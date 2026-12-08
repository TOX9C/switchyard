// Ported from CLIProxyAPI internal/translator/gemini/openai/responses @ 47f18e4
import { arr, num, rec, requestEcho, responseBase, str, type Rec } from "./util.ts";
import { buildGeminiFunctionDeclarations, unmapGeminiToolName } from "./gemini-tools.ts";
import type { RawUsage, TranslateContext } from "../types.ts";

export function geminiUsageToResponses(usage: Rec): Rec {
	const prompt = num(usage.promptTokenCount) ?? 0;
	const candidates = num(usage.candidatesTokenCount) ?? 0;
	const thoughts = num(usage.thoughtsTokenCount) ?? 0;
	const total = num(usage.totalTokenCount) ?? prompt + candidates + thoughts;
	const cached = num(usage.cachedContentTokenCount) ?? 0;
	return {
		input_tokens: prompt,
		input_tokens_details: { cached_tokens: cached },
		output_tokens: candidates + thoughts,
		output_tokens_details: { reasoning_tokens: thoughts },
		total_tokens: total,
	};
}

function finishState(reason: string): { event: string; status: string; details?: Rec } {
	const upper = reason.toUpperCase();
	if (upper === "MAX_TOKENS") return { event: "response.incomplete", status: "incomplete", details: { reason: "max_output_tokens" } };
	if (["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "MALFORMED_RESPONSE", "MALFORMED_FUNCTION_CALL"].includes(upper)) {
		return { event: "response.incomplete", status: "incomplete", details: { reason: "content_filter" } };
	}
	return { event: "response.completed", status: "completed" };
}

export function responseFromGemini(body: unknown, ctx: TranslateContext): { body: unknown; usage: RawUsage | null } {
	const gemini = rec(body);
	const candidate = rec(arr(gemini.candidates)[0]);
	const content = rec(candidate.content);
	const clientRequest = rec(ctx.clientRequest);
	const { maps } = buildGeminiFunctionDeclarations(clientRequest);
	const echo = requestEcho(clientRequest);
	const output: Rec[] = [];
	let seq = 0;
	for (const partRaw of arr(content.parts)) {
		const part = rec(partRaw);
		const call = rec(part.functionCall);
		if (Object.keys(call).length > 0) {
			const geminiName = str(call.name);
			const mapped = unmapGeminiToolName(maps, geminiName);
			const args = call.args;
			output.push({
				id: `fc_${++seq}`,
				type: "function_call",
				status: "completed",
				call_id: str(call.id) || `call_${seq}`,
				name: mapped.namespace === "" ? mapped.name : `${mapped.namespace}__${mapped.name}`,
				arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
				...(mapped.custom ? { namespace: mapped.namespace } : {}),
			});
			continue;
		}
		const text = str(part.text);
		if (text === "") continue;
		if (part.thought === true) {
			const item: Rec = {
				id: `rs_${++seq}`,
				type: "reasoning",
				summary: [{ type: "summary_text", text }],
			};
			const signature = str(part.thoughtSignature);
			if (signature !== "") item.encrypted_content = signature;
			output.push(item);
		} else {
			output.push({
				id: `msg_${++seq}`,
				type: "message",
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", text, annotations: [] }],
			});
		}
	}
	const finish = finishState(str(candidate.finishReason));
	const response = responseBase(ctx, finish.status, str(gemini.responseId) || `resp_${Date.now()}`);
	response.model = str(gemini.modelVersion) || ctx.model;
	response.output = output;
	for (const [key, value] of Object.entries(echo)) {
		if (!(key in response)) response[key] = value;
	}
	if (finish.details) response.incomplete_details = finish.details;
	const usageMeta = rec(gemini.usageMetadata ?? gemini.cpaUsageMetadata);
	if (Object.keys(usageMeta).length > 0) response.usage = geminiUsageToResponses(usageMeta);
	const raw: RawUsage | null = Object.keys(usageMeta).length === 0 ? null : { protocol: "gemini", usage: usageMeta };
	return { body: response, usage: raw };
}

