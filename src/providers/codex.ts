// Ported from cliproxy/internal/runtime/executor/codex_executor_execute.go,
// codex_executor_stream.go and codex_executor_request.go @ 47f18e4. HTTP
// non-streaming calls aggregate SSE; opt-in native turns reuse a socket.
import { ModelListingHttpError } from "./types.ts";
import { requireTrustedHttpsUrl } from "../net/trusted-url.ts";
import { modelId, providerId } from "../domain/ids.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import { withCodexAuthRetry } from "../oauth/codex-request.ts";
import { defaultOAuthFetch } from "../oauth/http.ts";
import type {
	Credential,
	DiscoveredModel,
	ExecuteContext,
	Executor,
	UpstreamCall,
	UpstreamResponse,
} from "./types.ts";
import {
	aggregateCodexSse,
	isRecord,
	jsonStream,
	patchCodexSseStream,
	shapeCodexRequestBody,
} from "./codex-wire.ts";

export const CODEX_CHATGPT_BASE_URL = "https://chatgpt.com/backend-api/codex";
export const CODEX_API_BASE_URL = "https://api.openai.com/v1";

// Wire identity pinned to the Codex CLI release CLIProxyAPI impersonates.
const CODEX_USER_AGENT = "codex-tui/0.154.0 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.154.0)";
const CODEX_ORIGINATOR = "codex-tui";

// The ChatGPT backend serves the live catalog at /models and withholds models
// newer than the reported client_version (gpt-6.3-astra needed >= 0.177.1, the
// newest CLI on release day). Report a far-future version so new models list
// as soon as they ship; execution keeps the pinned wire identity above.
const CODEX_MODELS_CLIENT_VERSION = "99.0.0";

// API-key catalog, ported from cliproxy/internal/registry/models/
// codex_client_models.json @ 47f18e4.
const CODEX_MODELS: readonly string[] = [
	"gpt-6.3-astra",
	"gpt-6-chat-thinking",
	"gpt-6.2-sol",
	"gpt-6.2-astra",
	"gpt-6.1-terra",
	"gpt-reserve",
	"gpt-6.1-sol",
	"gpt-6-astra",
	"gpt-6-sol",
	"gpt-6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"codex-auto-review",
	"gpt-5.5",
];

export type CodexExecutorDeps = {
	fetch?: OAuthFetch;
};

function metaOf(credential: Credential): Readonly<Record<string, string>> {
	return credential.kind === "oauth" ? credential.meta : {};
}

const CODEX_TRUSTED_HOSTS: readonly string[] = ["chatgpt.com", "api.openai.com"];

function baseUrl(credential: Credential): string {
	const custom = metaOf(credential)["base_url"]?.trim();
	if (custom !== undefined && custom !== "") {
		requireTrustedHttpsUrl(custom, CODEX_TRUSTED_HOSTS, "codex base_url");
		return custom.replace(/\/+$/, "");
	}
	return credential.kind === "api-key" ? CODEX_API_BASE_URL : CODEX_CHATGPT_BASE_URL;
}

function tokenOf(credential: Credential): string {
	return credential.kind === "oauth" ? credential.accessToken : credential.key;
}

// applyCodexHeadersWithSIWC (non-SIWC branch): OAuth accounts get the codex-tui
// identity plus Chatgpt-Account-Id; api-key accounts authenticate against the
// plain OpenAI Responses endpoint with no ChatGPT headers.
function codexHeaders(
	credential: Credential,
	token: string,
	shaped: Record<string, unknown>,
	sessionId: string | null,
): Record<string, string> {
	const headers: Record<string, string> = {
		"content-type": "application/json",
		accept: "text/event-stream",
		connection: "Keep-Alive",
		"user-agent": CODEX_USER_AGENT,
	};
	if (token !== "") headers.authorization = `Bearer ${token}`;
	const isApiKey = credential.kind === "api-key";
	if (!isApiKey) {
		headers.originator = CODEX_ORIGINATOR;
		const accountId = metaOf(credential)["account_id"]?.trim();
		if (accountId !== undefined && accountId !== "") headers["chatgpt-account-id"] = accountId;
		// applyCodexRoutingHint: "model=<slug>" plus ";tier=<service_tier>".
		let hint = "model=";
		if (typeof shaped.model === "string") hint += shaped.model;
		const tier = shaped.service_tier;
		if (typeof tier === "string" && tier.trim() !== "") hint += `;tier=${tier.trim()}`;
		headers["x-codex-routing-hint"] = hint;
	}
	if (sessionId !== null && sessionId !== "") headers["session-id"] = sessionId;
	return headers;
}

