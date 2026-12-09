// Devin/Codeium Connect-RPC wire codec (request side): client metadata,
// GetChatMessageRequest protobuf, Connect envelope framing and the buffered
// frame reader. Response parsing lives in devin-parse.ts; protobuf
// primitives in devin-proto.ts.
// Ported from cliproxy/internal/runtime/executor/helps/devin_wire.go @ 47f18e4.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { bytesField, concat, fixed64Field, varintField } from "./devin-proto.ts";

export const DEVIN_DEFAULT_BASE_URL = "https://server.codeium.com";
export const DEVIN_CHAT_PATH = "/exa.api_server_pb.ApiServerService/GetChatMessage";
export const DEVIN_GET_USER_STATUS_PATH = "/exa.seat_management_pb.SeatManagementService/GetUserStatus";
export const DEVIN_GET_CLI_MODEL_CONFIGS_PATH = "/exa.api_server_pb.ApiServerService/GetCliModelConfigs";

export const DEVIN_CLIENT_NAME = "chisel";
export const DEVIN_CLIENT_VERSION = "3000.10.21";
const DEVIN_FINGERPRINT_HEX_LEN = 732;
const DEVIN_DEFAULT_MAX_TOKENS = 128000;

export const CONNECT_FLAG_DATA = 0x00;
export const CONNECT_FLAG_COMPRESSED = 0x01;
export const CONNECT_FLAG_END_STREAM = 0x02;

const MAX_CONNECT_FRAME = 16 * 1024 * 1024;

// ---------- fingerprints / tracing ----------

// GenerateDevinDeviceFingerprint: 732 hex chars; random per request when no
// seed is given (matches native devin-cli).
export function generateDevinFingerprint(seed = ""): string {
	if (seed === "") {
		return randomBytes(DEVIN_FINGERPRINT_HEX_LEN / 2).toString("hex");
	}
	let out = "";
	for (let counter = 0; out.length < DEVIN_FINGERPRINT_HEX_LEN; counter++) {
		out += createHash("sha256").update(`${seed}-${counter}`).digest("hex");
	}
	return out.slice(0, DEVIN_FINGERPRINT_HEX_LEN);
}

// GenerateDevinSentryTrace: "<32hex>-<16hex>-1".
export function generateDevinSentryTrace(): string {
	const b = randomBytes(24);
	return `${b.subarray(0, 16).toString("hex")}-${b.subarray(16).toString("hex")}-1`;
}

// ---------- request building ----------

export type DevinToolCall = { id: string; name: string; arguments: string };
export type DevinImage = { base64Data: string; mimeType: string };
export type DevinPrompt = {
	messageId?: string;
	source: number; // 1=user, 2=assistant, 4=tool
	content: string;
	images?: DevinImage[];
	toolCalls?: DevinToolCall[];
	toolCallId?: string;
	thinking?: string;
	signature?: Uint8Array;
	signatureType?: string;
};
export type DevinTool = { name: string; description: string; parameters: Uint8Array | string };

// BuildDevinClientMetadataBytes: ClientMetadata is request field 1.
export function buildDevinClientMetadata(sessionToken: string, deviceSeed = "", osName = process.platform): Uint8Array {
	const parts: Uint8Array[] = [
		bytesField(1, DEVIN_CLIENT_NAME),
		bytesField(2, DEVIN_CLIENT_VERSION),
		bytesField(3, sessionToken),
		bytesField(4, "en"),
		bytesField(5, osName),
		bytesField(7, DEVIN_CLIENT_VERSION),
		bytesField(12, DEVIN_CLIENT_NAME),
		bytesField(31, generateDevinFingerprint(deviceSeed)),
	];
	return concat(parts);
}

