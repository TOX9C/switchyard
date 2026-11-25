import type { Dispatcher } from "undici";
import type {
	ClientProtocol,
	Connection,
	Credential,
	ProviderDefinition,
	UpstreamProtocol,
} from "../domain/types.ts";
import type { QuotaWindow } from "../quota/types.ts";
import {
	codecs,
	translateChat,
	translateRequest,
	upstreamCodecs,
} from "../protocols/index.ts";
import type { ProtocolCodec } from "../protocols/index.ts";
import type { AntigravityContext } from "../protocols/antigravity.ts";
import type { ResolvedRoute } from "../pipeline/resolve.ts";
import { replayIntoChat, type ReasoningReplayContext } from "../reasoning/replay.ts";

export type PreparedRequest = {
	url: string;
	headers: Record<string, string>;
	body: string;
};

export interface ProviderAdapter {
	// Builds the upstream request for ONE key attempt. It owns request
	// translation (it calls translateRequest) and auth headers.
	prepareRequest(a: {
		route: ResolvedRoute;
		credential: Credential;
		secret: () => string;
		clientBody: unknown;
		stream: boolean;
		attempt: number;
		reasoning?: ReasoningReplayContext;
	}): Promise<PreparedRequest>;
	// Optional live model listing for compatible providers. Returns upstream
	// model ids verbatim; the API layer turns them into route strings.
	// OAuth adapters use `connection`/`credential` to renew the sign-in before
	// listing; without them they fall back to the sealed secret payload.
	listModels?(a: {
		provider: ProviderDefinition;
		baseUrl: string;
		secret: () => string;
		dispatcher: Dispatcher | undefined;
		signal: AbortSignal;
		connection?: Connection;
		credential?: Credential;
	}): Promise<string[]>;
	// Optional on-demand quota read. Only invoked when the UI asks or after a
	// rate limit; never on an idle timer.
	fetchQuota?(a: {
		provider: ProviderDefinition;
		connection: Connection;
		credential: Credential;
		baseUrl: string;
		secret: () => string;
		dispatcher: Dispatcher | undefined;
		signal: AbortSignal;
	}): Promise<QuotaWindow[]>;
}

export type AdapterRegistry = { forProvider(p: ProviderDefinition): ProviderAdapter };

// The codec that speaks the upstream wire protocol. Gemini and Antigravity
// codecs have no client-facing errorBody; the pipeline only uses the shared
// surface for upstream decoding.
export function upstreamCodecFor(p: UpstreamProtocol): Omit<ProtocolCodec, "errorBody"> {
	if (p === "gemini" || p === "antigravity") return upstreamCodecs[p];
	return codecs[p];
}

export function clientCodecFor(p: ResolvedRoute["clientProtocol"]): ProtocolCodec {
	return codecs[p];
}

// Translates the client body for the upstream protocol, applying reasoning
// replay on the chat pivot when the route requires it. Falls back to plain
// translation if the pivot cannot be built or replay fails.
export function translateUpstreamRequest(a: {
	from: ClientProtocol;
	to: UpstreamProtocol;
	body: unknown;
	model: string;
	reasoning?: ReasoningReplayContext;
	ctx?: AntigravityContext;
}): unknown {
	if (a.reasoning === undefined) {
		return translateRequest(a.from, a.to, a.body, a.model, a.ctx);
	}
	const chat = codecs[a.from].requestToChat(a.body);
	const replayed = replayIntoChat(a.reasoning.cache, a.reasoning.scope, chat, a.reasoning.modes);
	return translateChat(replayed, a.to, a.model, a.ctx);
}

function isJsonProtocol(p: UpstreamProtocol): p is "openai-chat" | "openai-responses" | "anthropic" {
	return p === "openai-chat" || p === "openai-responses" || p === "anthropic";
}

// Production adapter for compatible providers, and the adapter tests use.
// Path and auth are chosen by upstream protocol:
//   openai-chat        POST {base}/chat/completions      Authorization: Bearer
//   openai-responses   POST {base}/responses             Authorization: Bearer
//   anthropic          POST {base}/messages              x-api-key + anthropic-version
//   gemini             POST {base}/models/{m}:<method>   x-goog-api-key
//   antigravity        same shape as gemini (OAuth lands in Task 10)
export function createGenericAdapter(): ProviderAdapter {
	return {
		async prepareRequest(a) {
			const up = a.route.upstreamProtocol;
			const translated = translateUpstreamRequest({
				from: a.route.clientProtocol,
				to: up,
				body: a.clientBody,
				model: a.route.model,
				reasoning: a.reasoning,
			}) as Record<string, unknown>;
			const base = a.route.upstreamBaseUrl.replace(/\/+$/, "");
			const headers: Record<string, string> = { "content-type": "application/json" };
			let url: string;
			let body: unknown = translated;

			if (isJsonProtocol(up)) {
				body = { ...translated, stream: a.stream };
				// OpenAI-style streams report token usage only when asked;
				// without it every streamed request would count as unknown.
				if (up === "openai-chat" && a.stream) {
					const prior = translated.stream_options;
					const opts = typeof prior === "object" && prior !== null ? prior : {};
					body = { ...(body as Record<string, unknown>), stream_options: { ...opts, include_usage: true } };
				}
				if (up === "openai-chat") url = `${base}/chat/completions`;
				else if (up === "openai-responses") url = `${base}/responses`;
				else url = `${base}/messages`;
				if (up === "anthropic") {
					headers["x-api-key"] = a.secret();
					headers["anthropic-version"] = "2023-06-01";
				} else {
					headers["authorization"] = `Bearer ${a.secret()}`;
				}
			} else {
				const method = a.stream ? "streamGenerateContent?alt=sse" : "generateContent";
				url = `${base}/models/${a.route.model}:${method}`;
				if (up === "gemini") headers["x-goog-api-key"] = a.secret();
				else headers["authorization"] = `Bearer ${a.secret()}`;
			}
			return { url, headers, body: JSON.stringify(body) };
		},
	};
}
