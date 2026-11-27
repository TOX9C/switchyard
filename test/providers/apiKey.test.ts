import assert from "node:assert/strict";
import { test } from "node:test";
import { modelId } from "../../src/domain/ids.ts";
import { createApiKeyExecutor } from "../../src/providers/apiKey.ts";
import { createCompatibleExecutor } from "../../src/providers/compatible.ts";
import { jsonResponse, pid, readBody, streamResponse, stubFetch, testCall, testContext } from "./helpers.ts";

function executorFor(fetchFn: ReturnType<typeof stubFetch>["fetchFn"], defaultProtocol: "openai-chat" | "openai-responses" | "anthropic" | "gemini" = "openai-chat") {
	return createCompatibleExecutor({
		provider: pid("amd"),
		baseUrl: "https://upstream.example.com/v1/",
		defaultProtocol,
		fetchFn,
	});
}

test("openai-chat posts to /chat/completions with bearer auth", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("data: {}\n\n"));
	const executor = executorFor(fetchFn);
	const call = testCall({ stream: true, body: { model: "m", messages: [] } });
	const res = await executor.execute(call, testContext());
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url, "https://upstream.example.com/v1/chat/completions");
	assert.equal(calls[0].init.method, "POST");
	assert.equal(calls[0].init.headers.authorization, "Bearer sk-test-key");
	assert.equal(calls[0].init.headers["content-type"], "application/json");
	assert.equal(calls[0].init.headers.accept, "text/event-stream");
	assert.equal(calls[0].init.headers["cache-control"], "no-cache");
	assert.equal(calls[0].init.headers["x-api-key"], undefined);
	const sent = JSON.parse(calls[0].init.body ?? "");
	assert.equal(sent.stream, true);
	assert.equal(res.status, 200);
	assert.equal(await readBody(res), "data: {}\n\n");
});

test("openai-chat non-stream omits SSE accept headers and forces stream false", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = executorFor(fetchFn);
	await executor.execute(testCall({ stream: false, body: { model: "m" } }), testContext());
	assert.equal(calls[0].init.headers.accept, undefined);
	assert.equal(calls[0].init.headers["cache-control"], undefined);
	assert.equal(JSON.parse(calls[0].init.body ?? "").stream, false);
});

test("openai-responses posts to /responses with bearer auth", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = executorFor(fetchFn, "openai-responses");
	assert.equal(executor.protocolFor(modelId("m")), "openai-responses");
	await executor.execute(testCall(), testContext());
	assert.equal(calls[0].url, "https://upstream.example.com/v1/responses");
	assert.equal(calls[0].init.headers.authorization, "Bearer sk-test-key");
});

test("anthropic posts to /messages with x-api-key and anthropic-version", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = executorFor(fetchFn, "anthropic");
	await executor.execute(testCall({ stream: true }), testContext());
	assert.equal(calls[0].url, "https://upstream.example.com/v1/messages");
	assert.equal(calls[0].init.headers["x-api-key"], "sk-test-key");
	assert.equal(calls[0].init.headers["anthropic-version"], "2023-06-01");
	assert.equal(calls[0].init.headers.authorization, undefined);
	assert.equal(calls[0].init.headers.accept, "text/event-stream");
});

test("gemini posts to /models/{model}:generateContent with x-goog-api-key", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = executorFor(fetchFn, "gemini");
	await executor.execute(testCall({ model: modelId("gemini-x"), stream: true }), testContext());
	assert.equal(calls[0].url, "https://upstream.example.com/v1/models/gemini-x:streamGenerateContent?alt=sse");
	assert.equal(calls[0].init.headers["x-goog-api-key"], "sk-test-key");
	assert.equal(calls[0].init.headers.authorization, undefined);
	const sent = JSON.parse(calls[0].init.body ?? "");
	assert.equal("stream" in sent, false);
});

test("gemini non-stream uses generateContent", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = executorFor(fetchFn, "gemini");
	await executor.execute(testCall({ model: modelId("gemini-x"), stream: false }), testContext());
	assert.equal(calls[0].url, "https://upstream.example.com/v1/models/gemini-x:generateContent");
});

test("streaming passthrough returns the same bytes and headers", async () => {
	const sse = 'event: message\ndata: {"a":1}\n\ndata: [DONE]\n\n';
	const { fetchFn } = stubFetch(() =>
		streamResponse(sse, { headers: { "content-type": "text/event-stream", "x-upstream": "yes" } }),
	);
	const executor = executorFor(fetchFn);
	const res = await executor.execute(testCall({ stream: true }), testContext());
	assert.equal(res.status, 200);
	assert.equal(res.headers.get("x-upstream"), "yes");
	assert.equal(await readBody(res), sse);
});

test("non-2xx responses are returned as-is", async () => {
	const { fetchFn } = stubFetch(() => streamResponse('{"error":"slow down"}', { status: 429 }));
	const executor = executorFor(fetchFn);
	const res = await executor.execute(testCall(), testContext());
	assert.equal(res.status, 429);
	assert.equal(await readBody(res), '{"error":"slow down"}');
});

test("listModels parses GET /models and maps ids", async () => {
	const { fetchFn, calls } = stubFetch(() => jsonResponse({ data: [{ id: "m1" }, { id: "m2" }, { nope: true }] }));
	const executor = executorFor(fetchFn);
	const models = await executor.listModels(testContext());
	assert.deepEqual(models.map(String), ["m1", "m2"]);
	assert.equal(calls[0].url, "https://upstream.example.com/v1/models");
	assert.equal(calls[0].init.method, "GET");
	assert.equal(calls[0].init.headers.authorization, "Bearer sk-test-key");
});

test("anthropic-default provider lists models with x-api-key", async () => {
	const { fetchFn, calls } = stubFetch(() => jsonResponse({ data: [{ id: "claude-x" }] }));
	const executor = executorFor(fetchFn, "anthropic");
	const models = await executor.listModels(testContext());
	assert.deepEqual(models.map(String), ["claude-x"]);
	assert.equal(calls[0].init.headers["x-api-key"], "sk-test-key");
	assert.equal(calls[0].init.headers["anthropic-version"], "2023-06-01");
});

test("listModels throws on non-2xx", async () => {
	const { fetchFn } = stubFetch(() => jsonResponse({ error: "nope" }, 500));
	const executor = executorFor(fetchFn);
	await assert.rejects(() => executor.listModels(testContext()), /500/);
});

test("createApiKeyExecutor honours a per-model route override", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = createApiKeyExecutor({
		provider: pid("custom"),
		providerBaseUrl: "https://main.example.com/v1",
		defaultProtocol: "openai-chat",
		routeFor: (model) =>
			model === modelId("special")
				? { baseUrl: "https://alt.example.com/v1", protocol: "anthropic" }
				: { baseUrl: "https://main.example.com/v1", protocol: "openai-chat" },
		fetchFn,
	});
	assert.equal(executor.protocolFor(modelId("special")), "anthropic");
	assert.equal(executor.protocolFor(modelId("plain")), "openai-chat");
	await executor.execute(testCall({ model: modelId("special") }), testContext());
	assert.equal(calls[0].url, "https://alt.example.com/v1/messages");
	assert.equal(calls[0].init.headers["x-api-key"], "sk-test-key");
});
