// Ported from cliproxy/internal/signature/{gemini_validation,gpt_validation,kimi_validation,meta_validation}.go @ 47f18e4
// Gemini/GPT/Kimi/Meta signature validators, split from validators.ts.

import {
	WIRE_BYTES,
	WIRE_FIXED32,
	WIRE_FIXED64,
	WIRE_VARINT,
	consumeBytesField,
	consumeTag,
	consumeVarint,
	consumeVarintField,
	fieldValueLength,
	walkFields,
	type ProtoField,
} from "../shared/protowire.ts";
import {
	MAX_SIGNATURE_LEN,
	GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR,
	GEMINI_CONTEXT_ENGINEERING_BYPASS,
	STD_B64_CHARS,
	URL_B64_CHARS,
	ALNUM_CHARS,
	b64StdDecode,
	b64StdRawDecode,
	b64UrlDecode,
	firstInvalidChar,
	isValidClaudeCaisSignature,
	isValidClaudeThinkingSignatureStrict,
} from "./validators.ts";

// ---------- Gemini thought signatures ----------

export function isGeminiThoughtSignatureBypass(raw: string): boolean {
	const s = raw.trim();
	return s === GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR || s === GEMINI_CONTEXT_ENGINEERING_BYPASS;
}

export type GeminiEnvelope = "unknown" | "protobuf_field_2" | "bare_tink" | "ascii_uuid";

export interface GeminiSigInfo {
	isBypassSentinel: boolean;
	bypassSentinel: string;
	decodedLen: number;
	envelope: GeminiEnvelope;
	knownEnvelope: boolean;
}

function decodeGeminiThoughtSignature(sig: string): Uint8Array | null {
	if (sig.length > MAX_SIGNATURE_LEN) return null;
	const padded = b64StdDecode(sig);
	if (padded !== null) return padded;
	return b64StdRawDecode(sig);
}

const VERTEX_BARE_TINK_KEY_IDS: readonly (readonly number[])[] = [[0x8f, 0x3d, 0x6b, 0x5f]];

function isGeminiBareTinkEnvelope(decoded: Uint8Array): boolean {
	if (decoded.length < 21 || decoded[0] !== 0x01) return false;
	for (const kid of VERTEX_BARE_TINK_KEY_IDS) {
		if (decoded[1] === kid[0] && decoded[2] === kid[1] && decoded[3] === kid[2] && decoded[4] === kid[3]) return true;
	}
	return false;
}

function isASCIIUUIDBytes(decoded: Uint8Array): boolean {
	if (decoded.length !== 36) return false;
	for (let i = 0; i < 36; i++) {
		const b = decoded[i]!;
		if (i === 8 || i === 13 || i === 18 || i === 23) {
			if (b !== 0x2d) return false;
		} else if (!((b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66) || (b >= 0x41 && b <= 0x46))) {
			return false;
		}
	}
	return true;
}

function isLikelyGeminiOpaquePayload(value: Uint8Array): boolean {
	return value.length > 0 && value[0] === 0x01;
}

function isLikelyGeminiToolInvocationPayload(value: Uint8Array): boolean {
	if (value.length === 0) return false;
	let offset = 0;
	let hasTinkField = false;
	while (offset < value.length) {
		const tag = consumeTag(value, offset);
		if (tag === null) return false;
		offset += tag.n;
		const vlen = fieldValueLength(value, offset, tag.num, tag.typ);
		if (vlen === null) return false;
		switch (tag.typ) {
			case WIRE_VARINT:
			case WIRE_FIXED32:
			case WIRE_FIXED64:
				offset += vlen;
				break;
			case WIRE_BYTES: {
				const inner = consumeBytesField(value.subarray(offset, offset + vlen));
				offset += vlen;
				if (inner !== null && isLikelyGeminiOpaquePayload(inner)) hasTinkField = true;
				break;
			}
			default:
				return false;
		}
	}
	return hasTinkField && offset === value.length;
}

