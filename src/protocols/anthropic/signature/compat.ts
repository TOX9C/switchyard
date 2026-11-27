// Ported from cliproxy/internal/signature/{provider_compatibility,gemini_sanitize,claude_messages_sanitize}.go
// and cliproxy/internal/thinking/text.go @ 47f18e4
// Signature provider detection, cross-provider replay decisions, the Gemini
// bypass sentinel policy, Codex commentary marker restoration, and thinking
// text extraction.

import { isRecord } from "../shared/json.ts";
import {
	GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR,
	inspectGeminiThoughtSignature,
	isGeminiThoughtSignatureBypass,
	isValidClaudeCaisSignature,
	isValidClaudeThinkingSignatureStrict,
	isValidGPTReasoningSignature,
	isValidKimiThinkingSignature,
	isValidMetaReasoningSignature,
} from "./validators.ts";

export type SignatureProvider =
	| "unknown"
	| "claude"
	| "gemini"
	| "gemini_bypass"
	| "gpt"
	| "kimi"
	| "grok"
	| "swe"
	| "meta";

export type SignatureBlockKind =
	| "unknown"
	| "claude_thinking"
	| "gemini_model_part"
	| "gemini_function_call"
	| "gpt_reasoning";

export type SignatureCompatibilityAction =
	| "preserve"
	| "drop_block"
	| "drop_signature"
	| "replace_with_gemini_bypass"
	| "no_compatible_replacement";

export interface SignatureCompatibilityDecision {
	targetProvider: SignatureProvider;
	detectedProvider: SignatureProvider;
	blockKind: SignatureBlockKind;
	compatible: boolean;
	action: SignatureCompatibilityAction;
	replacementSignature: string;
	normalizedSignature: string;
	reason: string;
}

export const SIGNATURE_PROVIDER_CLAUDE: SignatureProvider = "claude";
export const SIGNATURE_PROVIDER_GEMINI: SignatureProvider = "gemini";
export const SIGNATURE_PROVIDER_GPT: SignatureProvider = "gpt";

const SELF_DESCRIBING_FIRST_CHARS = "ACEQRg";

function maybeSelfDescribingEnvelope(raw: string): boolean {
	return raw !== "" && SELF_DESCRIBING_FIRST_CHARS.includes(raw[0]!);
}

export function signatureProviderFromCachePrefix(prefix: string): SignatureProvider {
	switch (prefix.trim().toLowerCase()) {
		case "claude":
		case "anthropic":
		case "cais":
		case "claude-cais":
		case "claude_cais":
		case "ccmax":
		case "claude-code-max":
		case "claude_code_max":
			return "claude";
		case "gemini":
		case "google":
			return "gemini";
		case "openai":
		case "gpt":
		case "codex":
			return "gpt";
		case "swe":
		case "sealed":
			return "swe";
		default:
			return "unknown";
	}
}

export function splitSignatureProviderPrefix(raw: string): { provider: SignatureProvider; unprefixed: string; ok: boolean } {
	const idx = raw.trim().indexOf("#");
	if (idx < 0) return { provider: "unknown", unprefixed: raw, ok: false };
	const provider = signatureProviderFromCachePrefix(raw.trim().slice(0, idx));
	if (provider === "unknown") return { provider: "unknown", unprefixed: raw, ok: false };
	return { provider, unprefixed: raw.trim().slice(idx + 1).trim(), ok: true };
}

export function signaturePayloadWithoutProviderPrefix(raw: string): string {
	const split = splitSignatureProviderPrefix(raw);
	return split.ok ? split.unprefixed : raw.trim();
}

function isRecognizedGeminiProviderSignature(raw: string, _blockKind: SignatureBlockKind): boolean {
	if (isValidClaudeCaisSignature(raw)) return false;
	return inspectGeminiThoughtSignature(raw, { requireKnownEnvelope: true }) !== null;
}

