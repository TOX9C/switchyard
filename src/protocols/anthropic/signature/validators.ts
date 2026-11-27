// Ported from cliproxy/internal/signature/{claude_validation,gemini_validation,gpt_validation,meta_validation,kimi_validation}.go @ 47f18e4
// Provider signature transport validators. These check envelope shape only;
// provider payloads stay opaque, exactly like upstream.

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

export const MAX_SIGNATURE_LEN = 32 * 1024 * 1024;
export const GEMINI_SKIP_THOUGHT_SIGNATURE_VALIDATOR = "skip_thought_signature_validator";
export const GEMINI_CONTEXT_ENGINEERING_BYPASS = "context_engineering_is_the_way_to_go";

export const STD_B64_CHARS = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/");
export const URL_B64_CHARS = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_");
export const ALNUM_CHARS = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789");

export function b64StdDecode(s: string): Uint8Array | null {
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(s) || s.length % 4 !== 0) return null;
	try {
		return new Uint8Array(Buffer.from(s, "base64"));
	} catch {
		return null;
	}
}

function b64StdValidate(s: string): boolean {
	if (s.length === 0 || s.length % 4 !== 0) return false;
	for (const ch of s) if (!STD_B64_CHARS.has(ch) && ch !== "=") return false;
	return true;
}

// Strict StdEncoding: canonical padding bits, re-encode must match.
function b64StdStrictDecode(s: string): Uint8Array | null {
	if (s.length === 0 || s.length % 4 !== 0) return null;
	const pad = s.endsWith("==") ? 2 : s.endsWith("=") ? 1 : 0;
	const body = pad > 0 ? s.slice(0, s.length - pad) : s;
	if (body.includes("=")) return null;
	for (const ch of s) if (!STD_B64_CHARS.has(ch) && ch !== "=") return null;
	try {
		const decoded = new Uint8Array(Buffer.from(s, "base64"));
		if (Buffer.from(decoded).toString("base64") !== s) return null;
		return decoded;
	} catch {
		return null;
	}
}

export function b64StdRawDecode(s: string): Uint8Array | null {
	if (!/^[A-Za-z0-9+/]*$/.test(s)) return null;
	try {
		return new Uint8Array(Buffer.from(s, "base64"));
	} catch {
		return null;
	}
}

export function b64UrlDecode(s: string, allowPadding: boolean): Uint8Array | null {
	const re = allowPadding ? /^[A-Za-z0-9\-_]*={0,2}$/ : /^[A-Za-z0-9\-_]*$/;
	if (!re.test(s)) return null;
	try {
		return new Uint8Array(Buffer.from(s, "base64url"));
	} catch {
		return null;
	}
}

export function firstInvalidChar(s: string, ok: (c: string) => boolean): boolean {
	for (const ch of s) if (!ok(ch)) return true;
	return false;
}

// ---------- Claude thinking / CAIS signatures ----------

export function stripClaudeSignaturePrefix(raw: string): string {
	let sig = raw.trim();
	const idx = sig.indexOf("#");
	if (idx >= 0) sig = sig.slice(idx + 1).trim();
	return sig;
}

function validateClaudeSingleLayerContent(sig: string, layers: number, strict: boolean): string | null {
	const decoded = b64StdDecode(sig);
	if (decoded === null || decoded.length === 0) return "empty after decode";
	if (decoded[0] !== 0x12) return "expected first byte 0x12";
	if (!strict) return null;
	return inspectClaudeSignaturePayload(decoded, layers) === null ? null : "invalid payload";
}

function validateClaudeDoubleLayer(sig: string, strict: boolean): string | null {
	const decoded = b64StdDecode(sig);
	if (decoded === null || decoded.length === 0) return "invalid double-layer signature";
	if (decoded[0] !== 0x45 /* 'E' */) return "inner does not start with 'E'";
	return validateClaudeSingleLayerContent(
		Buffer.from(decoded).toString("latin1"),
		2,
		strict,
	);
}

function validateClaudeSingleLayer(sig: string, strict: boolean): string | null {
	return validateClaudeSingleLayerContent(sig, 1, strict);
}

// Protobuf tree walk for strict classic Claude signatures.
function extractClaudeBytesField(msg: Uint8Array, fieldNum: number, scope: string): Uint8Array | null {
	let value: Uint8Array | null = null;
	const err = walkFields(msg, (f) => {
		if (f.num !== fieldNum) return null;
		if (f.typ !== WIRE_BYTES) return `${scope} field ${fieldNum} must be bytes`;
		const v = consumeBytesField(f.raw);
		if (v === null) return `${scope} field ${fieldNum} malformed`;
		value = v;
		return null;
	});
	if (err !== null) return null;
	return value;
}

