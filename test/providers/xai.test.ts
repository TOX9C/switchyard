import assert from "node:assert/strict";
import { test } from "node:test";
import { modelId, providerId } from "../../src/domain/ids.ts";
import { createXaiExecutor, xaiChatBaseURL } from "../../src/providers/xai.ts";
import type { Credential, ExecuteContext, UpstreamCall } from "../../src/providers/types.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";

const OAUTH: Credential = {
	kind: "oauth",
	accessToken: "xai-at",
	refreshToken: "rt",
	expiresAt: null,
	meta: {},
};

const API_KEY: Credential = { kind: "api-key", key: "xai-key" };

function ctx(credential: Credential = OAUTH): ExecuteContext {
	return {
		account: {
			id: "acc-1" as never,
			provider: providerId("xai"),
			label: "xai",
			priority: 0,
			enabled: true,
			secret: "sealed" as never,
		},
		credential: async () => credential,
		signal: new AbortController().signal,
	};
}

function call(overrides: Partial<UpstreamCall> = {}): UpstreamCall {
	return {
		protocol: "openai-responses",
		model: modelId("grok-4"),
		body: { model: "grok-4", input: "hi" },
		stream: true,
		sessionId: null,
		...overrides,
	};
}

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function sseResponse(events: string): Response {
	return new Response(events, {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

async function readAll(response: { body: ReadableStream<Uint8Array> | null }): Promise<string> {
	if (response.body === null) return "";
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (value !== undefined) chunks.push(value);
	}
	const total = chunks.reduce((n, c) => n + c.length, 0);
	const merged = new Uint8Array(total);
	let o = 0;
	for (const c of chunks) {
		merged.set(c, o);
		o += c.length;
	}
	return new TextDecoder().decode(merged);
}

test("protocolFor is openai-responses and OAuth defaults to the CLI chat proxy", () => {
	const executor = createXaiExecutor();
	assert.equal(executor.provider, "xai");
	assert.equal(executor.protocolFor(modelId("grok-4")), "openai-responses");
	assert.equal(xaiChatBaseURL(OAUTH), "https://cli-chat-proxy.grok.com/v1");
	assert.equal(xaiChatBaseURL(API_KEY), "https://api.x.ai/v1");
});

test("execute posts /responses with chat-proxy identity headers", async () => {
	const seen: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push({ url, headers: init.headers, body: JSON.parse(String(init.body)) as Record<string, unknown> });
		return sseResponse('data: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}\n\n');
	};
	const executor = createXaiExecutor({ fetch: fetchImpl });
	const res = await executor.execute(
		call({ body: { model: "grok-4", input: "hi", stream_options: {}, stop: "x" }, sessionId: "sess-1" }),
		ctx(),
	);
	assert.equal(res.status, 200);
	assert.equal(seen.length, 1);
	assert.equal(seen[0].url, "https://cli-chat-proxy.grok.com/v1/responses");
	const h = seen[0].headers;
	assert.equal(h["authorization"], "Bearer xai-at");
	assert.equal(h["x-xai-token-auth"], "xai-grok-cli");
	assert.equal(h["x-grok-client-version"], "1.0.46");
	assert.equal(h["x-grok-client-identifier"], "grok-shell");
	assert.equal(h["x-authenticateresponse"], "authenticate-response");
	assert.equal(h["x-grok-conv-id"], "sess-1");
	// Upstream forces stream:true and strips unsupported fields.
	assert.equal(seen[0].body["stream"], true);
	assert.equal(seen[0].body["stream_options"], undefined);
	assert.equal(seen[0].body["stop"], undefined);
	assert.equal(seen[0].body["prompt_cache_key"], "sess-1");
});

test("xAI HTTP rejects a previous response ID without dispatching upstream", async () => {
	let dispatched = false;
	const executor = createXaiExecutor({ fetch: async () => {
		dispatched = true;
		return sseResponse("data: [DONE]\n\n");
	} });
	const response = await executor.execute(call({ body: { input: "hi", previous_response_id: "resp_1" } }), ctx());
	assert.equal(response.status, 400);
	assert.match(await readAll(response), /previous_response_id/);
	assert.equal(dispatched, false);
});

test("api-key credentials use api.x.ai without chat-proxy headers", async () => {
	const seen: { url: string; headers: Record<string, string> }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push({ url, headers: init.headers });
		return sseResponse("data: [DONE]\n\n");
	};
	const executor = createXaiExecutor({ fetch: fetchImpl });
	await executor.execute(call(), ctx(API_KEY));
	assert.equal(seen[0].url, "https://api.x.ai/v1/responses");
	assert.equal(seen[0].headers["authorization"], "Bearer xai-key");
	assert.equal(seen[0].headers["x-xai-token-auth"], undefined);
});