export function detectSignatureProviderForBlock(rawSignature: string, blockKind: SignatureBlockKind): SignatureProvider {
	const sig = rawSignature.trim();
	if (sig === "") return "unknown";

	const prefixed = splitSignatureProviderPrefix(sig);
	if (prefixed.ok) {
		if (prefixed.unprefixed.includes("#")) return "unknown";
		switch (prefixed.provider) {
			case "gemini":
				if (isGeminiThoughtSignatureBypass(prefixed.unprefixed)) return "gemini_bypass";
				if (isRecognizedGeminiProviderSignature(prefixed.unprefixed, blockKind)) return "gemini";
				break;
			case "claude":
				if (isValidClaudeThinkingSignatureStrict(prefixed.unprefixed) || isValidClaudeCaisSignature(prefixed.unprefixed)) {
					return "claude";
				}
				break;
			case "gpt":
				if (isValidGPTReasoningSignature(prefixed.unprefixed)) return "gpt";
				break;
			case "swe":
				if (prefixed.unprefixed.startsWith("sealed.v1.")) return "swe";
				break;
		}
		return "unknown";
	}
	if (sig.includes("#")) return "unknown";
	if (isGeminiThoughtSignatureBypass(sig)) return "gemini_bypass";
	if (sig.startsWith("sealed.v1.")) return "swe";

	if (maybeSelfDescribingEnvelope(sig)) {
		if (isValidGPTReasoningSignature(sig)) return "gpt";
		if (isValidMetaReasoningSignature(sig)) return "meta";
		if (isValidClaudeCaisSignature(sig)) return "claude";
		if (isValidClaudeThinkingSignatureStrict(sig)) return "claude";
		if (isRecognizedGeminiProviderSignature(sig, blockKind)) return "gemini";
	}
	if (isValidKimiThinkingSignature(sig)) return "kimi";
	return "unknown";
}

function normalizeSignatureTargetProvider(provider: SignatureProvider): SignatureProvider {
	return provider === "gemini_bypass" ? "gemini" : provider;
}

function signatureProviderMatchesTarget(target: SignatureProvider, detected: SignatureProvider): boolean {
	switch (target) {
		case "gemini":
			return detected === "gemini" || detected === "gemini_bypass";
		case "claude":
			return detected === "claude";
		case "gpt":
			return detected === "gpt";
		case "swe":
			return detected === "swe";
		case "meta":
			return detected === "meta";
		case "kimi":
			return detected === "kimi";
		default:
			return false;
	}
}

function normalizeCompatibleSignatureForProvider(target: SignatureProvider, rawSignature: string, blockKind: SignatureBlockKind): string {
	const payload = signaturePayloadWithoutProviderPrefix(rawSignature);
	switch (normalizeSignatureTargetProvider(target)) {
		case "claude": {
			// Claude-native replay needs provider-native normalization; only the
			// detection decision is used by the anthropic translators, which never
			// target claude, so this branch is unreachable in practice.
			return "";
		}
		case "gemini":
			if (isGeminiThoughtSignatureBypass(payload)) return payload;
			if (isRecognizedGeminiProviderSignature(payload, blockKind)) return payload;
			return "";
		case "gpt":
			return isValidGPTReasoningSignature(payload) ? payload : "";
		case "swe":
			return payload.startsWith("sealed.v1.") ? payload : "";
		case "meta":
			return isValidMetaReasoningSignature(payload) ? payload : "";
		case "kimi":
			return isValidKimiThinkingSignature(payload) ? payload : "";
		default:
			return "";
	}
}

export function decideSignatureCompatibility(
	targetProvider: SignatureProvider,
	rawSignature: string,
	blockKind: SignatureBlockKind | "",
): SignatureCompatibilityDecision {
	const target = normalizeSignatureTargetProvider(targetProvider);
	const kind: SignatureBlockKind = blockKind === "" ? "unknown" : blockKind;
	const detected = detectSignatureProviderForBlock(rawSignature, kind);
	const decision: SignatureCompatibilityDecision = {
		targetProvider: target,
		detectedProvider: detected,
		blockKind: kind,
		compatible: false,
		action: "no_compatible_replacement",
		replacementSignature: "",
		normalizedSignature: "",
		reason: "",
	};

	// Antigravity CAQS wrappers must not replay on native Claude targets.
	if (target === "claude" && detected === "claude" && signaturePayloadWithoutProviderPrefix(rawSignature).startsWith("Q")) {
		decision.action = "drop_block";
		decision.reason = "Antigravity CAQS wrapper requires Antigravity replay";
		return decision;
	}

	if (signatureProviderMatchesTarget(target, detected)) {
		const normalized = normalizeCompatibleSignatureForProvider(target, rawSignature, kind);
		if (normalized !== "") {
			decision.compatible = true;
			decision.action = "preserve";
			decision.normalizedSignature = normalized;
			decision.reason = "signature provider matches target provider";
			return decision;
		}
	}

	switch (target) {
		case "gemini":
			if (kind === "gemini_function_call" || kind === "gemini_model_part" || kind === "unknown") {
				decision.action = "replace_with_gemini_bypass";
				decision.replacementSignature = GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR;
				decision.reason = "missing or incompatible signature";
			} else {
				decision.action = "drop_block";
				decision.reason = "signature is not compatible with Gemini and this block is not a bypass-safe Gemini model part";
			}
			break;
		case "claude":
			decision.action = "drop_block";
			decision.reason = "Claude has no cross-provider bypass sentinel for thinking blocks";
			break;
		case "gpt":
			decision.action = "drop_block";
			decision.reason = "GPT reasoning encrypted_content cannot be synthesized from another provider signature";
			break;
		case "swe":
			decision.action = "drop_block";
			decision.reason = "SWE requires sealed.v1 signature from its own backend";
			break;
		case "meta":
			decision.action = "drop_block";
			decision.reason = "Meta Muse requires its native encrypted_content envelope";
			break;
		case "kimi":
			decision.action = "drop_signature";
			decision.reason = "Kimi does not validate replayed thinking signatures";
			break;
		default:
			decision.action = "no_compatible_replacement";
			decision.reason = "unknown target provider";
	}
	return decision;
}