// BuildDevinGetChatMessageRequest: full GetChatMessageRequest protobuf.
export function buildDevinGetChatMessageRequest(args: {
	sessionToken: string;
	deviceSeed?: string;
	chatModelUID: string;
	systemPrompt: string;
	prompts: DevinPrompt[];
	tools: DevinTool[];
	temperature?: number | null;
	maxTokens?: number;
	sessionID?: string;
	cascadeID?: string;
	turnIndex?: number;
}): Uint8Array {
	const sessionID = args.sessionID !== undefined && args.sessionID !== "" ? args.sessionID : randomUUID();
	const cascadeID = args.cascadeID !== undefined && args.cascadeID !== "" ? args.cascadeID : sessionID;
	const maxTokens = args.maxTokens !== undefined && args.maxTokens > 0 ? args.maxTokens : DEVIN_DEFAULT_MAX_TOKENS;
	const temperature = args.temperature ?? 1.0;

	const parts: Uint8Array[] = [];
	// 1. ClientMetadata
	parts.push(bytesField(1, buildDevinClientMetadata(args.sessionToken, args.deviceSeed ?? "")));
	// 2. System prompt
	if (args.systemPrompt !== "") parts.push(bytesField(2, args.systemPrompt));
	// 3. History prompts
	for (const p of args.prompts) {
		const pp: Uint8Array[] = [];
		pp.push(bytesField(1, p.messageId !== undefined && p.messageId !== "" ? p.messageId : randomUUID()));
		pp.push(varintField(2, p.source > 0 ? p.source : 1));
		pp.push(bytesField(3, p.content));
		for (const tc of p.toolCalls ?? []) {
			const t: Uint8Array[] = [];
			if (tc.id !== "") t.push(bytesField(1, tc.id));
			if (tc.name !== "") t.push(bytesField(2, tc.name));
			if (tc.arguments !== "") t.push(bytesField(3, tc.arguments));
			pp.push(bytesField(6, concat(t)));
		}
		if (p.toolCallId !== undefined && p.toolCallId !== "") pp.push(bytesField(7, p.toolCallId));
		for (const img of p.images ?? []) {
			const data = img.base64Data.trim();
			if (data === "") continue;
			const ib: Uint8Array[] = [bytesField(1, data), bytesField(2, img.mimeType.trim() === "" ? "image/png" : img.mimeType.trim())];
			pp.push(bytesField(10, concat(ib)));
		}
		if (p.thinking !== undefined && p.thinking !== "") pp.push(bytesField(11, p.thinking));
		if (p.signature !== undefined && p.signature.length > 0) pp.push(bytesField(12, p.signature));
		if (p.signatureType !== undefined && p.signatureType !== "") pp.push(bytesField(18, p.signatureType));
		parts.push(bytesField(3, concat(pp)));
	}
	// 4. Fixed flags
	parts.push(varintField(7, 5));
	// 5. Completion config (field 8)
	const f8: Uint8Array[] = [
		varintField(1, 1),
		varintField(2, maxTokens),
		varintField(3, 400),
		fixed64Field(5, temperature),
		varintField(7, 40),
		fixed64Field(8, Math.fround(0.95)),
	];
	parts.push(bytesField(8, concat(f8)));
	// 6. Tools (field 10)
	for (const tool of args.tools) {
		if (tool.name === "") continue;
		const t: Uint8Array[] = [bytesField(1, tool.name)];
		if (tool.description !== "") t.push(bytesField(2, tool.description));
		if (tool.parameters !== undefined && tool.parameters !== "" && (typeof tool.parameters === "string" ? tool.parameters !== "" : tool.parameters.length > 0)) {
			t.push(bytesField(3, tool.parameters));
		}
		parts.push(bytesField(10, concat(t)));
	}
	// 7. Thread session metadata (field 15)
	// Field 1: sessionID, Field 2: turnIndex (omitted when 0), Field 3: 4,
	// Field 4: 14 on user-turn boundaries.
	const f15: Uint8Array[] = [bytesField(1, sessionID)];
	if ((args.turnIndex ?? 0) > 0) f15.push(varintField(2, args.turnIndex ?? 0));
	f15.push(varintField(3, 4));
	const last = args.prompts[args.prompts.length - 1];
	const prev = args.prompts[args.prompts.length - 2];
	if (last !== undefined && last.source === 1 && (prev === undefined || prev.source !== 1)) {
		f15.push(varintField(4, 14));
	}
	parts.push(bytesField(15, concat(f15)));
	// 8. Cascade ID (field 16)
	parts.push(bytesField(16, cascadeID));
	// 9. Fixed flag (field 20)
	parts.push(varintField(20, 1));
	// 10. Model UID (field 21)
	parts.push(bytesField(21, args.chatModelUID));

	return concat(parts);
}

