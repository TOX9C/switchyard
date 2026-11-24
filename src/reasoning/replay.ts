import { createHash } from "node:crypto";
import type { ClientProtocol, UpstreamProtocol } from "../domain/types.ts";
import type { ChatRequest } from "../protocols/index.ts";
import { stableSessionId } from "../protocols/gemini.ts";
import { arr, rec, str, type Rec } from "../protocols/util.ts";
import type { ReasoningCache } from "./cache.ts";

// Provider/model contract copied verbatim from OmniRoute
// open-sse/services/reasoningCache.ts:32-70 (REASONING_REPLAY_PROVIDERS and
// REASONING_REPLAY_MODEL_PATTERNS) with the deepseek reasoner/r1 inverse
// guard from requiresReasoningReplay at reasoningCache.ts:113-116.
const REASONING_REPLAY_PROVIDERS = new Set([
	"deepseek",
	"opencode-go",
	"siliconflow",
	"nebius",
	"deepinfra",
	"sambanova",
	"fireworks",
	"together",
	"kimi-coding",
	"kimi-coding-apikey",
	"xiaomi-mimo",
	"command-code",
]);

const REASONING_REPLAY_MODEL_PATTERNS = [
	/deepseek-r1/i,
	/deepseek-reasoner/i,
	/deepseek-chat/i,
	/deepseek[-/]v4(?:[-.]\d+)?[-.](flash|pro)(-free)?/i,
	/zen\/deepseek-v4/i,
	/kimi[-/]k\d/i,
	/qwq/i,
	/qwen.*think/i,
	/glm.*think/i,
	/^mimo[-.]?v\d/i,
];

export function requiresChatReasoningReplay(providerId: string, model: string): boolean {
	const normalizedProvider = providerId.trim().toLowerCase();
	const normalizedModel = model.trim();
	if (/deepseek-reasoner/i.test(normalizedModel) || /deepseek-r1/i.test(normalizedModel)) {
		return false;
	}
	if (REASONING_REPLAY_PROVIDERS.has(normalizedProvider)) return true;
	return REASONING_REPLAY_MODEL_PATTERNS.some((p) => p.test(normalizedModel));
}

export type ReplayModes = {
	// reasoning_content/reasoning_signature on tool-call turns (chat rule + claude thinking)
	toolCalls: boolean;
	// reasoning_content/reasoning_signature on plain assistant turns (chat rule only)
	plainTurns: boolean;
	// gemini/antigravity thought signatures on function calls
	signatures: boolean;
	// emit the signature-bypass sentinel on a miss (antigravity only)
	sentinel: boolean;
};

export type ReasoningReplayContext = {
	cache: ReasoningCache;
	scope: string;
	modes: ReplayModes;
};

const NO_REPLAY: ReplayModes = {
	toolCalls: false,
	plainTurns: false,
	signatures: false,
	sentinel: false,
};

export function planForRoute(route: {
	providerId: string;
	model: string;
	clientProtocol: ClientProtocol;
	upstreamProtocol: UpstreamProtocol;
}): ReplayModes {
	// Anthropic-to-Anthropic is a raw passthrough; thinking blocks already ride
	// inside the client body and must not be touched.
	if (route.clientProtocol === "anthropic" && route.upstreamProtocol === "anthropic") {
		return NO_REPLAY;
	}
	const chat = requiresChatReasoningReplay(route.providerId, route.model);
	const signatures =
		route.upstreamProtocol === "gemini" || route.upstreamProtocol === "antigravity";
	return {
		toolCalls: chat || route.upstreamProtocol === "anthropic",
		plainTurns: chat,
		signatures,
		sentinel: route.upstreamProtocol === "antigravity",
	};
}

export function modesActive(modes: ReplayModes): boolean {
	return modes.toolCalls || modes.plainTurns || modes.signatures;
}

