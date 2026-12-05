import assert from "node:assert/strict";
import { test } from "node:test";
import { modelId } from "../../src/domain/ids.ts";
import { isModelQueueFull, queueRetryDelayMs } from "../../src/pipeline/queue-full.ts";
import { loadAccountState } from "../../src/storage/accounts.ts";
import {
	addAccount,
	chatBody,
	chatCompletion,
	collectSink,
	input,
	jsonUpstream,
	makeHarness,
	openAIChunk,
	SSE_DONE,
	sseUpstream,
	stubExecutor,
} from "./helpers.ts";

// Verbatim NVIDIA bodies seen in prod (2026-12-02..05).
const MAX_WAIT = 'router policy class "default" queue max_wait_ms limit reached (current=15000, limit=15000)';
const QUEUE_REQUESTS = 'router policy class "default" queue requests limit reached (current=144, limit=144)';

function queueFull(text = MAX_WAIT) {
	return jsonUpstream({ error: { message: text } }, { status: 503 });
}

function httpOutcome(status: number, bodyText: string) {
	return { kind: "http" as const, status, retryAfterMs: null, bodyText, upstreamResponse: null };
}

test("isModelQueueFull matches both NVIDIA router queue rejections", () => {
	assert.equal(isModelQueueFull(httpOutcome(503, JSON.stringify({ error: { message: MAX_WAIT } }))), true);
	assert.equal(isModelQueueFull(httpOutcome(503, QUEUE_REQUESTS)), true);
	assert.equal(isModelQueueFull(httpOutcome(503, "Service temporarily overloaded")), false);
	assert.equal(isModelQueueFull(httpOutcome(429, "rate limited")), false);
	assert.equal(isModelQueueFull({ kind: "network", message: MAX_WAIT }), false);
});

test("queueRetryDelayMs grows, caps, and jitters within half to full", () => {
	assert.equal(queueRetryDelayMs(0, () => 1), 2_000);
	assert.equal(queueRetryDelayMs(0, () => 0), 1_000);
	assert.equal(queueRetryDelayMs(1, () => 1), 4_000);
	assert.equal(queueRetryDelayMs(10, () => 1), 15_000);
});

test("a full model queue is retried on the same key without benching it", async (t) => {
	let n = 0;
	const executor = stubExecutor("nvidia", () => (++n <= 3 ? queueFull() : jsonUpstream(chatCompletion("finally"))));
	const h = makeHarness(t, [executor]);
	h.deps.queueRetryDelayMs = () => 0;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(executor.calls.length, 4);
	assert.equal(loadAccountState(h.db, "acct-a").models.get(modelId("test-model")), undefined);
});

test("queue-full retries are not capped by the 8-attempt limit", async (t) => {
	let n = 0;
	const executor = stubExecutor("nvidia", () => (++n <= 12 ? queueFull() : jsonUpstream(chatCompletion())));
	const h = makeHarness(t, [executor]);
	h.deps.queueRetryDelayMs = () => 0;
	for (const id of ["a", "b", "c"]) addAccount(h.db, h.secrets, { id, provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(executor.calls.length, 13);
});

test("an exhausted queue budget returns NVIDIA's 503", async (t) => {
	const executor = stubExecutor("nvidia", () => queueFull());
	const h = makeHarness(t, [executor]);
	h.deps.queueRetryDelayMs = () => 0;
	h.deps.queueRetryBudgetMs = 0;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 503);
	assert.match(JSON.stringify(res.body), /max_wait_ms limit reached/);
	assert.equal(executor.calls.length, 1);
});

test("a client disconnect during the queue backoff cancels the call", async (t) => {
	const executor = stubExecutor("nvidia", () => queueFull());
	const h = makeHarness(t, [executor]);
	h.deps.queueRetryDelayMs = () => 60_000;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const controller = new AbortController();

	const pending = h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), {}, controller.signal));
	await new Promise((resolve) => setTimeout(resolve, 20));
	controller.abort();
	assert.equal((await pending).kind, "cancelled");
	assert.equal(executor.calls.length, 1);
});

test("a streaming request gets keep-alives during the queue backoff", async (t) => {
	let n = 0;
	const executor = stubExecutor("nvidia", () => (++n === 1 ? queueFull() : sseUpstream(`${openAIChunk("hi")}${SSE_DONE}`)));
	const h = makeHarness(t, [executor]);
	h.deps.queueRetryDelayMs = () => 60;
	h.deps.keepAliveMs = 10;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true })), sink);
	assert.equal(res.kind, "done");
	assert.ok(sink.keepAlives >= 2, `keep-alives: ${sink.keepAlives}`);
});