function inspectClaudeChannelBlock(channelBlock: Uint8Array): boolean {
	let haveChannelID = false;
	const err = walkFields(channelBlock, (f: ProtoField) => {
		if (f.num === 1) {
			if (f.typ !== WIRE_VARINT) return "channel_id must be varint";
			haveChannelID = consumeVarintField(f.raw) !== null;
			if (!haveChannelID) return "channel_id malformed";
		} else if (f.num === 2) {
			if (f.typ !== WIRE_VARINT) return "field2 must be varint";
			if (consumeVarintField(f.raw) === null) return "field2 malformed";
		} else if (f.num === 6) {
			if (f.typ !== WIRE_BYTES) return "model_text must be bytes";
			const v = consumeBytesField(f.raw);
			if (v === null) return "model_text malformed";
			try {
				new TextDecoder("utf-8", { fatal: true }).decode(v);
			} catch {
				return "model_text not UTF-8";
			}
		} else if (f.num === 7) {
			if (f.typ !== WIRE_VARINT) return "field 7 must be varint";
			if (consumeVarintField(f.raw) === null) return "field 7 malformed";
		}
		return null;
	});
	return err === null && haveChannelID;
}

function inspectClaudeSignaturePayload(payload: Uint8Array, _layers: number): object | null {
	if (payload.length === 0 || payload[0] !== 0x12) return null;
	const container = extractClaudeBytesField(payload, 2, "top-level protobuf");
	if (container === null) return null;
	const channelBlock = extractClaudeBytesField(container, 1, "Claude Field 2 container");
	if (channelBlock === null) return null;
	return inspectClaudeChannelBlock(channelBlock) ? {} : null;
}

// CAIS envelope (0x08 marker, container field 2, channel block field 1).
export interface CaisInfo {
	envelopeVersion: number;
	channelID: number;
	infrastructure: number | null;
	modelText: string;
	blockKind: string;
	contextID: string;
	signatureLen: number;
	signatureInContainer: boolean;
}

export function inspectClaudeCaisSignature(rawSignature: string): CaisInfo | null {
	const sig = stripClaudeSignaturePrefix(rawSignature);
	if (sig === "" || sig.length > MAX_SIGNATURE_LEN || sig[0] !== "C") return null;
	const decoded = b64StdDecode(sig);
	if (decoded === null) return null;
	return inspectCaisPayload(decoded, false);
}

function decodeCaisVarint(f: ProtoField, label: string): number | null {
	if (f.typ !== WIRE_VARINT) return null;
	return consumeVarintField(f.raw);
}

function decodeCaisBytes(f: ProtoField): Uint8Array | null {
	if (f.typ !== WIRE_BYTES) return null;
	return consumeBytesField(f.raw);
}

function decodeCaisUTF8(f: ProtoField): string | null {
	const v = decodeCaisBytes(f);
	if (v === null) return null;
	return new TextDecoder("utf-8", { fatal: true }).decode(v);
}

function isCanonicalUUID(s: string): boolean {
	if (s.length !== 36) return false;
	for (let i = 0; i < 36; i++) {
		const b = s.charCodeAt(i);
		if (i === 8 || i === 13 || i === 18 || i === 23) {
			if (b !== 0x2d) return false;
		} else if (!((b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x66) || (b >= 0x41 && b <= 0x46))) {
			return false;
		}
	}
	return true;
}

