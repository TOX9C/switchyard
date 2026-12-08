// Response-side Devin codecs: Connect frame payload parsing (ParseDevinFrame),
// trailer error mapping, and the unary GetUserStatus seat-management codec.
// Ported from cliproxy/internal/runtime/executor/helps/devin_wire.go and
// internal/auth/devin/user_status.go @ 47f18e4.
import {
	bytesField,
	concat,
	PbReader,
	varintField,
	WT_BYTES,
	WT_FIXED64,
	WT_VARINT,
} from "./devin-proto.ts";
import { DEVIN_CLIENT_NAME, DEVIN_CLIENT_VERSION, generateDevinFingerprint } from "./devin-wire.ts";
import { isRecord } from "./devin-request.ts";

export type DevinToolCallDelta = {
	id: string;
	name: string;
	arguments: string;
	invalidJSONStr: string;
	invalidJSONErr: string;
	isCustomToolCall: boolean;
};

export type DevinUsage = {
	promptTokens: number;
	completionTokens: number;
	cachedTokens: number;
	cacheWriteTokens: number;
	statusCode: number;
	requestId: string;
	modelName: string;
};

export type DevinFrameResult = {
	outputId: string;
	contentText: string;
	stopReason: number;
	toolCallDeltas: DevinToolCallDelta[];
	thinkingText: string;
	usage: DevinUsage | null;
};

function parseToolCallDelta(data: Uint8Array): DevinToolCallDelta {
	const tc: DevinToolCallDelta = { id: "", name: "", arguments: "", invalidJSONStr: "", invalidJSONErr: "", isCustomToolCall: false };
	const r = new PbReader(data);
	while (!r.done) {
		const t = r.tag();
		if (t === null) break;
		if (t.wire === WT_VARINT) {
			const v = r.varint();
			if (v !== null && t.num === 6) tc.isCustomToolCall = v !== 0n;
		} else if (t.wire === WT_BYTES) {
			const s = r.text();
			if (s === null) break;
			if (t.num === 1) tc.id = s;
			else if (t.num === 2) tc.name = s;
			else if (t.num === 3) tc.arguments = s;
			else if (t.num === 4) tc.invalidJSONStr = s;
			else if (t.num === 5) tc.invalidJSONErr = s;
		} else if (!r.skip(t.wire)) break;
	}
	return tc;
}

function parseHeaderField(data: Uint8Array): { key: string; value: string } {
	const r = new PbReader(data);
	let key = "";
	let value = "";
	while (!r.done) {
		const t = r.tag();
		if (t === null || t.wire !== WT_BYTES) break;
		const s = r.text();
		if (s === null) break;
		if (t.num === 1) key = s;
		else if (t.num === 2) value = s;
	}
	return { key, value };
}

function parseUsageField(data: Uint8Array): DevinUsage {
	const u: DevinUsage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, statusCode: 0, requestId: "", modelName: "" };
	const r = new PbReader(data);
	while (!r.done) {
		const t = r.tag();
		if (t === null) break;
		if (t.wire === WT_VARINT) {
			const v = r.varint();
			if (v === null) break;
			const n = Number(v);
			if (t.num === 2) u.promptTokens += n;
			else if (t.num === 3) u.completionTokens = n;
			else if (t.num === 4) u.cacheWriteTokens += n;
			else if (t.num === 5) u.cachedTokens += n;
			else if (t.num === 6) u.statusCode = n;
		} else if (t.wire === WT_BYTES) {
			const b = r.bytes();
			if (b === null) break;
			if (t.num === 8) {
				const h = parseHeaderField(b);
				if (h.key !== "") {
					if (h.key.toLowerCase() === "x-request-id" || h.key.toLowerCase() === "request-id") u.requestId = h.value;
				} else {
					const s = new TextDecoder().decode(b);
					if (/^[\x20-\x7e]+$/.test(s) && u.requestId === "") u.requestId = s;
				}
			} else if (t.num === 9) {
				u.modelName = new TextDecoder().decode(b);
			}
		} else if (t.wire === WT_FIXED64) {
			r.fixed64();
		} else if (!r.skip(t.wire)) break;
	}
	return u;
}

// ParseDevinFrame decodes one response frame payload.
export function parseDevinFrame(payload: Uint8Array): DevinFrameResult {
	const res: DevinFrameResult = { outputId: "", contentText: "", stopReason: 0, toolCallDeltas: [], thinkingText: "", usage: null };
	const textParts: string[] = [];
	const thinkingParts: string[] = [];
	const r = new PbReader(payload);
	while (!r.done) {
		const t = r.tag();
		if (t === null) break;
		if (t.wire === WT_VARINT) {
			const v = r.varint();
			if (v === null) break;
			if (t.num === 5) res.stopReason = Number(v);
		} else if (t.wire === WT_BYTES) {
			const b = r.bytes();
			if (b === null) break;
			if (t.num === 1) res.outputId = new TextDecoder().decode(b);
			else if (t.num === 3) textParts.push(new TextDecoder().decode(b));
			else if (t.num === 6) res.toolCallDeltas.push(parseToolCallDelta(b));
			else if (t.num === 7) res.usage = parseUsageField(b);
			else if (t.num === 9) thinkingParts.push(new TextDecoder().decode(b));
			else if (t.num === 17) res.outputId = res.outputId || new TextDecoder().decode(b);
		} else if (!r.skip(t.wire)) break;
	}
	res.contentText = textParts.join("");
	res.thinkingText = thinkingParts.join("");
	return res;
}