function consumeField2Value(decoded: Uint8Array): Uint8Array | null {
	const tag = consumeTag(decoded, 0);
	if (tag === null || tag.num !== 2 || tag.typ !== WIRE_BYTES) return null;
	const lenVar = consumeVarint(decoded, tag.n);
	if (lenVar === null) return null;
	const containerStart = tag.n + lenVar.n;
	const containerLen = lenVar.value;
	if (!Number.isSafeInteger(containerLen) || containerStart + containerLen !== decoded.length) return null;
	const container = decoded.subarray(containerStart, containerStart + containerLen);
	const innerTag = consumeTag(container, 0);
	if (innerTag === null || innerTag.num !== 1 || innerTag.typ !== WIRE_BYTES) return null;
	const innerLenVar = consumeVarint(container, innerTag.n);
	if (innerLenVar === null) return null;
	const valueStart = innerTag.n + innerLenVar.n;
	const valueLen = innerLenVar.value;
	if (!Number.isSafeInteger(valueLen) || valueStart + valueLen !== container.length) return null;
	return container.subarray(valueStart, valueStart + valueLen);
}

function isGeminiField2Envelope(decoded: Uint8Array): boolean {
	const value = consumeField2Value(decoded);
	if (value === null) return false;
	if (!isLikelyGeminiOpaquePayload(value) && !isASCIIUUIDBytes(value) && !isLikelyGeminiToolInvocationPayload(value)) return false;
	return true;
}

export function inspectGeminiThoughtSignature(raw: string, opts?: { allowBypassSentinel?: boolean; requireKnownEnvelope?: boolean; requireObservedMarker?: boolean }): GeminiSigInfo | null {
	const sig = raw.trim();
	if (sig === "") return null;
	if (isValidClaudeCaisSignature(sig)) return null;
	if (isGeminiThoughtSignatureBypass(sig)) {
		if (opts?.allowBypassSentinel !== true) return null;
		return { isBypassSentinel: true, bypassSentinel: sig, decodedLen: 0, envelope: "unknown", knownEnvelope: false };
	}
	const decoded = decodeGeminiThoughtSignature(sig);
	if (decoded === null || decoded.length === 0) return null;
	let envelope: GeminiEnvelope = "unknown";
	let known = false;
	if (isASCIIUUIDBytes(decoded)) envelope = "ascii_uuid";
	else if (isGeminiField2Envelope(decoded)) {
		envelope = "protobuf_field_2";
		known = true;
	} else if (isGeminiBareTinkEnvelope(decoded)) {
		envelope = "bare_tink";
		known = true;
	}
	if (opts?.requireKnownEnvelope === true && !known) return null;
	if (opts?.requireObservedMarker === true && decoded[0] !== 0x12) return null;
	return { isBypassSentinel: false, bypassSentinel: "", decodedLen: decoded.length, envelope, knownEnvelope: known };
}

export function isValidGeminiThoughtSignatureKnownEnvelope(raw: string): boolean {
	return inspectGeminiThoughtSignature(raw, { requireKnownEnvelope: true }) !== null;
}

// ---------- GPT reasoning signatures (Fernet-like) ----------

export function isValidMetaRouterSuffix(s: string): boolean {
	if (s.length === 0 || s.length > 128) return false;
	for (const ch of s) if (!ALNUM_CHARS.has(ch)) return false;
	return true;
}

export function isValidGPTReasoningSignature(rawSignature: string): boolean {
	let sig = rawSignature.trim();
	if (sig === "" || sig.length > MAX_SIGNATURE_LEN) return false;
	if (!sig.startsWith("gAAAA")) return false;
	let native = sig;
	const dot = sig.indexOf(".");
	if (dot >= 0) {
		const tail = sig.slice(dot + 1);
		if (!isValidMetaRouterSuffix(tail)) return false;
		native = sig.slice(0, dot);
	}
	if (firstInvalidChar(native, (c) => URL_B64_CHARS.has(c) || c === "=")) return false;
	const decoded = b64UrlDecode(native, true);
	if (decoded === null || decoded.length < 73) return false;
	if (decoded[0] !== 0x80) return false;
	const ciphertextLen = decoded.length - 1 - 8 - 16 - 32;
	if (ciphertextLen <= 0 || ciphertextLen % 16 !== 0) return false;
	return true;
}