function inspectCaisPayload(decoded: Uint8Array, rejectDuplicate: boolean): CaisInfo | null {
	if (decoded.length === 0 || decoded[0] !== 0x08) return null;
	const info = {
		envelopeVersion: 0,
		channelID: 0,
		infrastructure: null as number | null,
		modelText: "",
		blockKind: "",
		contextID: "",
		signatureLen: 0,
		signatureInContainer: false,
	};
	let container: Uint8Array | null = null;
	let containerSig: Uint8Array | null = null;
	let haveContainer = false;
	let err = walkFields(decoded, (f) => {
		if (f.num === 1) {
			const v = decodeCaisVarint(f, "env version");
			if (v === null) return "bad env version";
			info.envelopeVersion = v;
		} else if (f.num === 2) {
			if (rejectDuplicate && haveContainer) return "duplicate container";
			haveContainer = true;
			container = decodeCaisBytes(f);
			if (container === null) return "bad container";
		} else if (f.num === 3) {
			if (decodeCaisVarint(f, "trailer") === null) return "bad trailer";
		}
		return null;
	});
	if (err !== null || container === null) return null;

	let channelBlock: Uint8Array | null = null;
	let haveChannelBlock = false;
	err = walkFields(container, (f) => {
		if (f.num === 1) {
			if (rejectDuplicate && haveChannelBlock) return "duplicate channel block";
			haveChannelBlock = true;
			channelBlock = decodeCaisBytes(f);
			if (channelBlock === null) return "bad channel block";
		} else if (f.num === 5) {
			containerSig = decodeCaisBytes(f);
			if (containerSig === null) return "bad container sig";
		}
		return null;
	});
	if (err !== null || channelBlock === null) return null;

	let haveChannelID = false;
	let haveSigBytes = false;
	let haveModelText = false;
	err = walkFields(channelBlock, (f) => {
		switch (f.num) {
			case 1: {
				const v = decodeCaisVarint(f, "channel_id");
				if (v === null) return "bad channel_id";
				info.channelID = v;
				haveChannelID = true;
				break;
			}
			case 2: {
				const v = decodeCaisVarint(f, "infra");
				if (v === null) return "bad infra";
				info.infrastructure = v;
				break;
			}
			case 3:
				if (decodeCaisVarint(f, "version") === null) return "bad version";
				break;
			case 5: {
				const v = decodeCaisBytes(f);
				if (v === null || v.length === 0) return "bad sig bytes";
				info.signatureLen = v.length;
				haveSigBytes = true;
				break;
			}
			case 6: {
				const v = decodeCaisUTF8(f);
				if (v === null || !v.startsWith("claude-")) return "bad model_text";
				info.modelText = v;
				haveModelText = true;
				break;
			}
			case 7:
				if (decodeCaisVarint(f, "f7") === null) return "bad f7";
				break;
			case 8: {
				const v = decodeCaisUTF8(f);
				if (v === null) return "bad block kind";
				info.blockKind = v;
				break;
			}
			case 11: {
				const v = decodeCaisUTF8(f);
				if (v === null || !isCanonicalUUID(v)) return "bad context id";
				info.contextID = v;
				break;
			}
		}
		return null;
	});
	if (err !== null) return null;
	const cs = containerSig as Uint8Array | null;
	if (!haveSigBytes && info.envelopeVersion >= 4 && cs !== null && cs.length > 0) {
		info.signatureLen = cs.length;
		info.signatureInContainer = true;
		haveSigBytes = true;
	}
	if (!haveChannelID || !haveSigBytes) return null;
	if (!haveModelText && info.envelopeVersion < 4) return null;
	if (info.envelopeVersion >= 4 && info.blockKind !== "thinking" && info.blockKind !== "narration") return null;
	return info;
}

// Strict-mode Claude thinking signature check (E/R/Q prefixes after cache-prefix strip).
export function isValidClaudeThinkingSignatureStrict(rawSignature: string): boolean {
	const sig = stripClaudeSignaturePrefix(rawSignature);
	if (sig === "" || sig.length > MAX_SIGNATURE_LEN) return false;
	switch (sig[0]) {
		case "Q":
			return inspectAntigravityCaqs(sig) !== null;
		case "R":
			return validateClaudeDoubleLayer(sig, true) === null;
		case "E":
			return validateClaudeSingleLayer(sig, true) === null;
		default:
			return false;
	}
}

// Antigravity double-layer CAQS: outer base64 -> inner base64 'Q...' -> CAQS payload
// (double-base64 envelope, envelope version 4, Google infrastructure).
function inspectAntigravityCaqs(rawSig: string): CaisInfo | null {
	const sig = stripClaudeSignaturePrefix(rawSig);
	if (sig === "" || sig.length > MAX_SIGNATURE_LEN || sig[0] !== "Q" || /[\r\n]/.test(sig)) return null;
	const inner = b64StdStrictDecode(sig);
	if (inner === null) return null;
	const innerText = Buffer.from(inner).toString("latin1");
	if (innerText === "" || innerText[0] !== "C" || /[ \t\r\n#]/.test(innerText)) return null;
	const decoded = b64StdStrictDecode(innerText);
	if (decoded === null) return null;
	const info = inspectCaisPayload(decoded, true);
	if (info === null) return null;
	if (info.envelopeVersion !== 4 || info.infrastructure !== 2 || info.blockKind !== "thinking" || !info.signatureInContainer) {
		return null;
	}
	return info;
}

export function isValidClaudeCaisSignature(rawSignature: string): boolean {
	return inspectClaudeCaisSignature(rawSignature) !== null;
}


export * from "./validators-rest.ts";
