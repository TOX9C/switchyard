// Ported from cliproxy/internal/translator/codex/claude/codex_claude_response.go @ 47f18e4
// (ConvertCodexResponseToClaudeNonStream and shared helpers; web_search
// server_tool_use / web_search_tool_result blocks dropped).
import { shortenCodexCallId } from "../../codex-call-id.ts";
import type { RawUsage } from "../../types.ts";
import { sanitizeClaudeToolID } from "../shared/claude-tools.ts";
import { isRecord } from "../shared/json.ts";
import { CODEX_COMMENTARY_SIGNATURE_MARKER } from "../signature/compat.ts";
import { buildReverseNameMap } from "./tools.ts";

type Rec = Record<string, unknown>;

const asStr = (v: unknown): string => (typeof v === "string" ? v : "");
const asArr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const asInt = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? Math.trunc(v) : 0);

export function rawUsage(usage: unknown): RawUsage | null {
	return usage === undefined || usage === null ? null : { protocol: "openai-responses", usage };
}

export function claudeToolUseId(callId: string): string {
	return shortenCodexCallId(sanitizeClaudeToolID(callId));
}

// Claude usage: input_tokens excludes cache reads and writes.
export function claudeUsage(usage: unknown): Rec {
	const u = isRecord(usage) ? usage : {};
	const details = isRecord(u.input_tokens_details) ? u.input_tokens_details : {};
	const cached = asInt(details.cached_tokens);
	let cacheWrite = asInt(details.cache_write_tokens);
	if (cacheWrite <= 0) cacheWrite = asInt(details.cache_creation_tokens);
	const deduct = Math.max(0, cached) + Math.max(0, cacheWrite);
	const out: Rec = { input_tokens: Math.max(0, asInt(u.input_tokens) - deduct), output_tokens: asInt(u.output_tokens) };
	if (cached > 0) out.cache_read_input_tokens = cached;
	if (cacheWrite > 0) out.cache_creation_input_tokens = cacheWrite;
	const reasoning = isRecord(u.output_tokens_details) ? u.output_tokens_details.reasoning_tokens : undefined;
	if (typeof reasoning === "number" && reasoning >= 0) {
		const outputTokens = Math.max(0, asInt(u.output_tokens));
		out.output_tokens_details = { thinking_tokens: reasoning >= outputTokens ? outputTokens : Math.trunc(reasoning) };
	}
	return out;
}

function stopSequence(response: Rec): unknown {
	const seq = response.stop_sequence;
	return seq !== undefined && seq !== null && seq !== "" ? seq : undefined;
}

function codexStopReason(response: Rec): string {
	const stop = asStr(response.stop_reason);
	if (stop !== "") return stop === "stop" && stopSequence(response) !== undefined ? "stop_sequence" : stop;
	const incomplete = isRecord(response.incomplete_details) ? asStr(response.incomplete_details.reason) : "";
	if (incomplete !== "") return incomplete;
	return stopSequence(response) !== undefined ? "stop_sequence" : "";
}

export function claudeStopReason(response: Rec, hasToolCall: boolean): string {
	if (hasToolCall) return "tool_use";
	const reason = codexStopReason(response);
	switch (reason) {
		case "max_tokens":
		case "max_output_tokens":
			return "max_tokens";
		case "end_turn":
		case "stop_sequence":
		case "pause_turn":
		case "refusal":
		case "model_context_window_exceeded":
			return reason;
		case "content_filter":
			return "refusal";
		default:
			return "end_turn";
	}
}

export function stopSequenceOf(response: Rec): unknown {
	return stopSequence(response) ?? null;
}

export function reasoningItemText(item: Rec): string {
	const collect = (value: unknown): string => {
		if (!Array.isArray(value)) return typeof value === "string" ? value : value === undefined || value === null ? "" : JSON.stringify(value);
		return value.map((part) => (isRecord(part) && "text" in part ? asStr(part.text) : typeof part === "string" ? part : JSON.stringify(part))).join("");
	};
	const summary = collect(item.summary);
	return summary !== "" ? summary : collect(item.content);
}

export function messageText(item: Rec): string {
	let text = "";
	for (const part of asArr(item.content)) {
		if (!isRecord(part)) continue;
		if (part.type === "output_text") text += asStr(part.text);
		else if (part.type === "refusal") text += asStr(part.refusal) || asStr(part.text);
	}
	return text;
}

// A commentary-phase message is the model's preamble; it relays as thinking
// carrying the commentary marker so it replays as commentary.
function messageBlocks(item: Rec): Rec[] {
	const commentary = item.phase === "commentary";
	const block = (text: string): Rec =>
		commentary
			? { type: "thinking", thinking: text, signature: CODEX_COMMENTARY_SIGNATURE_MARKER }
			: { type: "text", text };
	if (!Array.isArray(item.content)) {
		const text = asStr(item.content);
		return text === "" ? [] : [block(text)];
	}
	const blocks: Rec[] = [];
	for (const part of item.content) {
		if (!isRecord(part) || (part.type !== "output_text" && part.type !== "refusal")) continue;
		const text = part.type === "refusal" ? asStr(part.refusal) || asStr(part.text) : asStr(part.text);
		if (text !== "") blocks.push(block(text));
	}
	return blocks;
}

export function parseToolInput(args: string): unknown {
	try {
		const parsed: unknown = JSON.parse(args);
		return isRecord(parsed) ? parsed : {};
	} catch {
		return {};
	}
}

export function responsesToClaudeMessage(body: unknown, clientRequest: unknown): Rec {
	const response = isRecord(body) ? body : {};
	const names = buildReverseNameMap(clientRequest);
	const content: Rec[] = [];
	let hasToolCall = false;
	for (const raw of asArr(response.output)) {
		if (!isRecord(raw)) continue;
		if (raw.type === "reasoning") {
			const thinking = reasoningItemText(raw);
			const signature = asStr(raw.encrypted_content);
			if (thinking === "" && signature === "") continue;
			content.push(signature === "" ? { type: "thinking", thinking } : { type: "thinking", thinking, signature });
		} else if (raw.type === "message") {
			content.push(...messageBlocks(raw));
		} else if (raw.type === "function_call") {
			hasToolCall = true;
			const name = asStr(raw.name);
			content.push({
				type: "tool_use",
				id: claudeToolUseId(asStr(raw.call_id)),
				name: names.get(name) ?? name,
				input: parseToolInput(asStr(raw.arguments)),
			});
		}
	}
	return {
		id: asStr(response.id),
		type: "message",
		role: "assistant",
		model: asStr(response.model),
		content,
		stop_reason: claudeStopReason(response, hasToolCall),
		stop_sequence: stopSequenceOf(response),
		usage: claudeUsage(response.usage),
	};
}