// Scope binds replay entries to one connection + one stable session
// (OmniRoute scopes by API key id + session key; connectionKey replaces the
// API key id and stableSessionId replaces the session key).
export function reasoningScope(connectionKey: string, chat: ChatRequest): string {
	return createHash("sha256")
		.update(`${connectionKey}\n${stableSessionId(chat)}`)
		.digest("hex");
}

// Antigravity accepts this sentinel in place of a real thoughtSignature so
// signature-less historical function calls do not 400. Ported from OmniRoute
// open-sse/translator/request/openai-to-gemini.ts:578-586 and
// reference-cliproxyapi internal/cache/antigravity_reasoning_replay_cache.go.
const SIGNATURE_SENTINEL = "skip_thought_signature_validator";

function thoughtSignatureOf(toolCall: Rec): string {
	for (const path of [
		"extra_content.google.thought_signature",
		"function.extra_content.google.thought_signature",
		"thoughtSignature",
		"thought_signature",
	]) {
		let value: unknown = toolCall;
		for (const key of path.split(".")) value = rec(value)[key];
		if (typeof value === "string" && value !== "") return value;
	}
	return "";
}

function withThoughtSignature(toolCall: Rec, signature: string): Rec {
	const extra = rec(toolCall.extra_content);
	const google = rec(extra.google);
	return {
		...toolCall,
		extra_content: { ...extra, google: { ...google, thought_signature: signature } },
	};
}

// ── turn-key normalization (port of OmniRoute reasoningCache.ts:248-343) ──
// The digest covers the normalized transcript prefix so a plain assistant
// turn can be found again when the client echoes it back without reasoning.

const STRIPPED_KEYS = new Set(["reasoning", "reasoning_content", "reasoning_signature"]);

function stableValue(v: unknown): unknown {
	if (Array.isArray(v)) return v.map(stableValue);
	if (typeof v === "object" && v !== null) {
		const out: Rec = {};
		for (const [k, val] of Object.entries(v as Rec)) {
			if (STRIPPED_KEYS.has(k)) continue;
			const s = stableValue(val);
			if (s !== undefined) out[k] = s;
		}
		return Object.keys(out).length > 0 ? out : undefined;
	}
	return v;
}

function canonicalizeContent(content: unknown): unknown {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return content;
	const texts: string[] = [];
	for (const partRaw of content) {
		const p = rec(partRaw);
		const type = str(p.type);
		if (type === "text" || type === "input_text" || type === "output_text") {
			texts.push(str(p.text));
		}
	}
	return texts.length > 0 ? texts.join("") : stableValue(content);
}

function canonicalizeHistoryMessage(m: Rec): Rec | null {
	const role = str(m.role);
	if (role !== "user" && role !== "assistant" && role !== "tool" && role !== "system") {
		return null;
	}
	const out: Rec = { role };
	const name = str(m.name);
	if (name !== "") out.name = name;
	out.content = canonicalizeContent(m.content);
	const toolCalls = arr(m.tool_calls)
		.map((tcRaw) => {
			const tc = rec(tcRaw);
			const fn = rec(tc.function);
			return {
				type: str(tc.type) || "function",
				function: { name: str(fn.name), arguments: str(fn.arguments) },
			};
		})
		.filter((tc) => tc.function.name !== "");
	if (toolCalls.length > 0) out.tool_calls = toolCalls;
	const toolCallId = str(m.tool_call_id);
	if (toolCallId !== "") out.tool_call_id = toolCallId;
	return out;
}

