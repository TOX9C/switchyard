// Ported from cliproxy/internal/runtime/executor/xai_executor{,_request}.go
// @ 47f18e4. Speaks the OpenAI Responses API against either the official
// api.x.ai endpoint (API keys, using_api=true) or the Grok CLI chat proxy
// (cli-chat-proxy.grok.com, the OAuth default). The upstream always sends
// stream:true and aggregates for non-stream calls; we do the same.
import { requireTrustedHttpsUrl } from "../net/trusted-url.ts";
import { XAI_TRUSTED_HOSTS } from "../oauth/xai.ts";
import { modelId, providerId } from "../domain/ids.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import { defaultOAuthFetch } from "../oauth/http.ts";
import type {
	Credential,
	ExecuteContext,
	Executor,
	UpstreamCall,
	UpstreamResponse,
} from "./types.ts";

export const XAI_API_BASE_URL = "https://api.x.ai/v1";
export const XAI_CLI_CHAT_PROXY_BASE_URL = "https://cli-chat-proxy.grok.com/v1";

// xaiClientVersionFallback = helps.DefaultXAIFallbackClientVersion @ 47f18e4.
// The upstream refreshes this from the npm registry every 3h; Switchyard uses
// the pinned fallback.
const XAI_CLIENT_VERSION = "1.0.46";

type Rec = Record<string, unknown>;

function isRecord(value: unknown): value is Rec {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeBase(base: string): string {
	return base.trim().replace(/\/+$/, "");
}

function parseBool(value: string | undefined): boolean | null {
	if (value === undefined) return null;
	const v = value.trim().toLowerCase();
	if (v === "true" || v === "1") return true;
	if (v === "false" || v === "0") return false;
	return null;
}

// xaiUsingAPI: explicit using_api wins; otherwise OAuth credentials default to
// the CLI chat proxy and anything else (api-key) uses the official API.
function xaiUsingAPI(credential: Credential): boolean {
	if (credential.kind === "api-key") return true;
	const meta = credential.meta;
	const explicit = parseBool(meta["using_api"]) ?? parseBool(meta["using-api"]);
	if (explicit !== null) return explicit;
	const kind = meta["auth_kind"];
	if (kind !== undefined && kind !== "") return kind.toLowerCase() !== "oauth";
	return false;
}

// xaiChatBaseURL: using_api or api-key credentials hit the official API
// (meta.base_url honored verbatim). OAuth credentials default to the CLI
// chat proxy unless base_url names a non-default endpoint.
export function xaiChatBaseURL(credential: Credential): string {
	const meta = credential.kind === "oauth" ? credential.meta : {};
	const custom = (meta["base_url"] ?? "").trim();
	if (custom !== "") requireTrustedHttpsUrl(custom, XAI_TRUSTED_HOSTS, "xai base_url");
	if (xaiUsingAPI(credential)) {
		return custom !== "" ? custom : XAI_API_BASE_URL;
	}
	if (custom !== "" && normalizeBase(custom) !== normalizeBase(XAI_API_BASE_URL)) {
		return custom;
	}
	return XAI_CLI_CHAT_PROXY_BASE_URL;
}

// applyXAIChatHeaders: the chat-proxy path carries Grok CLI identity headers;
// everything else uses the standard Bearer + workspace UA profile.
function xaiChatHeaders(
	token: string,
	stream: boolean,
	sessionId: string | null,
	credential: Credential,
): Record<string, string> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: stream ? "text/event-stream" : "application/json",
		"user-agent": `xai-grok-workspace/${XAI_CLIENT_VERSION}`,
	};
	if (token !== "") headers["authorization"] = `Bearer ${token}`;
	if (sessionId !== null && sessionId !== "") headers["x-grok-conv-id"] = sessionId;
	const base = xaiChatBaseURL(credential);
	const isChatProxy =
		!xaiUsingAPI(credential) && normalizeBase(base) === normalizeBase(XAI_CLI_CHAT_PROXY_BASE_URL);
	if (isChatProxy) {
		headers["x-xai-token-auth"] = "xai-grok-cli";
		headers["x-grok-client-version"] = XAI_CLIENT_VERSION;
		headers["x-grok-client-identifier"] = "grok-shell";
		headers["x-authenticateresponse"] = "authenticate-response";
	}
	return headers;
}

