// Ported from cliproxy/internal/translator/codex/openai/chat-completions/codex_openai_response.go @ 47f18e4
// (ConvertCodexResponseToOpenAINonStream and its shared helpers; image
// generation output and the apply_patch envelope dropped).
import { arr, num, rec, str, type Rec } from "../../openai-responses/util.ts";
import type { RawUsage } from "../../types.ts";
import { buildReverseNameMap } from "./tool-names.ts";

export function rawUsage(usage: unknown): RawUsage | null {
	return usage === undefined || usage === null ? null : { protocol: "openai-responses", usage };
}

export function serviceTierOf(response: Rec): string {
	return typeof response.service_tier === "string" ? response.service_tier.trim() : "";
}

// Chat usage from Responses usage; only fields the upstream reported.
export function chatUsage(usage: unknown): Rec | undefined {
	if (usage === undefined) return undefined;
	const u = rec(usage);
	const inputDetails = rec(u.input_tokens_details);
	const outputDetails = rec(u.output_tokens_details);
	const out: Rec = {};
	if ("output_tokens" in u) out.completion_tokens = Math.trunc(num(u.output_tokens) ?? 0);
	if ("total_tokens" in u) out.total_tokens = Math.trunc(num(u.total_tokens) ?? 0);
	if ("input_tokens" in u) out.prompt_tokens = Math.trunc(num(u.input_tokens) ?? 0);
	const promptDetails: Rec = {};
	if ("cached_tokens" in inputDetails) promptDetails.cached_tokens = Math.trunc(num(inputDetails.cached_tokens) ?? 0);
	const cacheWrite = inputDetails.cache_write_tokens;
	if (typeof cacheWrite === "number" && Number.isSafeInteger(cacheWrite) && cacheWrite >= 0) {
		promptDetails.cache_write_tokens = cacheWrite;
		promptDetails.cached_creation_tokens = cacheWrite;
	}
	if (Object.keys(promptDetails).length > 0) out.prompt_tokens_details = promptDetails;
	if ("reasoning_tokens" in outputDetails) {
		out.completion_tokens_details = { reasoning_tokens: Math.trunc(num(outputDetails.reasoning_tokens) ?? 0) };
	}
	return out;
}

export function toolCallArguments(item: Rec): string {
	return item.type === "custom_tool_call" ? str(item.input) : str(item.arguments);
}

export function isToolCallType(type: unknown): boolean {
	return type === "function_call" || type === "custom_tool_call";
}

const runeCount = (text: string): number => [...text].length;

export function messageText(item: Rec): string {
	let text = "";
	for (const part of arr(item.content)) {
		const p = rec(part);
		if (p.type === "output_text") text += str(p.text);
		else if (p.type === "refusal") text += str(p.refusal) || str(p.text);
	}
	return text;
}

function annotationList(value: unknown): unknown[] {
	if (value === undefined) return [];
	return Array.isArray(value) ? value : [value];
}

export function annotationsFromEvent(event: Rec): unknown[] {
	const out: unknown[] = [];
	out.push(...annotationList(event.annotation), ...annotationList(event.annotations));
	out.push(...annotationList(rec(event.part).annotations));
	if ("item" in event) {
		const item = rec(event.item);
		out.push(...annotationList(item.annotations));
		for (const part of arr(item.content)) out.push(...annotationList(rec(part).annotations));
	}
	return out;
}

// url_citation annotations re-based onto the text emitted so far, deduped by
// url+start and by id across the response.
export function urlCitations(annotations: unknown[], runeOffset: number, seen: Set<string>): Rec[] {
	const citations: Rec[] = [];
	for (const raw of annotations) {
		const a = rec(raw);
		if (a.type !== "url_citation") continue;
		const rawStart = Math.trunc(num(a.start_index) ?? 0);
		const start = rawStart + runeOffset;
		const end = Math.trunc(num(a.end_index) ?? 0) + runeOffset;
		if (start < 0 || end < start) continue;
		const url = str(a.url);
		const id = str(a.id);
		const keys = [`${url === "" ? id : url}\u0000${rawStart}`];
		if (id !== "") keys.push(`id\u0000${id}`);
		if (keys.some((key) => seen.has(key))) continue;
		for (const key of keys) seen.add(key);
		citations.push({ type: "url_citation", url, title: str(a.title), start_index: start, end_index: end });
	}
	return citations;
}