function transcriptDigest(messages: unknown[]): string {
	const normalized = messages
		.map((mRaw) => canonicalizeHistoryMessage(rec(mRaw)))
		.filter((m): m is Rec => m !== null);
	return createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

// ── capture ──

export function captureFromChat(
	cache: ReasoningCache,
	scope: string,
	assistant: unknown,
	transcriptBefore: unknown,
	modes: ReplayModes,
): void {
	const a = rec(assistant);
	const role = str(a.role);
	if (role !== "" && role !== "assistant") return;

	if (modes.signatures) {
		for (const tcRaw of arr(a.tool_calls)) {
			const tc = rec(tcRaw);
			const id = str(tc.id);
			const signature = thoughtSignatureOf(tc);
			if (id !== "" && signature !== "") {
				cache.put(`sig:${scope}:${id}`, { thoughtSignature: signature });
			}
		}
	}

	const fields: Rec = {};
	const reasoning = str(a.reasoning_content);
	if (reasoning !== "") fields.reasoning_content = reasoning;
	const signature = str(a.reasoning_signature);
	if (signature !== "") fields.reasoning_signature = signature;
	if (Object.keys(fields).length === 0) return;

	const toolCallIds = arr(a.tool_calls)
		.map((tcRaw) => str(rec(tcRaw).id))
		.filter((id) => id !== "");
	if (toolCallIds.length > 0) {
		if (!modes.toolCalls) return;
		for (const id of toolCallIds) {
			cache.put(`tc:${scope}:${id}`, { ...fields });
		}
		return;
	}
	if (!modes.plainTurns) return;
	const before = arr(transcriptBefore);
	if (before.length === 0) return;
	cache.put(`turn:${scope}:${transcriptDigest([...before, a])}`, { ...fields });
}

// ── replay ──

function cachedReasoningFields(
	cache: ReasoningCache,
	scope: string,
	messages: unknown[],
	index: number,
	m: Rec,
	modes: ReplayModes,
): Rec | null {
	const toolCalls = arr(m.tool_calls);
	if (toolCalls.length > 0) {
		if (modes.toolCalls) {
			for (const tcRaw of toolCalls) {
				const id = str(rec(tcRaw).id);
				if (id === "") continue;
				const entry = rec(cache.get(`tc:${scope}:${id}`));
				if (Object.keys(entry).length > 0) return entry;
			}
		}
		return null;
	}
	if (!modes.plainTurns) return null;
	const entry = rec(cache.get(`turn:${scope}:${transcriptDigest(messages.slice(0, index + 1))}`));
	return Object.keys(entry).length > 0 ? entry : null;
}

export function replayIntoChat(
	cache: ReasoningCache,
	scope: string,
	chat: ChatRequest,
	modes: ReplayModes,
): ChatRequest {
	const messages = arr(chat.messages);
	const out = messages.map((msgRaw, index) => {
		const m = rec(msgRaw);
		if (str(m.role) !== "assistant") return msgRaw;

		let next: Rec | null = null;
		const ensure = (): Rec => (next ??= { ...m });

		if (modes.toolCalls || modes.plainTurns) {
			const hasReasoning = str(m.reasoning_content) !== "";
			const hasSignature = str(m.reasoning_signature) !== "";
			if (!hasReasoning || !hasSignature) {
				const entry = cachedReasoningFields(cache, scope, messages, index, m, modes);
				if (entry !== null) {
					if (!hasReasoning) {
						const reasoning = str(entry.reasoning_content);
						if (reasoning !== "") ensure().reasoning_content = reasoning;
					}
					if (!hasSignature) {
						const sig = str(entry.reasoning_signature);
						if (sig !== "") ensure().reasoning_signature = sig;
					}
				}
			}
		}

		if (modes.signatures) {
			const toolCalls = arr(m.tool_calls);
			let newToolCalls: unknown[] | null = null;
			toolCalls.forEach((tcRaw, ti) => {
				const tc = rec(tcRaw);
				if (thoughtSignatureOf(tc) !== "") return;
				const id = str(tc.id);
				let signature = "";
				if (id !== "") signature = str(rec(cache.get(`sig:${scope}:${id}`)).thoughtSignature);
				if (signature === "" && modes.sentinel) signature = SIGNATURE_SENTINEL;
				if (signature === "") return;
				newToolCalls ??= [...toolCalls];
				newToolCalls[ti] = withThoughtSignature(tc, signature);
			});
			if (newToolCalls !== null) ensure().tool_calls = newToolCalls;
		}

		return next ?? msgRaw;
	});
	return { ...chat, messages: out };
}
