import assert from "node:assert/strict";
import { test } from "node:test";
import { createOpencodeExecutor, OPENCODE_GO_BASE_URL, OPENCODE_ZEN_BASE_URL } from "../../src/providers/opencode.ts";
import { mid, readBody, streamResponse, stubFetch, testCall, testContext } from "./helpers.ts";

function goExecutor(fetchFn: ReturnType<typeof stubFetch>["fetchFn"]) {
	return createOpencodeExecutor({ fetchFn, variant: "go" });
}

function zenExecutor(fetchFn: ReturnType<typeof stubFetch>["fetchFn"]) {
	return createOpencodeExecutor({ fetchFn, variant: "zen" });
}

test("opencode-go routes anthropic-override models to /messages on the go base", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = goExecutor(fetchFn);
	assert.equal(executor.protocolFor(mid("minimax-m3")), "anthropic");
	await executor.execute(testCall({ model: mid("minimax-m3"), stream: true }), testContext());
	assert.equal(calls[0].url, `${OPENCODE_GO_BASE_URL}/messages`);
	assert.equal(calls[0].init.headers["x-api-key"], "sk-test-key");
	assert.equal(calls[0].init.headers["anthropic-version"], "2023-06-01");
});

test("opencode-go routes responses-override models to /responses", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = goExecutor(fetchFn);
	assert.equal(executor.protocolFor(mid("grok-4.5")), "openai-responses");
	await executor.execute(testCall({ model: mid("grok-4.5") }), testContext());
	assert.equal(calls[0].url, `${OPENCODE_GO_BASE_URL}/responses`);
	assert.equal(calls[0].init.headers.authorization, "Bearer sk-test-key");
});

test("opencode-go routes gemini-4-argon to the inference host on the gemini wire", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = goExecutor(fetchFn);
	assert.equal(executor.protocolFor(mid("gemini-4-argon")), "gemini");
	await executor.execute(testCall({ model: mid("gemini-4-argon"), stream: false }), testContext());
	assert.equal(calls[0].url, "https://opencode.ai/inference/go/v1/models/gemini-4-argon:generateContent");
	assert.equal(calls[0].init.headers["x-goog-api-key"], "sk-test-key");
});

test("opencode-zen routes its own override tables and defaults to openai-chat", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = zenExecutor(fetchFn);
	assert.equal(executor.protocolFor(mid("gpt-5.6-sol")), "openai-responses");
	assert.equal(executor.protocolFor(mid("qwen3.5-plus")), "anthropic");
	assert.equal(executor.protocolFor(mid("some-other-model")), "openai-chat");
	await executor.execute(testCall({ model: mid("some-other-model") }), testContext());
	assert.equal(calls[0].url, `${OPENCODE_ZEN_BASE_URL}/chat/completions`);
});

test("opencode-go does not apply zen-only overrides", async () => {
	const { fetchFn } = stubFetch(() => streamResponse("{}"));
	const executor = goExecutor(fetchFn);
	// gpt-5.6-sol is a zen responses override; on go it stays openai-chat.
	assert.equal(executor.protocolFor(mid("gpt-5.6-sol")), "openai-chat");
	// muse-spark-1.2 (non-contributor) is zen-only.
	assert.equal(executor.protocolFor(mid("muse-spark-1.2")), "openai-chat");
});

test("opencode sends stable session id and a fresh request id per call", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = goExecutor(fetchFn);
	const ctx = testContext();
	await executor.execute(testCall(), ctx);
	await executor.execute(testCall(), ctx);
	const first = calls[0].init.headers["x-opencode-session"];
	const second = calls[1].init.headers["x-opencode-session"];
	assert.equal(first, second);
	assert.match(first ?? "", /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
	const req1 = calls[0].init.headers["x-opencode-request"];
	const req2 = calls[1].init.headers["x-opencode-request"];
	assert.match(req1 ?? "", /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
	assert.notEqual(req1, req2);
});

test("opencode listModels hits the provider base /models with bearer auth", async () => {
	const { fetchFn, calls } = stubFetch(() => ({
		status: 200,
		headers: new Headers({ "content-type": "application/json" }),
		body: null,
		text: async () => JSON.stringify({ data: [{ id: "grok-4.5" }, { id: "minimax-m3" }] }),
	}));
	const executor = goExecutor(fetchFn);
	const models = await executor.listModels(testContext());
	assert.deepEqual(models.map(String), ["grok-4.5", "minimax-m3"]);
	assert.equal(calls[0].url, `${OPENCODE_GO_BASE_URL}/models`);
	assert.equal(calls[0].init.headers.authorization, "Bearer sk-test-key");
});
