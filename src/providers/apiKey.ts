// Ported from cliproxy/internal/runtime/executor/openai_compat_executor.go @ 47f18e4
import { modelId, type ModelId } from "../domain/ids.ts";
import { parseProviderBaseUrl } from "../net/trusted-url.ts";
import type { UpstreamFetch, UpstreamFetchResponse } from "../net/egress.ts";
import type { Protocol } from "../protocols/types.ts";
import type { MediaOperation } from "./media.ts";
import { ModelListingHttpError, type ExecuteContext, type Executor, type UpstreamCall, type UpstreamResponse } from "./types.ts";

export type RouteSpec = {
	baseUrl: string;
	protocol: Protocol;
	path?: string;
};

export type EncodedBody = {
	body: string;
	contentType: string;
};

// Endpoint path and auth header per upstream wire protocol, matching the old
// adapter: Bearer for the OpenAI wires, x-api-key + anthropic-version for
// Anthropic, x-goog-api-key for Gemini.
export function endpointPath(protocol: Protocol, model: ModelId, stream: boolean): string {
	switch (protocol) {
		case "openai-chat":
			return "/chat/completions";
		case "openai-responses":
			return "/responses";
		case "anthropic":
			return "/messages";
		case "gemini":
			return `/models/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`;
	}
}

function authHeaders(protocol: Protocol, key: string): Record<string, string> {
	if (key === "") return {};
	switch (protocol) {
		case "anthropic":
			return { "x-api-key": key, "anthropic-version": "2023-06-01" };
		case "gemini":
			return { "x-goog-api-key": key };
		default:
			return { authorization: `Bearer ${key}` };
	}
}

function isJsonProtocol(protocol: Protocol): boolean {
	return protocol !== "gemini";
}

function requestBody(call: UpstreamCall, protocol: Protocol): string {
	if (typeof call.body === "string") return call.body;
	if (isJsonProtocol(protocol) && typeof call.body === "object" && call.body !== null) {
		return JSON.stringify({ ...(call.body as Record<string, unknown>), stream: call.stream });
	}
	return JSON.stringify(call.body);
}

export type ApiKeyExecutorOptions = {
	provider: Executor["provider"];
	// Base URL used for GET /models and as the default route base.
	providerBaseUrl: string;
	defaultProtocol: Protocol;
	// Per-model route override (OpenCode protocol/host table). When absent the
	// default route is used for every model.
	routeFor?(model: ModelId, operation?: MediaOperation): RouteSpec | undefined;
	// Media adapters can replace JSON encoding (for example NVCF multipart TTS).
	encodeBody?(call: UpstreamCall): EncodedBody | undefined;
	// Extra headers added to every upstream call (OpenCode fingerprint ids).
	extraHeaders?(call: UpstreamCall): Record<string, string>;
	fetchFn: UpstreamFetch;
};

export async function credentialKey(ctx: ExecuteContext): Promise<string> {
	const credential = await ctx.credential();
	return credential.kind === "api-key" ? credential.key : credential.accessToken;
}

export function createApiKeyExecutor(options: ApiKeyExecutorOptions) {
	const routeFor = options.routeFor;
	const route = (model: ModelId, operation?: MediaOperation): RouteSpec =>
		routeFor?.(model, operation) ?? { baseUrl: options.providerBaseUrl, protocol: options.defaultProtocol };

	return {
		provider: options.provider,
		protocolFor(model) {
			return route(model).protocol;
		},
		async execute(call: UpstreamCall, ctx: ExecuteContext): Promise<UpstreamResponse> {
			const spec = route(call.model, call.operation);
			const baseUrl = parseProviderBaseUrl(spec.baseUrl);
			if (baseUrl === undefined) throw new Error(`${options.provider}: invalid provider baseURL`);
			const key = await credentialKey(ctx);
			const encoded = options.encodeBody?.(call) ?? {
				body: requestBody(call, spec.protocol),
				contentType: "application/json",
			};
			const headers: Record<string, string> = {
				"content-type": encoded.contentType,
				...(options.extraHeaders?.(call) ?? {}),
				...authHeaders(spec.protocol, key),
			};
			if (call.stream) {
				headers.accept = "text/event-stream";
				headers["cache-control"] = "no-cache";
			}
			const res = await options.fetchFn(`${baseUrl}${spec.path ?? endpointPath(spec.protocol, call.model, call.stream)}`, {
				method: "POST",
				headers,
				body: encoded.body,
				signal: ctx.signal,
			});
			return { status: res.status, headers: res.headers, body: res.body };
		},
		async listModels(ctx: ExecuteContext): Promise<ModelId[]> {
			const baseUrl = parseProviderBaseUrl(options.providerBaseUrl);
			if (baseUrl === undefined) throw new Error(`${options.provider}: invalid provider baseURL`);
			const key = await credentialKey(ctx);
			const res: UpstreamFetchResponse = await options.fetchFn(`${baseUrl}/models`, {
				method: "GET",
				headers: { accept: "application/json", ...authHeaders(options.defaultProtocol, key) },
				signal: ctx.signal,
			});
			if (res.status < 200 || res.status >= 300) {
				void res.body?.cancel().catch(() => {});
				throw new ModelListingHttpError(res.status, `${options.provider}: model listing failed with HTTP ${res.status}`);
			}
			const data = (JSON.parse(await res.text()) as { data?: { id?: unknown }[] }).data ?? [];
			return data
				.map((entry) => entry.id)
				.filter((id): id is string => typeof id === "string")
				.map((id) => modelId(id));
		},
	} satisfies Executor;
}
