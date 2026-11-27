// Ported from cliproxy/internal/translator/common/gemini_claude_carrier.go,
// internal/translator/common/gemini.go, internal/translator/gemini/common/{parts,safety}.go,
// internal/translator/common/vertex_partial_args.go (simplified) and
// internal/util/gemini_schema.go (subset) @ 47f18e4.

import { isRecord, parseBody, stringifyGo } from "../shared/json.ts";
import { compatibleSignatureForProviderBlock, signaturePayloadWithoutProviderPrefix, type SignatureBlockKind } from "../signature/compat.ts";
import { isGeminiThoughtSignatureBypass } from "../signature/validators.ts";

const g = (v: unknown, path: string): unknown => {
	let cur: unknown = v;
	for (const seg of path.split(".")) {
		if (!isRecord(cur)) return undefined;
		cur = cur[seg];
	}
	return cur;
};

// ---------- carrier signatures ----------

export const GEMINI_CLAUDE_CARRIER_PREFIX = "cpa-gemini-carrier-v1:";
const CARRIER_NEXT = "next";
const CARRIER_PREVIOUS = "previous";
const CARRIER_STANDALONE = "standalone";
const CARRIER_TEXT = "text";
const CARRIER_FUNCTION = "function";
const CARRIER_ANY = "any";
const MAX_GEMINI_THOUGHT_SIGNATURE_LEN = 32 * 1024 * 1024;

export function encodeGeminiClaudeCarrierSignature(rawSignature: string, direction: string, targetKind: string): string {
	const raw = rawSignature.trim();
	if (raw === "") return "";
	return GEMINI_CLAUDE_CARRIER_PREFIX + direction + ":" + targetKind + ":" + Buffer.from(raw, "utf8").toString("base64url");
}

export interface DecodedCarrier {
	signature: string;
	direction: string;
	targetKind: string;
	marked: boolean;
	ok: boolean;
}

export function decodeGeminiClaudeCarrierSignature(rawSignature: string): DecodedCarrier {
	const raw = rawSignature.trim();
	if (!raw.startsWith(GEMINI_CLAUDE_CARRIER_PREFIX)) {
		return { signature: raw, direction: "", targetKind: "", marked: false, ok: true };
	}
	if (raw.length > Math.floor((MAX_GEMINI_THOUGHT_SIGNATURE_LEN * 4) / 3) + 1024) {
		return { signature: "", direction: "", targetKind: "", marked: true, ok: false };
	}
	const fields = raw.slice(GEMINI_CLAUDE_CARRIER_PREFIX.length).split(":");
	if (fields.length !== 3) return { signature: "", direction: "", targetKind: "", marked: true, ok: false };
	const [direction, targetKind, b64] = fields as [string, string, string];
	if (![CARRIER_NEXT, CARRIER_PREVIOUS, CARRIER_STANDALONE].includes(direction)) {
		return { signature: "", direction: "", targetKind: "", marked: true, ok: false };
	}
	if (![CARRIER_TEXT, CARRIER_FUNCTION, CARRIER_ANY].includes(targetKind)) {
		return { signature: "", direction: "", targetKind: "", marked: true, ok: false };
	}
	let decoded: string;
	try {
		decoded = Buffer.from(b64, "base64url").toString("utf8");
	} catch {
		return { signature: "", direction: "", targetKind: "", marked: true, ok: false };
	}
	if (decoded === "" || decoded.startsWith(GEMINI_CLAUDE_CARRIER_PREFIX)) {
		return { signature: "", direction: "", targetKind: "", marked: true, ok: false };
	}
	const blockKind: SignatureBlockKind = targetKind === CARRIER_FUNCTION ? "gemini_function_call" : "gemini_model_part";
	const normalized = compatibleSignatureForProviderBlock("gemini", decoded, blockKind);
	if (!normalized.ok || isGeminiThoughtSignatureBypass(signaturePayloadWithoutProviderPrefix(normalized.signature))) {
		return { signature: "", direction: "", targetKind: "", marked: true, ok: false };
	}
	return { signature: normalized.signature, direction, targetKind, marked: true, ok: true };
}