export function isValidMetaReasoningSignature(rawSignature: string): boolean {
	let sig = rawSignature.trim();
	if (sig === "" || sig.length > MAX_SIGNATURE_LEN) return false;
	if (!sig.startsWith("Q-PaDg")) return false;
	let native = sig;
	const dot = sig.indexOf(".");
	if (dot >= 0) {
		if (!isValidMetaRouterSuffix(sig.slice(dot + 1))) return false;
		native = sig.slice(0, dot);
	}
	if (native.length % 4 === 1) return false;
	let decodedLen = Math.floor(native.length / 4) * 3;
	const rem = native.length % 4;
	if (rem === 2) decodedLen += 1;
	else if (rem === 3) decodedLen += 2;
	const payloadLen = decodedLen - 45;
	if (payloadLen < 1024 || (payloadLen & (payloadLen - 1)) !== 0) return false;
	if (firstInvalidChar(native, (c) => URL_B64_CHARS.has(c))) return false;
	const decoded = b64UrlDecode(native, false);
	if (decoded === null || decoded.length < 5) return false;
	const header = [0x43, 0xe3, 0xda, 0x0e, 0x01];
	for (let i = 0; i < 5; i++) if (decoded[i] !== header[i]) return false;
	return true;
}

// ---------- Kimi thinking signatures (size + entropy only) ----------

const KIMI_NON_STREAMING_LEN = 12946;
const KIMI_STREAMING_LEN = 4340;
const MIN_KIMI_ENTROPY = 0.85;
const SELF_DESCRIBING_FIRST_CHARS = "ACEQRg";

// Cache prefixes that SplitSignatureProviderPrefix recognizes.
const KNOWN_CACHE_PREFIXES = new Set([
	"claude", "anthropic", "cais", "claude-cais", "claude_cais", "ccmax", "claude-code-max", "claude_code_max",
	"gemini", "google", "openai", "gpt", "codex", "swe", "sealed",
]);

export function hasKnownProviderPrefix(sig: string): boolean {
	const idx = sig.indexOf("#");
	if (idx < 0) return false;
	return KNOWN_CACHE_PREFIXES.has(sig.slice(0, idx).trim().toLowerCase());
}

function byteEntropyRatio(buf: Uint8Array): number {
	if (buf.length === 0) return 0;
	const counts = new Array<number>(256).fill(0);
	for (const b of buf) counts[b]!++;
	const n = buf.length;
	let entropy = 0;
	for (const count of counts) {
		if (count === 0) continue;
		const p = count / n;
		entropy -= p * Math.log2(p);
	}
	const maxSymbols = Math.min(buf.length, 256);
	if (maxSymbols <= 1) return 0;
	return entropy / Math.log2(maxSymbols);
}

export function isValidKimiThinkingSignature(raw: string): boolean {
	const sig = raw.trim();
	if (sig === "" || sig !== raw) return false;
	if (sig.length !== KIMI_NON_STREAMING_LEN && sig.length !== KIMI_STREAMING_LEN) return false;
	if (sig.includes("=")) return false;
	if (firstInvalidChar(sig, (c) => STD_B64_CHARS.has(c))) return false;
	if (hasKnownProviderPrefix(sig)) return false;
	if (SELF_DESCRIBING_FIRST_CHARS.includes(sig[0]!)) {
		if (sig.startsWith("gAAAA")) return false;
		if (isValidClaudeCaisSignature(sig)) return false;
		if (isValidClaudeThinkingSignatureStrict(sig)) return false;
		if (isValidGeminiThoughtSignatureKnownEnvelope(sig)) return false;
	}
	const decoded = b64StdRawDecode(sig);
	if (decoded === null) return false;
	return byteEntropyRatio(decoded) >= MIN_KIMI_ENTROPY;
}