// ---------- Connect envelope ----------

// WrapConnectEnvelope: [flag:1][len:4 BE][payload].
export function wrapConnectEnvelope(payload: Uint8Array, flag = CONNECT_FLAG_DATA): Uint8Array {
	const out = new Uint8Array(5 + payload.length);
	out[0] = flag;
	new DataView(out.buffer).setUint32(1, payload.length, false);
	out.set(payload, 5);
	return out;
}

export type ConnectFrame = { flag: number; payload: Uint8Array };

// Buffered reader: stream chunks routinely span frame boundaries, so bytes
// left over after a read must carry into the next one.
export class FrameReader {
	private buffered: Uint8Array[] = [];
	private bufferedLen = 0;
	private done = false;
	readonly reader: ReadableStreamDefaultReader<Uint8Array>;
	constructor(reader: ReadableStreamDefaultReader<Uint8Array>) {
		this.reader = reader;
	}

	private async fill(): Promise<boolean> {
		if (this.done) return false;
		const { done, value } = await this.reader.read();
		if (done) {
			this.done = true;
			return false;
		}
		if (value !== undefined && value.length > 0) {
			this.buffered.push(value);
			this.bufferedLen += value.length;
		}
		return true;
	}

	async read(n: number): Promise<Uint8Array | null> {
		while (this.bufferedLen < n) {
			if (!(await this.fill())) {
				if (this.bufferedLen > 0) throw new Error("connect frame truncated");
				return null;
			}
		}
		const out = new Uint8Array(n);
		let offset = 0;
		while (offset < n) {
			const head = this.buffered[0];
			const take = Math.min(head.length, n - offset);
			out.set(head.subarray(0, take), offset);
			offset += take;
			this.bufferedLen -= take;
			if (take === head.length) this.buffered.shift();
			else this.buffered[0] = head.subarray(take);
		}
		return out;
	}
}

// ReadConnectFrame pulls one frame from a byte stream. For multi-frame
// streams prefer readConnectFrameBuffered with a shared FrameReader.
export async function readConnectFrame(
	reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<ConnectFrame | null> {
	return readConnectFrameBuffered(new FrameReader(reader));
}

// Variant taking an already-buffered reader so callers can loop frames
// without losing bytes between reads.
export async function readConnectFrameBuffered(fr: FrameReader): Promise<ConnectFrame | null> {
	const header = await fr.read(5);
	if (header === null) return null;
	const flag = header[0];
	if (flag !== CONNECT_FLAG_DATA && flag !== CONNECT_FLAG_COMPRESSED && flag !== CONNECT_FLAG_END_STREAM && flag !== (CONNECT_FLAG_COMPRESSED | CONNECT_FLAG_END_STREAM)) {
		throw new Error(`invalid connect frame flag: 0x${flag.toString(16).padStart(2, "0")}`);
	}
	const length = new DataView(header.buffer, header.byteOffset + 1, 4).getUint32(0, false);
	if (length > MAX_CONNECT_FRAME) throw new Error(`connect frame length ${length} exceeds maximum limit`);
	const payload = await fr.read(length);
	if (payload === null) throw new Error("connect frame truncated");
	return { flag, payload };
}