// geminiClaudeCarrierSignatures binds assistant signature carriers to native parts.
export function geminiClaudeCarrierSignatures(blocks: unknown[]): Map<number, string> {
	const kinds: string[] = new Array(blocks.length).fill("");
	const transparent: boolean[] = new Array(blocks.length).fill(false);
	const previous: number[] = new Array(blocks.length).fill(0);
	const next: number[] = new Array(blocks.length).fill(0);
	blocks.forEach((block, i) => {
		if (!isRecord(block)) return;
		switch (block.type) {
			case "text":
				if (block.text !== "") kinds[i] = CARRIER_TEXT;
				else transparent[i] = true;
				break;
			case "tool_use":
				if (isRecord(block.input)) kinds[i] = CARRIER_FUNCTION;
				break;
			case "thinking":
				if (block.thinking !== "") kinds[i] = CARRIER_TEXT;
				else transparent[i] = true;
				break;
		}
	});
	let adjacent = -1;
	for (let i = 0; i < blocks.length; i++) {
		previous[i] = adjacent;
		if (kinds[i] !== "") adjacent = i;
		else if (!transparent[i]) adjacent = -1;
	}
	adjacent = -1;
	for (let i = blocks.length - 1; i >= 0; i--) {
		next[i] = adjacent;
		if (kinds[i] !== "") adjacent = i;
		else if (!transparent[i]) adjacent = -1;
	}

	const signatures = new Map<number, string>();
	const sources = new Map<number, number>();
	blocks.forEach((block, i) => {
		if (!isRecord(block) || block.type !== "thinking" || block.thinking !== "") return;
		const decoded = decodeGeminiClaudeCarrierSignature(typeof block.signature === "string" ? block.signature : "");
		if (!decoded.ok || decoded.signature === "") return;
		let target = next[i]!;
		if (decoded.marked) {
			if (decoded.direction === CARRIER_PREVIOUS) target = previous[i]!;
			else if (decoded.direction === CARRIER_STANDALONE) target = i;
			if (target < 0 || (target !== i && decoded.targetKind !== CARRIER_ANY && decoded.targetKind !== kinds[target])) return;
		} else {
			if (target < 0) target = previous[i]!;
			if (target < 0) target = i;
		}
		const blockKind: SignatureBlockKind = kinds[target] === CARRIER_FUNCTION ? "gemini_function_call" : "gemini_model_part";
		const normalized = compatibleSignatureForProviderBlock("gemini", decoded.signature, blockKind);
		if (!normalized.ok || isGeminiThoughtSignatureBypass(normalized.signature)) return;
		let signature = normalized.signature;
		const targetBlockRaw = blocks[target];
		if (target !== i && isRecord(targetBlockRaw) && targetBlockRaw.type === "thinking") {
			const targetBlock = targetBlockRaw;
			const ownSig = compatibleSignatureForProviderBlock(
				"gemini",
				typeof targetBlock.signature === "string" ? targetBlock.signature : "",
				"gemini_model_part",
			);
			if (ownSig.ok && !isGeminiThoughtSignatureBypass(ownSig.signature)) target = i;
		}
		const oldSource = sources.get(target);
		if (oldSource !== undefined && signatures.get(target) !== signature) {
			signatures.set(oldSource, signatures.get(target)!);
		}
		signatures.set(target, signature);
		sources.set(target, i);
	});
	return signatures;
}

// ---------- gemini content helpers ----------

const SUPPORTED_PART_FIELDS = new Set([
	"text", "functionCall", "function_call", "functionResponse", "function_response",
	"inlineData", "inline_data", "fileData", "file_data",
	"executableCode", "executable_code", "codeExecutionResult", "code_execution_result",
	"toolCall", "tool_call", "toolResponse", "tool_response",
	"audioTranscription", "audio_transcription",
]);

// hasUnsupportedPartPayload: any payload-bearing field outside supportedFields marks the part unsupported.
export function hasUnsupportedPartPayload(part: unknown, supportedFields: string[]): boolean {
	if (!isRecord(part)) return false;
	const supported = new Set(supportedFields);
	for (const key of Object.keys(part)) {
		if (!SUPPORTED_PART_FIELDS.has(key)) continue;
		if (supported.has(key)) continue;
		return true;
	}
	return false;
}