export function createCodexExecutor(deps: CodexExecutorDeps = {}): Executor {
	const fetchImpl = deps.fetch ?? defaultOAuthFetch;

	const execute = async (call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse> => {
		if (call.codexSocket !== undefined) {
			const shaped = shapeCodexRequestBody(call.body, call.sessionId, true);
			return call.codexSocket.turn(ctx.account.id, shaped, ctx.signal, async () => {
				const credential = await ctx.credential();
				const headers = codexHeaders(credential, tokenOf(credential), shaped, call.sessionId);
				delete headers.connection;
				delete headers.accept;
				headers["openai-beta"] = "responses_websockets=2026-02-06";
				const current = ctx.currentAccount === undefined ? ctx.account : ctx.currentAccount();
				const secret = ctx.loadedSecret === undefined ? ctx.account.secret : ctx.loadedSecret();
				if (!current?.enabled || secret === undefined || current.secret !== secret) throw new Error("Codex WebSocket account is unavailable");
				return { url: `${baseUrl(credential).replace(/^https:/, "wss:")}/responses`, headers, accountSecret: secret };
			});
		}
		if (isRecord(call.body) && call.body.previous_response_id != null) {
			return Response.json({ error: { message: "previous_response_id is not supported over Codex HTTP; send the full input or use a Codex WebSocket" } }, { status: 400 });
		}
		const credential = await ctx.credential();
		const shaped = shapeCodexRequestBody(call.body, call.sessionId);
		const upstreamBody = JSON.stringify(shaped);
		const res = await withCodexAuthRetry(credential, ctx.credential, ctx.signal, (current) =>
			fetchImpl(`${baseUrl(current)}/responses`, {
				method: "POST",
				headers: codexHeaders(current, tokenOf(current), shaped, call.sessionId),
				body: upstreamBody,
				signal: ctx.signal,
			}));
		if (res.status < 200 || res.status >= 300) {
			return { status: res.status, headers: res.headers, body: res.body };
		}
		if (call.stream) {
			return {
				status: res.status,
				headers: res.headers,
				body: patchCodexSseStream(res.body ?? new ReadableStream<Uint8Array>()),
			};
		}
		if (res.body === null) {
			return { status: 502, headers: res.headers, body: jsonStream(JSON.stringify({ error: { message: "upstream returned no body" } })) };
		}
		const aggregated = await aggregateCodexSse(res.body, ctx.signal);
		if (aggregated.kind === "response") {
			return { status: res.status, headers: res.headers, body: jsonStream(JSON.stringify(aggregated.response)) };
		}
		if (aggregated.kind === "error") {
			const headers = new Headers(res.headers);
			if (aggregated.retryAfterMs !== null) headers.set("retry-after", String(Math.ceil(aggregated.retryAfterMs / 1000)));
			return {
				status: aggregated.status,
				headers,
				body: jsonStream(JSON.stringify(aggregated.error)),
			};
		}
		return {
			status: 502,
			headers: res.headers,
			body: jsonStream(JSON.stringify({ error: { message: "upstream stream ended before response.completed" } })),
		};
	};

	const fetchLiveModels = async (ctx: ExecuteContext, credential: Credential): Promise<DiscoveredModel[]> => {
		const res = await withCodexAuthRetry(credential, ctx.credential, ctx.signal, (current) => {
			const headers = codexHeaders(current, tokenOf(current), {}, null);
			delete headers["content-type"];
			delete headers["x-codex-routing-hint"];
			headers.accept = "application/json";
			const url = `${baseUrl(current)}/models?client_version=${CODEX_MODELS_CLIENT_VERSION}`;
			return fetchImpl(url, { method: "GET", headers, signal: ctx.signal });
		});
		if (!res.ok) {
			void res.body?.cancel().catch(() => {});
			throw new ModelListingHttpError(res.status, `codex model listing failed with HTTP ${res.status}`);
		}
		const body: unknown = await res.json();
		const models = isRecord(body) && Array.isArray(body.models) ? body.models : [];
		const result: DiscoveredModel[] = [];
		for (const entry of models) {
			if (!isRecord(entry) || typeof entry.slug !== "string" || !entry.slug.trim()) continue;
			const id = modelId(entry.slug);
			const inputs = entry.input_modalities;
			if (Array.isArray(inputs) && inputs.length && inputs.every(value => typeof value === "string" && value.trim())) {
				result.push({ id, inputModalities: inputs });
			} else {
				result.push(id);
			}
		}
		return result;
	};

	const listModels = async (ctx: ExecuteContext): Promise<DiscoveredModel[]> => {
		const credential = await ctx.credential();
		ctx.signal.throwIfAborted();
		if (credential.kind === "oauth") {
			const live = await fetchLiveModels(ctx, credential);
			ctx.signal.throwIfAborted();
			if (live.length === 0) throw new Error("Codex returned no usable models");
			return live;
		}
		return CODEX_MODELS.map((id) => modelId(id));
	};

	return {
		provider: providerId("codex"),
		protocolFor: () => "openai-responses",
		execute,
		listModels,
	};
}