export function finishReasonOf(
	kind: "completed" | "incomplete",
	incompleteReason: string,
	hasToolCalls: boolean,
): { finish: string; native: string } {
	if (kind === "completed") {
		const finish = hasToolCalls ? "tool_calls" : "stop";
		return { finish, native: finish };
	}
	switch (incompleteReason) {
		case "max_tokens":
		case "max_output_tokens":
			return { finish: "length", native: incompleteReason };
		case "content_filter":
			return { finish: "content_filter", native: incompleteReason };
		default:
			return { finish: "stop", native: incompleteReason };
	}
}

type Collected = { content: string; reasoning: string; annotations: Rec[]; toolCalls: Rec[] };

function collectOutput(output: unknown[], names: ReadonlyMap<string, string>): Collected {
	const collected: Collected = { content: "", reasoning: "", annotations: [], toolCalls: [] };
	const seen = new Set<string>();
	let runeOffset = 0;
	for (const raw of output) {
		const item = rec(raw);
		if (item.type === "reasoning") {
			for (const s of arr(item.summary)) if (rec(s).type === "summary_text") collected.reasoning += str(rec(s).text);
			for (const c of arr(item.content)) if (rec(c).type === "reasoning_text") collected.reasoning += str(rec(c).text);
		} else if (item.type === "message") {
			for (const rawPart of arr(item.content)) {
				const part = rec(rawPart);
				if (part.type !== "output_text" && part.type !== "refusal") continue;
				const text = part.type === "refusal" ? str(part.refusal) || str(part.text) : str(part.text);
				collected.content += text;
				collected.annotations.push(...urlCitations(annotationList(part.annotations), runeOffset, seen));
				runeOffset += runeCount(text);
			}
		} else if (isToolCallType(item.type)) {
			const name = str(item.name);
			collected.toolCalls.push({
				id: str(item.call_id),
				type: "function",
				function: { name: names.get(name) ?? name, arguments: toolCallArguments(item) },
			});
		}
	}
	return collected;
}

export function responsesToChatCompletion(body: unknown, clientRequest: unknown): Rec {
	const response = rec(body);
	const message: Rec = { role: "assistant", content: null, reasoning_content: null, tool_calls: null };
	const choice: Rec = { index: 0, message, finish_reason: null, native_finish_reason: null };
	const out: Rec = {
		id: str(response.id),
		object: "chat.completion",
		created: typeof response.created_at === "number" ? Math.trunc(response.created_at) : Math.floor(Date.now() / 1000),
		model: "model" in response ? str(response.model) : "model",
		choices: [choice],
	};
	const tier = serviceTierOf(response);
	if (tier !== "") out.service_tier = tier;
	const usage = chatUsage(response.usage);
	if (usage !== undefined) out.usage = usage;

	const collected = collectOutput(arr(response.output), buildReverseNameMap(clientRequest));
	if (collected.content !== "") message.content = collected.content;
	if (collected.reasoning !== "") message.reasoning_content = collected.reasoning;
	if (collected.annotations.length > 0) message.annotations = collected.annotations;
	if (collected.toolCalls.length > 0) message.tool_calls = collected.toolCalls;

	if (response.status === "completed" || response.status === "incomplete") {
		const reason = finishReasonOf(
			response.status,
			str(rec(response.incomplete_details).reason),
			collected.toolCalls.length > 0,
		);
		choice.finish_reason = reason.finish;
		choice.native_finish_reason = reason.native;
	}
	return out;
}