test("using_api meta and custom base_url select the right endpoint", async () => {
	const seen: string[] = [];
	const fetchImpl: OAuthFetch = async (url) => {
		seen.push(url);
		return sseResponse("data: [DONE]\n\n");
	};
	const executor = createXaiExecutor({ fetch: fetchImpl });
	const usingApi: Credential = { ...OAUTH, meta: { using_api: "true" } };
	await executor.execute(call(), ctx(usingApi));
	assert.equal(seen[0], "https://api.x.ai/v1/responses");
	const custom: Credential = { ...OAUTH, meta: { base_url: "https://eu.api.x.ai/v1" } };
	await executor.execute(call(), ctx(custom));
	assert.equal(seen[1], "https://eu.api.x.ai/v1/responses");
});

test("a base_url outside xAI's hosts is refused before any request", async () => {
	const seen: string[] = [];
	const fetchImpl: OAuthFetch = async (url) => {
		seen.push(url);
		return sseResponse("data: [DONE]\n\n");
	};
	const executor = createXaiExecutor({ fetch: fetchImpl });
	const foreign: Credential = { ...OAUTH, meta: { base_url: "https://proxy.example.com/v1" } };
	await assert.rejects(executor.execute(call(), ctx(foreign)), /not an allowed https host/);
	assert.deepEqual(seen, []);
});

test("stream calls pass the SSE body through", async () => {
	const sse = 'data: {"type":"response.output_text.delta","delta":"hi"}\n\ndata: [DONE]\n\n';
	const fetchImpl: OAuthFetch = async () => sseResponse(sse);
	const executor = createXaiExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call({ stream: true }), ctx());
	assert.equal(await readAll(res), sse);
});

test("non-stream calls aggregate response.completed into JSON", async () => {
	const completed = { id: "resp_1", object: "response", status: "completed", output: [] };
	const sse = `data: {"type":"response.created","response":{"id":"resp_1"}}\n\ndata: ${JSON.stringify({ type: "response.completed", response: completed })}\n\ndata: [DONE]\n\n`;
	const fetchImpl: OAuthFetch = async () => sseResponse(sse);
	const executor = createXaiExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call({ stream: false }), ctx());
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("content-type"), "application/json");
	const body = JSON.parse(await readAll(res)) as Record<string, unknown>;
	assert.equal(body["id"], "resp_1");
	assert.equal(body["status"], "completed");
});

test("xAI aggregation classifies an explicitly named Responses error with no body type", async () => {
	const upstream = 'event: response.failed\r\ndata: {"response":{"error":\r\ndata: {"code":"invalid_prompt","message":"Prompt not accepted"}}}\r\n\r\n';
	const executor = createXaiExecutor({ fetch: async () => sseResponse(upstream) });
	const res = await executor.execute(call({ stream: false }), ctx());
	assert.equal(res.status, 400);
	assert.equal(JSON.parse(await readAll(res)).error.message, "Prompt not accepted");
});

test("non-2xx responses pass through untouched", async () => {
	const fetchImpl: OAuthFetch = async () => jsonErr(429, { error: "rate limited" });
	const executor = createXaiExecutor({ fetch: fetchImpl });
	const res = await executor.execute(call(), ctx());
	assert.equal(res.status, 429);
});

function jsonErr(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("listModels reads /models from the official API", async () => {
	const seen: { url: string; headers: Record<string, string> }[] = [];
	const fetchImpl: OAuthFetch = async (url, init) => {
		seen.push({ url, headers: init.headers });
		return jsonResponse(200, { data: [{ id: "grok-4" }, { id: "grok-3" }, { nope: true }] });
	};
	const executor = createXaiExecutor({ fetch: fetchImpl });
	const models = await executor.listModels(ctx(OAUTH));
	assert.deepEqual(models.map(String), ["grok-4", "grok-3"]);
	assert.equal(seen[0].url, "https://api.x.ai/v1/models");
	assert.equal(seen[0].headers["authorization"], "Bearer xai-at");
});
