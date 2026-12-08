import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createPipeline } from "../../src/pipeline/pipeline.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { createUsageTracker } from "../../src/routing/usage.ts";
import type { Executor } from "../../src/providers/types.ts";
import { accountId, modelId } from "../../src/domain/ids.ts";
import { isModelQueueFull, retryDelayMs } from "../../src/pipeline/retry-wait.ts";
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

function queueFull() {
	return jsonUpstream({ error: { message: MAX_WAIT } }, { status: 503 });
}

function overloaded() {
	return jsonUpstream({ error: { message: "Service temporarily overloaded" } }, { status: 529 });
}

function httpOutcome(status: number, bodyText: string) {
	return { kind: "http" as const, status, retryAfterMs: null, bodyText, upstreamResponse: null };
}

function harness(t: TestContext, executor: Executor, budgetMs = 60_000) {
	const h = makeHarness(t, [executor]);
	h.deps.retryBudgetMs = budgetMs;
	h.deps.retryDelayMs = () => 0;
	return h;
}

test("isModelQueueFull matches both NVIDIA router queue rejections", () => {
	assert.equal(isModelQueueFull(httpOutcome(503, JSON.stringify({ error: { message: MAX_WAIT } }))), true);
	assert.equal(isModelQueueFull(httpOutcome(503, QUEUE_REQUESTS)), true);
	assert.equal(isModelQueueFull(httpOutcome(503, "Service temporarily overloaded")), false);
	assert.equal(isModelQueueFull(httpOutcome(429, "rate limited")), false);
	assert.equal(isModelQueueFull({ kind: "network", message: MAX_WAIT }), false);
});

test("retryDelayMs grows, caps, and jitters within half to full", () => {
	assert.equal(retryDelayMs(0, () => 1), 2_000);
	assert.equal(retryDelayMs(0, () => 0), 1_000);
	assert.equal(retryDelayMs(1, () => 1), 4_000);
	assert.equal(retryDelayMs(10, () => 1), 15_000);
});

test("a full model queue is retried on the same key without benching it", async (t) => {
	let n = 0;
	const executor = stubExecutor("nvidia", () => (++n <= 3 ? queueFull() : jsonUpstream(chatCompletion("finally"))));
	const h = harness(t, executor);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(executor.calls.length, 4);
	assert.equal(loadAccountState(h.db, "acct-a").models.get(modelId("test-model")), undefined);
});

test("retries within the budget are not capped by the 8-attempt limit", async (t) => {
	let n = 0;
	const executor = stubExecutor("nvidia", () => (++n <= 12 ? queueFull() : jsonUpstream(chatCompletion())));
	const h = harness(t, executor);
	for (const id of ["a", "b", "c"]) addAccount(h.db, h.secrets, { id, provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(executor.calls.length, 13);
});

test("overload errors rotate keys, then wait out the benches and try again", async (t) => {
	let n = 0;
	// retry-after: 1 benches each key for 1 s, so the wait is short but real.
	const executor = stubExecutor("nvidia", () =>
		++n <= 2
			? jsonUpstream({ error: { message: "Service temporarily overloaded" } }, { status: 529, headers: { "retry-after": "1" } })
			: jsonUpstream(chatCompletion("later")),
	);
	const h = harness(t, executor);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	const ids = executor.calls.map((c) => c.account.id);
	assert.equal(ids.length, 3);
	assert.notEqual(ids[0], ids[1], "the second try switches keys");
});

test("a bench that outlasts the budget fails without waiting", async (t) => {
	const executor = stubExecutor("nvidia", () => overloaded());
	const h = harness(t, executor, 30_000);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const started = Date.now();
	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 529);
	assert.ok(Date.now() - started < 5_000);
});

test("a request error is still returned at once", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream({ error: { message: "bad body" } }, { status: 400 }));
	const h = harness(t, executor);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 400);
	assert.equal(executor.calls.length, 1);
});

test("with no budget left, a full queue fails after one round of keys", async (t) => {
	const executor = stubExecutor("nvidia", () => queueFull());
	const h = harness(t, executor, 0);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 503);
	assert.match(JSON.stringify(res.body), /max_wait_ms limit reached/);
	assert.equal(executor.calls.length, 2);
});

test("a client disconnect during a retry pause cancels the call", async (t) => {
	const executor = stubExecutor("nvidia", () => queueFull());
	const h = harness(t, executor);
	h.deps.retryDelayMs = () => 30_000;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const controller = new AbortController();

	const pending = h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), {}, controller.signal));
	await new Promise((resolve) => setTimeout(resolve, 20));
	controller.abort();
	assert.equal((await pending).kind, "cancelled");
	assert.equal(executor.calls.length, 1);
});

test("a streaming request gets keep-alives during a retry pause", async (t) => {
	let n = 0;
	const executor = stubExecutor("nvidia", () => (++n === 1 ? queueFull() : sseUpstream(`${openAIChunk("hi")}${SSE_DONE}`)));
	const h = harness(t, executor);
	h.deps.retryDelayMs = () => 60;
	h.deps.keepAliveMs = 10;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true })), sink);
	assert.equal(res.kind, "done");
	assert.ok(sink.keepAlives >= 2, `keep-alives: ${sink.keepAlives}`);
});

test("a failed attempt crossing the positive deadline cannot rotate to an untried key", async (t) => {
	let now = 1000;
	const executor = stubExecutor("nvidia", () => {
		now += 100;
		return overloaded();
	});
	const h = harness(t, executor, 100);
	const pipeline = createPipeline({ ...h.deps, now: () => now });
	for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { id, provider: "nvidia" });

	const result = await pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(result.kind === "json" && result.status, 529);
	assert.equal(executor.calls.length, 1);
});

test("a retry timer waking at the deadline cannot start another attempt", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	let tries = 0;
	const executor = stubExecutor("nvidia", () => (++tries === 1 ? queueFull() : jsonUpstream(chatCompletion())));
	const h = harness(t, executor, 100);
	h.deps.retryDelayMs = () => 25;
	h.deps.now = () => Date.now();
	const pipeline = createPipeline(h.deps);
	addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const pending = pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	await setImmediate();
	t.mock.timers.tick(100);
	const result = await pending;
	assert.equal(result.kind === "json" && result.status, 503);
	assert.equal(executor.calls.length, 1);
});

test("a blocked streaming slot times out with keep-alives without aborting active generation", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: 1000 });
	const generation = Promise.withResolvers<void>();
	const executor = stubExecutor("nvidia", async () => {
		await generation.promise;
		return jsonUpstream(chatCompletion());
	});
	const h = harness(t, executor, 100);
	h.deps.keepAliveMs = 10;
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	h.deps.now = () => Date.now();
	const usage = createUsageTracker();
	const pipeline = createPipeline({ ...h.deps, usage });
	addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const active = pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	const controller = new AbortController();
	const sink = collectSink();
	const blocked = pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true }), {}, controller.signal), sink);
	try {
		for (let i = 0; i < 4; i++) {
			t.mock.timers.tick(5);
			usage.noteFinish(accountId("unrelated"));
			await setImmediate();
		}
		assert.ok(sink.keepAlives >= 2, "unrelated slot wakes must not postpone the keep-alive");
		t.mock.timers.tick(80);
		const result = await Promise.race([blocked, setImmediate("still queued")]);
		assert.deepEqual(result, { kind: "done" });
		assert.match(JSON.stringify(sink.events), /all accounts .* are blocked/);
		assert.equal(executor.calls.length, 1);
	} finally {
		controller.abort();
		generation.resolve();
		await blocked;
	}
	const result = await active;
	assert.equal(result.kind === "json" && result.status, 200);
});
