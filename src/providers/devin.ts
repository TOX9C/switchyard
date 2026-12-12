// Ported from cliproxy/internal/runtime/executor/devin_executor.go and
// helps/devin_wire.go @ 47f18e4. Devin speaks Connect-RPC protobuf frames to
// server.codeium.com; this executor accepts openai-chat bodies, encodes them
// as GetChatMessageRequest protobuf, and decodes the frame stream back into
// chat.completion JSON / SSE chunks.
import { requireTrustedHttpsUrl } from "../net/trusted-url.ts";
import { gunzipSync } from "node:zlib";
import { randomUUID } from "node:crypto";
import { modelId, providerId } from "../domain/ids.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import { defaultOAuthFetch } from "../oauth/http.ts";
import { ModelListingHttpError } from "./types.ts";
import {
	bytesField,
	PbReader,
} from "./devin-proto.ts";
import {
	parseDevinFrame,
	parseDevinTrailerError,
	type DevinFrameResult,
	type DevinToolCallDelta,
	type DevinUsage,
} from "./devin-parse.ts";
import {
	buildDevinClientMetadata,
	buildDevinGetChatMessageRequest,
	CONNECT_FLAG_COMPRESSED,
	CONNECT_FLAG_END_STREAM,
	DEVIN_CHAT_PATH,
	DEVIN_DEFAULT_BASE_URL,
	DEVIN_GET_CLI_MODEL_CONFIGS_PATH,
	generateDevinSentryTrace,
	FrameReader,
	readConnectFrameBuffered,
	wrapConnectEnvelope,
	type DevinPrompt,
	type DevinTool,
} from "./devin-wire.ts";
import { DEVIN_MODEL_IDS, resolveDevinChatModelUID } from "./devin-models.ts";
import { devinRequestParts, isRecord, type Rec } from "./devin-request.ts";
import type {
	Credential,
	ExecuteContext,
	Executor,
	UpstreamCall,
	UpstreamResponse,
} from "./types.ts";

const DEVIN_TOKEN_PREFIX = "devin-session-token$";
const DEVIN_DEFAULT_USER_AGENT = "connect-go/1.19.1 (go1.25.0)";

// devinAuthCredentials: api_key attribute / session token metadata.
function devinSessionToken(credential: Credential): string {
	const raw = credential.kind === "oauth" ? credential.accessToken : credential.key;
	const token = raw.trim();
	if (token.startsWith(DEVIN_TOKEN_PREFIX)) return token;
	if (token.startsWith("eyJ")) return DEVIN_TOKEN_PREFIX + token;
	return token;
}

function devinMeta(credential: Credential): Record<string, string> {
	return credential.kind === "oauth" ? credential.meta : {};
}

// Devin's CLI talks to Codeium's server and Devin's own API.
const DEVIN_TRUSTED_HOSTS: readonly string[] = [".codeium.com", ".devin.ai", ".windsurf.com"];

function devinBaseURL(credential: Credential): string {
	const custom = devinMeta(credential)["base_url"]?.trim();
	if (custom !== undefined && custom !== "") requireTrustedHttpsUrl(custom, DEVIN_TRUSTED_HOSTS, "devin base_url");
	return (custom !== undefined && custom !== "" ? custom : DEVIN_DEFAULT_BASE_URL).replace(/\/+$/, "");
}

// ---------- response decoding ----------

// NextDevinSessionTurnIndex: per-session request ordinal (field 15.2).
const sessionTurnCounters = new Map<string, number>();
export function nextDevinSessionTurnIndex(sessionID: string): number {
	const key = sessionID.trim();
	if (key === "") return 0;
	if (sessionTurnCounters.size > 5000) sessionTurnCounters.clear();
	const next = (sessionTurnCounters.get(key) ?? 0) + 1;
	sessionTurnCounters.set(key, next);
	return next - 1;
}
export function resetDevinSessionTurnIndex(sessionID: string): void {
	sessionTurnCounters.delete(sessionID.trim());
}