// Request normalization kept from prepareResponsesRequestDoc: the fields the
// upstream strips before posting, plus prompt_cache_key affinity.
function prepareResponsesBody(body: Rec, sessionId: string | null): Rec {
	const out: Rec = { ...body };
	delete out["previous_response_id"];
	delete out["prompt_cache_retention"];
	delete out["safety_identifier"];
	delete out["stream_options"];
	delete out["stop"];
	if (typeof out["prompt_cache_key"] !== "string" || out["prompt_cache_key"] === "") {
		if (sessionId !== null && sessionId !== "") out["prompt_cache_key"] = sessionId;
	}
	return out;
}

function textStream(text: string): ReadableStream<Uint8Array> {
	const bytes = new TextEncoder().encode(text);
	return new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			controller.close();
		},
	});
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value !== undefined) chunks.push(value);
	}
	const total = chunks.reduce((n, c) => n + c.length, 0);
	const merged = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.length;
	}
	return new TextDecoder().decode(merged);
}

// The chat proxy only streams; for non-stream calls upstream always sends
// stream:true and picks the terminal response.completed object out of the SSE.
async function aggregateResponsesSse(sse: string): Promise<string> {
	let terminal: string | null = null;
	let error: string | null = null;
	for (const block of sse.split(/\r?\n\r?\n/)) {
		for (const line of block.split(/\r?\n/)) {
			if (!line.startsWith("data:")) continue;
			const data = line.slice(5).trim();
			if (data === "" || data === "[DONE]") continue;
			try {
				const event = JSON.parse(data) as Record<string, unknown>;
				const type = event["type"];
				if (type === "response.completed" || type === "response.incomplete") {
					const response = event["response"];
					if (isRecord(response)) terminal = JSON.stringify(response);
				} else if (type === "response.failed" || type === "error") {
					error = JSON.stringify(event);
				}
			} catch {
				// ignore malformed SSE data lines
			}
		}
	}
	if (terminal !== null) return terminal;
	if (error !== null) return error;
	return sse;
}

export type XaiExecutorDeps = {
	fetch?: OAuthFetch;
};

export function createXaiExecutor(deps: XaiExecutorDeps = {}): Executor {
	const fetchImpl = deps.fetch ?? defaultOAuthFetch;

	const execute = async (call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse> => {
		if (!isRecord(call.body)) {
			throw new Error("xai: request body must be a JSON object");
		}
		if (call.body.previous_response_id != null) {
			return Response.json({ error: { message: "previous_response_id is not supported over xAI HTTP; send the full input instead" } }, { status: 400 });
		}
		const credential = await ctx.credential();
		const token = credential.kind === "oauth" ? credential.accessToken : credential.key;
		const base = xaiChatBaseURL(credential);
		const prepared = prepareResponsesBody(call.body, call.sessionId);
		// Upstream forces stream:true and aggregates non-stream calls itself.
		prepared["stream"] = true;
		const headers = xaiChatHeaders(token, true, call.sessionId, credential);
		const res = await fetchImpl(`${normalizeBase(base)}/responses`, {
			method: "POST",
			headers,
			body: JSON.stringify(prepared),
			signal: ctx.signal,
		});
		if (res.status < 200 || res.status >= 300 || res.body === null) {
			return { status: res.status, headers: res.headers, body: res.body };
		}
		if (call.stream) {
			return { status: res.status, headers: res.headers, body: res.body };
		}
		const aggregated = await aggregateResponsesSse(await readAll(res.body));
		return {
			status: res.status,
			headers: new Headers({ "content-type": "application/json" }),
			body: textStream(aggregated),
		};
	};

	const listModels = async (ctx: ExecuteContext): Promise<ReturnType<typeof modelId>[]> => {
		const credential = await ctx.credential();
		const token = credential.kind === "oauth" ? credential.accessToken : credential.key;
		const res = await fetchImpl(`${XAI_API_BASE_URL}/models`, {
			method: "GET",
			headers: { authorization: `Bearer ${token}`, accept: "application/json" },
			signal: ctx.signal,
		});
		if (!res.ok) {
			throw new Error(`xai: model listing failed (HTTP ${res.status})`);
		}
		const data = (await res.json()) as { data?: unknown };
		if (!Array.isArray(data.data)) return [];
		return data.data
			.map((entry) => (isRecord(entry) && typeof entry.id === "string" ? entry.id : null))
			.filter((id): id is string => id !== null && id !== "")
			.map((id) => modelId(id));
	};

	return {
		provider: providerId("xai"),
		protocolFor: () => "openai-responses",
		execute,
		listModels,
	};
}