// ParseDevinTrailerError: EOS trailer frames carry a JSON Connect error.
export function parseDevinTrailerError(payload: Uint8Array): { statusCode: number; error: Error | null } {
	try {
		const trailer: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload));
		if (!isRecord(trailer)) throw new Error();
		if (trailer.metadata !== undefined && (!isRecord(trailer.metadata) ||
			!Object.values(trailer.metadata).every((values) => Array.isArray(values) && values.every((value) => typeof value === "string")))) throw new Error();
		if (trailer.error === undefined) return { statusCode: 0, error: null };
		const error = trailer.error;
		if (!isRecord(error) || (error.code !== undefined && typeof error.code !== "string") ||
			(error.message !== undefined && typeof error.message !== "string")) throw new Error();
		const code = (error.code ?? "").toLowerCase();
		const message = error.message ?? "";
		const msgLower = message.toLowerCase();
		let httpCode = 502;
		switch (code) {
			case "invalid_argument":
				httpCode = msgLower.includes("internal error") ? 502 : 400;
				break;
			case "internal":
				httpCode = 502;
				break;
			case "unauthenticated":
				httpCode = 401;
				break;
			case "permission_denied":
				httpCode = msgLower.includes("high demand") ? 429 : 403;
				break;
			case "resource_exhausted":
				httpCode = 429;
				break;
			case "unavailable":
				httpCode = 503;
				break;
			case "canceled":
				httpCode = 499;
				break;
			case "deadline_exceeded":
				httpCode = 504;
				break;
			case "failed_precondition":
				httpCode = /quota|credit|acu|exhausted|limit/.test(msgLower) ? 429 : 400;
				break;
		}
		return { statusCode: httpCode, error: new Error(`devin upstream error (${code}): ${message}`) };
	} catch {
		return { statusCode: 502, error: new Error("malformed Connect end-stream trailer") };
	}
}

// ---------- GetUserStatus (seat management / quota) ----------

// BuildGetUserStatusRequest: unary GetUserStatus protobuf (metadata only).
export function buildGetUserStatusRequest(sessionToken: string, deviceSeed = ""): Uint8Array {
	const f1 = concat([
		bytesField(1, DEVIN_CLIENT_NAME),
		bytesField(2, DEVIN_CLIENT_VERSION),
		bytesField(3, sessionToken),
		bytesField(4, "en"),
		bytesField(5, process.platform),
		bytesField(7, DEVIN_CLIENT_VERSION),
		bytesField(12, DEVIN_CLIENT_NAME),
		bytesField(31, generateDevinFingerprint(deviceSeed)),
	]);
	return concat([bytesField(1, f1)]);
}

export type DevinUserStatus = {
	email: string;
	userName: string;
	userId: string;
	teamId: string;
	orgId: string;
	orgName: string;
	plan: string;
	dailyQuotaRemainingPercent: number;
	weeklyQuotaRemainingPercent: number;
};

// ParseGetUserStatusResponse decodes the unary protobuf response.
export function parseGetUserStatusResponse(data: Uint8Array): DevinUserStatus {
	const status: DevinUserStatus = {
		email: "", userName: "", userId: "", teamId: "", orgId: "", orgName: "",
		plan: "", dailyQuotaRemainingPercent: 0, weeklyQuotaRemainingPercent: 0,
	};
	const parsePlanInfoOrg = (b: Uint8Array) => {
		const r = new PbReader(b);
		while (!r.done) {
			const t = r.tag();
			if (t === null || t.wire !== WT_BYTES) break;
			const s = r.text();
			if (s === null) break;
			if (t.num === 4) status.orgId = s;
			else if (t.num === 8) status.orgName = s;
		}
	};
	const parsePlanInfo = (b: Uint8Array) => {
		const r = new PbReader(b);
		while (!r.done) {
			const t = r.tag();
			if (t === null) break;
			if (t.wire === WT_BYTES) {
				const s = r.bytes();
				if (s === null) break;
				if (t.num === 2) status.plan = new TextDecoder().decode(s);
				else if (t.num === 33) parsePlanInfoOrg(s);
			} else if (!r.skip(t.wire)) break;
		}
	};
	const parsePlanStatus = (b: Uint8Array) => {
		const r = new PbReader(b);
		while (!r.done) {
			const t = r.tag();
			if (t === null) break;
			if (t.wire === WT_BYTES) {
				const s = r.bytes();
				if (s === null) break;
				if (t.num === 1) parsePlanInfo(s);
			} else if (t.wire === WT_VARINT) {
				const v = r.varint();
				if (v === null) break;
				if (t.num === 14) status.dailyQuotaRemainingPercent = Number(v);
				else if (t.num === 15) status.weeklyQuotaRemainingPercent = Number(v);
			} else if (!r.skip(t.wire)) break;
		}
	};
	const parseUserStatus = (b: Uint8Array) => {
		const r = new PbReader(b);
		while (!r.done) {
			const t = r.tag();
			if (t === null) break;
			if (t.wire === WT_BYTES) {
				if (t.num === 13) {
					const inner = r.bytes();
					if (inner === null) break;
					parsePlanStatus(inner);
					continue;
				}
				const s = r.text();
				if (s === null) break;
				if (t.num === 3) status.userName = s;
				else if (t.num === 5) status.teamId = s;
				else if (t.num === 7) status.email = s;
				else if (t.num === 36) status.userId = s;
			} else if (!r.skip(t.wire)) break;
		}
	};
	const r = new PbReader(data);
	while (!r.done) {
		const t = r.tag();
		if (t === null) break;
		if (t.num === 1 && t.wire === WT_BYTES) {
			const inner = r.bytes();
			if (inner === null) break;
			parseUserStatus(inner);
		} else if (!r.skip(t.wire)) break;
	}
	return status;
}