export function mergeAdjacentGeminiContents(contents: unknown[]): unknown[] {
	if (contents.length <= 1) return contents;
	const merged: unknown[] = [];
	for (const content of contents) {
		if (content === undefined || content === null) continue;
		const role = asStr(g(content, "role"));
		const parts = g(content, "parts");
		if (!Array.isArray(parts) || parts.length === 0) continue;
		if (merged.length > 0) {
			const last = merged[merged.length - 1];
			const lastRole = asStr(g(last, "role"));
			if (lastRole === "user" && role === "user" && isRecord(last)) {
				const lastParts = g(last, "parts");
				if (Array.isArray(lastParts)) {
					(last as Record<string, unknown>).parts = reorderGeminiUserParts([...lastParts, ...parts]);
					continue;
				}
			}
		}
		merged.push(content);
	}
	return merged;
}

export function reorderGeminiUserParts(parts: unknown[]): unknown[] {
	let hasFR = false;
	let hasTrailingText = false;
	for (const p of parts) {
		const isFR = isRecord(p) && ("functionResponse" in p || "function_response" in p);
		if (isFR) hasFR = true;
		else if (hasFR && isRecord(p) && "text" in p) {
			hasTrailingText = true;
			break;
		}
	}
	if (!hasFR || !hasTrailingText) return parts;
	const promptParts: unknown[] = [];
	const toolParts: unknown[] = [];
	for (const p of parts) {
		if (isRecord(p) && "text" in p) promptParts.push(p);
		else toolParts.push(p);
	}
	return [...promptParts, ...toolParts];
}

export function geminiPartsHaveFunctionCall(parts: unknown): boolean {
	if (!Array.isArray(parts)) return false;
	return parts.some((p) => isRecord(p) && ("functionCall" in p || "function_call" in p));
}

export function geminiPartsHaveFunctionResponse(parts: unknown): boolean {
	if (!Array.isArray(parts)) return false;
	return parts.some((p) => isRecord(p) && ("functionResponse" in p || "function_response" in p));
}

export function geminiPartFunctionCall(part: unknown): unknown {
	if (!isRecord(part)) return undefined;
	return part.functionCall ?? part.function_call;
}

export function geminiPartFunctionResponse(part: unknown): unknown {
	if (!isRecord(part)) return undefined;
	return part.functionResponse ?? part.function_response;
}

export const DEFAULT_SAFETY_SETTINGS: Record<string, string>[] = [
	{ category: "HARM_CATEGORY_HARASSMENT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "OFF" },
	{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "OFF" },
	{ category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_NONE" },
];

export function attachDefaultSafetySettings(doc: Record<string, unknown>, path: string): void {
	const segs = path.split(".");
	let cur: Record<string, unknown> = doc;
	for (let i = 0; i < segs.length - 1; i++) {
		const next = cur[segs[i]!];
		if (!isRecord(next)) {
			cur[segs[i]!] = {};
			cur = cur[segs[i]!] as Record<string, unknown>;
		} else {
			cur = next;
		}
	}
	const last = segs[segs.length - 1]!;
	if (cur[last] === undefined) cur[last] = DEFAULT_SAFETY_SETTINGS.map((s) => ({ ...s }));
}

// SetGeminiFunctionResponseRawDoc: writes result raw JSON under path.
export function setGeminiFunctionResponseRaw(doc: Record<string, unknown>, path: string, rawJSON: string): void {
	const trimmed = rawJSON.trim();
	const segs = path.split(".");
	let cur: Record<string, unknown> = doc;
	for (let i = 0; i < segs.length - 1; i++) {
		const next = cur[segs[i]!];
		if (!isRecord(next)) {
			cur[segs[i]!] = {};
			cur = cur[segs[i]!] as Record<string, unknown>;
		} else {
			cur = next;
		}
	}
	const last = segs[segs.length - 1]!;
	if (trimmed === "") {
		cur[last] = "";
		return;
	}
	const parsed = parseBody(trimmed);
	if (parsed !== undefined) cur[last] = parsed;
	else cur[last] = trimmed;
}

function asStr(v: unknown): string {
	return typeof v === "string" ? v : "";
}


export * from "./vertex.ts";