export function compatibleSignatureForProvider(target: SignatureProvider, rawSignature: string): { signature: string; ok: boolean } {
	return compatibleSignatureForProviderBlock(target, rawSignature, "unknown");
}

export function compatibleSignatureForProviderBlock(
	target: SignatureProvider,
	rawSignature: string,
	blockKind: SignatureBlockKind,
): { signature: string; ok: boolean } {
	const decision = decideSignatureCompatibility(target, rawSignature, blockKind);
	if (!decision.compatible || decision.normalizedSignature === "") return { signature: "", ok: false };
	return { signature: decision.normalizedSignature, ok: true };
}

// GeminiReplaySignatureOrBypass: replay-safe thoughtSignature or the sentinel.
export function geminiReplaySignatureOrBypass(rawSignature: string, blockKind: SignatureBlockKind): string {
	const decision = decideSignatureCompatibility("gemini", rawSignature, blockKind);
	if (decision.compatible && decision.normalizedSignature !== "") return decision.normalizedSignature;
	if (decision.action === "replace_with_gemini_bypass" && decision.replacementSignature !== "") {
		return decision.replacementSignature;
	}
	return GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR;
}

// ---------- Codex commentary markers ----------

export const CODEX_COMMENTARY_SIGNATURE_MARKER = "cpa:commentary:v1";

export function isCodexCommentarySignatureMarker(rawSignature: string): boolean {
	return rawSignature.trim() === CODEX_COMMENTARY_SIGNATURE_MARKER;
}

// Rewrite assistant thinking blocks carrying the internal commentary marker as
// plain text blocks; drop empty ones. Returns count restored.
export function restoreCodexCommentaryMarkers(doc: Record<string, unknown>): number {
	const messages = doc.messages;
	if (!Array.isArray(messages)) return 0;
	let restored = 0;
	const droppedMessages: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i];
		if (!isRecord(message) || !Array.isArray(message.content)) continue;
		const content = message.content;
		const droppedParts: number[] = [];
		for (let j = 0; j < content.length; j++) {
			const part = content[j];
			if (!isRecord(part)) continue;
			if (part.type !== "thinking" || !isCodexCommentarySignatureMarker(typeof part.signature === "string" ? part.signature : "")) {
				continue;
			}
			restored++;
			const thinking = typeof part.thinking === "string" ? part.thinking : "";
			if (thinking !== "") {
				part.type = "text";
				delete part.thinking;
				delete part.signature;
				part.text = thinking;
			} else {
				droppedParts.push(j);
			}
		}
		if (droppedParts.length === 0) continue;
		if (droppedParts.length === content.length) {
			droppedMessages.push(i);
			continue;
		}
		for (let k = droppedParts.length - 1; k >= 0; k--) content.splice(droppedParts[k]!, 1);
	}
	for (let k = droppedMessages.length - 1; k >= 0; k--) messages.splice(droppedMessages[k]!, 1);
	return restored;
}

// ---------- thinking text extraction ----------

export function getThinkingText(part: unknown): string {
	if (!isRecord(part)) return "";
	if (typeof part.text === "string") return part.text;
	const thinking = part.thinking;
	if (typeof thinking === "string") return thinking;
	if (isRecord(thinking)) {
		if (typeof thinking.text === "string") return thinking.text;
		if (typeof thinking.thinking === "string") return thinking.thinking;
	}
	return "";
}