export type DevinChatResult = {
	content: string;
	thinking: string;
	toolCalls: { id: string; name: string; arguments: string }[];
	usage: DevinUsage | null;
	stopReason: number;
	error: { statusCode: number; message: string } | null;
};

function toolCallKey(tc: DevinToolCallDelta): string {
	return tc.id !== "" ? tc.id : tc.name;
}

// Feed one parsed frame into the accumulator.
function feedFrame(acc: DevinChatResult, frame: ReturnType<typeof parseDevinFrame>): void {
	acc.content += frame.contentText;
	acc.thinking += frame.thinkingText;
	acc.stopReason = frame.stopReason !== 0 ? frame.stopReason : acc.stopReason;
	if (frame.usage !== null) acc.usage = frame.usage;
	for (const delta of frame.toolCallDeltas) {
		const key = toolCallKey(delta);
		let slot = acc.toolCalls.find((c) => (c.id !== "" ? c.id : c.name) === key);
		if (slot === undefined) {
			slot = { id: delta.id, name: delta.name, arguments: "" };
			acc.toolCalls.push(slot);
		}
		if (delta.name !== "") slot.name = delta.name;
		slot.arguments += delta.arguments;
		if (delta.invalidJSONStr !== "") slot.arguments += delta.invalidJSONStr;
	}
}

function emptyResult(): DevinChatResult {
	return { content: "", thinking: "", toolCalls: [], usage: null, stopReason: 0, error: null };
}

// Read Connect frames until EOS or EOF; the caller controls the pace.
type ConnectTrailer = { statusCode: number; message: string } | null;
async function* connectFrames(
	reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<DevinFrameResult, ConnectTrailer> {
	const fr = new FrameReader(reader);
	for (;;) {
		const frame = await readConnectFrameBuffered(fr);
		if (frame === null) throw new Error("Connect response ended before the end-stream trailer");
		const payload = (frame.flag & CONNECT_FLAG_COMPRESSED) !== 0 ? gunzipSync(frame.payload) : frame.payload;
		if ((frame.flag & CONNECT_FLAG_END_STREAM) !== 0) {
			const trailer = parseDevinTrailerError(payload);
			return trailer.error === null ? null : { statusCode: trailer.statusCode, message: trailer.error.message };
		}
		yield parseDevinFrame(payload);
	}
}

// ---------- openai-chat output shaping ----------

function chatCompletionJson(result: DevinChatResult, model: string): string {
	const message: Rec = { role: "assistant", content: result.content };
	if (result.thinking !== "") message["reasoning_content"] = result.thinking;
	if (result.toolCalls.length > 0) {
		message["tool_calls"] = result.toolCalls.map((tc, i) => ({
			id: tc.id !== "" ? tc.id : `call_${i}`,
			type: "function",
			function: { name: tc.name, arguments: tc.arguments },
		}));
	}
	const finishReason = result.toolCalls.length > 0 ? "tool_calls" : result.stopReason === 2 || result.stopReason === 4 ? "stop" : "stop";
	const usage: Rec = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
	if (result.usage !== null) {
		usage["prompt_tokens"] = result.usage.promptTokens;
		usage["completion_tokens"] = result.usage.completionTokens;
		usage["total_tokens"] = result.usage.promptTokens + result.usage.completionTokens;
		if (result.usage.cachedTokens > 0 || result.usage.cacheWriteTokens > 0) {
			usage["prompt_tokens_details"] = {
				cached_tokens: result.usage.cachedTokens,
				...(result.usage.cacheWriteTokens > 0 ? { cache_write_tokens: result.usage.cacheWriteTokens } : {}),
			};
		}
	}
	return JSON.stringify({
		id: `chatcmpl-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model,
		choices: [{ index: 0, message, finish_reason: finishReason }],
		usage,
	});
}

function sseChunk(payload: Rec): string {
	return `data: ${JSON.stringify(payload)}\n\n`;
}

// Stream: translate Devin frames into chat.completion.chunk SSE.
function devinStreamBody(
	upstream: ReadableStream<Uint8Array>,
	model: string,
): ReadableStream<Uint8Array> {
	const encoder = new TextEncoder();
	const id = `chatcmpl-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
	const created = Math.floor(Date.now() / 1000);
	const reader = upstream.getReader();
	const chunk = (delta: Rec, finish: string | null = null, usage?: Rec | null) => {
		const payload: Rec = { id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] };
		if (usage !== undefined && usage !== null) payload["usage"] = usage;
		return encoder.encode(sseChunk(payload));
	};
	async function* events() {
		try {
			yield chunk({ role: "assistant", content: "" });
			const acc = emptyResult();
			const frames = connectFrames(reader);
			let next = await frames.next();
			while (!next.done) {
				const frame = next.value;
				if (frame.contentText !== "") yield chunk({ content: frame.contentText });
				if (frame.thinkingText !== "") yield chunk({ reasoning_content: frame.thinkingText });
				feedFrame(acc, frame);
				next = await frames.next();
			}
			const trailerError = next.value;
			if (trailerError !== null) {
				yield encoder.encode(sseChunk({ error: { message: trailerError.message, type: "server_error", code: String(trailerError.statusCode) } }));
				return;
			}
			for (const [index, tc] of acc.toolCalls.entries()) {
				yield chunk({ tool_calls: [{
					index, id: tc.id !== "" ? tc.id : `call_${index}`, type: "function",
					function: { name: tc.name, arguments: tc.arguments },
				}] });
			}
			const usage = acc.usage === null ? null : {
				prompt_tokens: acc.usage.promptTokens,
				completion_tokens: acc.usage.completionTokens,
				total_tokens: acc.usage.promptTokens + acc.usage.completionTokens,
			};
			yield chunk({}, acc.toolCalls.length > 0 ? "tool_calls" : "stop", usage);
			yield encoder.encode("data: [DONE]\n\n");
		} catch (error) {
			yield encoder.encode(sseChunk({ error: { message: error instanceof Error ? error.message : String(error), type: "server_error" } }));
		}
	}
	const output = events();
	let cancelled = false;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			const next = await output.next();
			if (cancelled) return;
			if (next.done) {
				void reader.cancel().catch(() => {});
				reader.releaseLock();
				controller.close();
			} else controller.enqueue(next.value);
		},
		async cancel() {
			cancelled = true;
			const pending = reader.cancel().catch(() => {});
			await output.return();
			reader.releaseLock();
			await pending;
		},
	});
}

function devinHeaders(sessionToken: string, unary: boolean): Record<string, string> {
	const headers: Record<string, string> = {
		authorization: `Basic ${sessionToken}-${sessionToken}`,
		"content-type": "application/connect+proto",
		"connect-protocol-version": "1",
		accept: "*/*",
		"user-agent": DEVIN_DEFAULT_USER_AGENT,
	};
	if (!unary) headers["sentry-trace"] = generateDevinSentryTrace();
	return headers;
}

export type DevinExecutorDeps = {
	fetch?: OAuthFetch;
};

export function createDevinExecutor(deps: DevinExecutorDeps = {}): Executor {
	const fetchImpl = deps.fetch ?? defaultOAuthFetch;

	const execute = async (call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse> => {
		const credential = await ctx.credential();
		if (!isRecord(call.body)) {
			throw new Error("devin: request body must be a JSON object");
		}
		const sessionToken = devinSessionToken(credential);
		const base = devinBaseURL(credential);
		const parts = devinRequestParts(call.body);
		const chatModelUID = resolveDevinChatModelUID(call.model, parts.effort, 0);
		const sessionID = parts.sessionID !== "" ? parts.sessionID : (call.sessionId ?? "");
		const request = buildDevinGetChatMessageRequest({
			sessionToken,
			chatModelUID,
			systemPrompt: parts.systemPrompt,
			prompts: parts.prompts,
			tools: parts.tools,
			temperature: parts.temperature,
			maxTokens: parts.maxTokens,
			sessionID,
			turnIndex: nextDevinSessionTurnIndex(sessionID),
		});
		const framed = wrapConnectEnvelope(request);
		const res = await fetchImpl(`${base}${DEVIN_CHAT_PATH}`, {
			method: "POST",
			headers: devinHeaders(sessionToken, false),
			// OAuthFetch types body as string; fetch accepts Uint8Array at runtime.
			body: framed as unknown as string,
			signal: ctx.signal,
		});
		if (res.status < 200 || res.status >= 300 || res.body === null) {
			return { status: res.status, headers: res.headers, body: res.body };
		}
		if (call.stream) {
			return { status: res.status, headers: res.headers, body: devinStreamBody(res.body, call.model) };
		}
		const acc = emptyResult();
		const reader = res.body.getReader();
		let trailerError: ConnectTrailer;
		try {
			const frames = connectFrames(reader);
			let next = await frames.next();
			while (!next.done) {
				feedFrame(acc, next.value);
				next = await frames.next();
			}
			trailerError = next.value;
		} catch (error) {
			ctx.signal.throwIfAborted();
			trailerError = { statusCode: 502, message: error instanceof Error ? error.message : String(error) };
		} finally {
			void reader.cancel().catch(() => {});
			reader.releaseLock();
		}
		if (trailerError !== null) {
			return Response.json({ error: { message: trailerError.message, type: "server_error" } }, { status: trailerError.statusCode || 502 });
		}
		const json = chatCompletionJson(acc, call.model);
		return {
			status: res.status,
			headers: new Headers({ "content-type": "application/json" }),
			body: new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(json));
					controller.close();
				},
				}),
		};
	};

	const listModels = async (ctx: ExecuteContext, options?: { liveOnly?: boolean }): Promise<ReturnType<typeof modelId>[]> => {
		const credential = await ctx.credential();
		const sessionToken = devinSessionToken(credential);
		const base = devinBaseURL(credential);
		// GetCliModelConfigs: unary proto POST, field 1 = client metadata.
		const meta = bytesField(1, buildDevinClientMetadata(sessionToken, ""));
		const res = await fetchImpl(`${base}${DEVIN_GET_CLI_MODEL_CONFIGS_PATH}`, {
			method: "POST",
			headers: {
				authorization: `Basic ${sessionToken}-${sessionToken}`,
				"content-type": "application/proto",
				"connect-protocol-version": "1",
				accept: "*/*",
				"user-agent": DEVIN_DEFAULT_USER_AGENT,
			},
			body: meta as unknown as string,
			signal: ctx.signal,
		});
		if (!res.ok) {
			throw new ModelListingHttpError(res.status, `devin: model listing failed (HTTP ${res.status})`);
		}
		const buf = await res.arrayBuffer();
		const ids = parseCliModelConfigs(new Uint8Array(buf));
		return (ids.length > 0 || options?.liveOnly ? ids : DEVIN_MODEL_IDS).map((id) => modelId(id));
	};

	return {
		provider: providerId("devin"),
		protocolFor: () => "openai-chat",
		execute,
		listModels,
	};
}

// ParseGetCliModelConfigsResponse: repeated field 1 model configs; each has
// field 1 label, field 22 chat_model_uid.
function parseCliModelConfigs(data: Uint8Array): string[] {
	const ids: string[] = [];
	const r = new PbReader(data);
	while (!r.done) {
		const t = r.tag();
		if (t === null) break;
		if (t.num === 1 && t.wire === 2) {
			const sub = r.bytes();
			if (sub === null) break;
			const sr = new PbReader(sub);
			let uid = "";
			while (!sr.done) {
				const st = sr.tag();
				if (st === null) break;
				if (st.wire === 2) {
					const s = sr.text();
					if (s === null) break;
					if (st.num === 22) uid = s;
				} else if (!sr.skip(st.wire)) break;
			}
			if (uid !== "") ids.push(uid);
		} else if (!r.skip(t.wire)) break;
	}
	return [...new Set(ids)];
}
