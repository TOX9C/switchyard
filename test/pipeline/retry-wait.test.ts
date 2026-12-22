import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { createPipeline } from "../../src/pipeline/pipeline.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { createUsageTracker } from "../../src/routing/usage.ts";
import type { Executor } from "../../src/providers/types.ts";
import { accountId, modelId } from "../../src/domain/ids.ts";
import { isModelQueueFull, pauseAfterAttempt, retryDelayMs } from "../../src/pipeline/retry-wait.ts";
import { createAccountState, createModelState } from "../../src/domain/state.ts";
import { loadAccountState, saveAccountState } from "../../src/storage/accounts.ts";
import { setProviderModelEnabled, syncProviderModels, upsertProvider } from "../../src/storage/providers.ts";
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

const audioError = {
	type: "invalid_request_error", code: "invalid_value", param: "input",
	message: "Audio input is not supported by this model.",
};
const wav = { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==" };

test("Codex retries a rejected WAV on another account with the original tool output", async (t) => {
	const executor = stubExecutor("codex", () => executor.calls.length === 1
		? jsonUpstream({ error: audioError }, { status: 400 })
		: jsonUpstream({ id: "r", status: "completed", output: [] }), { protocol: "openai-responses" });
	const h = harness(t, executor);
	for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { id, provider: "codex" });
	const items = [{ type: "custom_tool_call_output", call_id: "call_clip", output: [wav] }];
	const result = await h.pipeline.handleJson(input("openai-responses", { model: "codex/gpt-6.3-astra", input: items }));
	assert.equal(result.kind === "json" && result.status, 200);
	assert.equal(executor.calls.length, 2);
	assert.notEqual(executor.calls[0].account.id, executor.calls[1].account.id);
	assert.deepEqual(executor.calls[1].call.body, { model: "gpt-6.3-astra", input: items, stream: false });
	assert.equal(loadAccountState(h.db, executor.calls[0].account.id).models.size, 0);
});

test("Codex tries each account once for unsupported audio and stops on other input errors", async (t) => {
	for (const [message, attempts] of [[audioError.message, 2], ["Invalid WAV data.", 1]] as const) {
		const executor = stubExecutor("codex", () => jsonUpstream({ error: { ...audioError, message } }, { status: 400 }),
			{ protocol: "openai-responses" });
		const h = harness(t, executor, 500);
		for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { id, provider: "codex" });
		const result = await h.pipeline.handleJson(input("openai-responses", {
			model: "codex/gpt-6.3-astra", input: [{ role: "user", content: [wav] }],
		}));
		assert.equal(result.kind === "json" && result.status, 400);
		assert.equal(executor.calls.length, attempts);
		assert.equal(new Set(executor.calls.map(c => c.account.id)).size, attempts);
	}
});

const usageLimit = { error: { type: "usage_limit_reached", message: "The usage limit has been reached" } };

test("Codex waits for a benched account that accepts audio after the others reject it", async (t) => {
	// Prod 2026-12-16: the only audio account hit its usage limit mid-thread.
	const executor = stubExecutor("codex", ({ account }) => account.id !== "audio"
		? jsonUpstream({ error: audioError }, { status: 400 })
		: executor.calls.length === 1
			? jsonUpstream(usageLimit, { status: 429, headers: { "retry-after": "1" } })
			: jsonUpstream({ id: "r", status: "completed", output: [] }), { protocol: "openai-responses" });
	const h = harness(t, executor);
	addAccount(h.db, h.secrets, { id: "audio", provider: "codex", priority: 0 });
	addAccount(h.db, h.secrets, { id: "text", provider: "codex", priority: 1 });
	const result = await h.pipeline.handleJson(input("openai-responses", {
		model: "codex/gpt-6.3-astra", input: [{ role: "user", content: [wav] }],
	}));
	assert.equal(result.kind === "json" && result.status, 200);
	assert.deepEqual(executor.calls.map(c => c.account.id), ["audio", "text", "audio"]);
});

test("Codex reports the usage limit, not unsupported audio, when the audio account outlasts the budget", async (t) => {
	const executor = stubExecutor("codex", ({ account }) => account.id === "audio"
		? jsonUpstream(usageLimit, { status: 429, headers: { "retry-after": "60" } })
		: jsonUpstream({ error: audioError }, { status: 400 }), { protocol: "openai-responses" });
	const h = harness(t, executor, 500);
	addAccount(h.db, h.secrets, { id: "audio", provider: "codex", priority: 0 });
	addAccount(h.db, h.secrets, { id: "text", provider: "codex", priority: 1 });
	const result = await h.pipeline.handleJson(input("openai-responses", {
		model: "codex/gpt-6.3-astra", input: [{ role: "user", content: [wav] }],
	}));
	assert.equal(result.kind === "json" && result.status, 429);
	assert.match(JSON.stringify(result.kind === "json" && result.body), /usage limit/);
	assert.deepEqual(executor.calls.map(c => c.account.id), ["audio", "text"]);
});

test("a Codex audio rejection respects strict session binding", async (t) => {
	const executor = stubExecutor("codex", () => jsonUpstream({ error: audioError }, { status: 400 }),
		{ protocol: "openai-responses" });
	const h = harness(t, executor);
	putSetting(h.db, "routing.rebindOn", "never");
	for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { id, provider: "codex" });
	const result = await h.pipeline.handleJson(input("openai-responses", {
		model: "codex/gpt-6.3-astra", input: [{ role: "user", content: [wav] }],
	}, { "x-session-id": "strict" }));
	assert.equal(result.kind === "json" && result.status, 400);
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

test("a pick rejected at the deadline does not bind a new session", async (t) => {
	let now = 1000;
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = harness(t, executor, 100);
	const usage = createUsageTracker();
	const stats = usage.stats;
	usage.stats = (id) => {
		now = 1100;
		return stats(id);
	};
	const pipeline = createPipeline({ ...h.deps, now: () => now, usage });
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });

	const result = await pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), { "x-session-id": "deadline" }));
	assert.equal(result.kind === "json" && result.status, 429);
	assert.equal(executor.calls.length, 0);
	assert.equal(h.bindings.size, 0);
});

test("a pick cancelled during selection does not extend the existing binding TTL", async (t) => {
	let now = 1000;
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = harness(t, executor);
	const usage = createUsageTracker();
	const bindings = createBindingCache({ ttlMs: () => 100 });
	const pipeline = createPipeline({ ...h.deps, now: () => now, usage, bindings });
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const request = (signal?: AbortSignal) => input("openai-chat", chatBody("nvidia/test-model"), { "x-session-id": "ttl" }, signal);
	await pipeline.handleJson(request());
	addAccount(h.db, h.secrets, { id: "b", provider: "nvidia", priority: -1 });

	const controller = new AbortController();
	const stats = usage.stats;
	usage.stats = (id) => {
		controller.abort();
		return stats(id);
	};
	now = 1050;
	assert.deepEqual(await pipeline.handleJson(request(controller.signal)), { kind: "cancelled" });
	usage.stats = stats;
	now = 1100;
	const result = await pipeline.handleJson(request());
	assert.equal(result.kind === "json" && result.status, 200);
	assert.deepEqual(executor.calls.map(({ account }) => account.id), ["a", "b"]);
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

for (const policy of ["any", "quota", "never"]) {
	test(`saturated binding under ${policy} keeps the original key for the next call`, async (t) => {
		const generation = Promise.withResolvers<void>();
		const executor = stubExecutor("nvidia", async ({ account }) => {
			if (executor.calls.length === 1) await generation.promise;
			return jsonUpstream(chatCompletion(account.id));
		});
		const h = harness(t, executor);
		putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
		putSetting(h.db, "routing.rebindOn", policy);
		addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
		const headers = { "x-session-id": "shared" };
		const request = (signal?: AbortSignal) => h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), headers, signal));
		const active = request();
		addAccount(h.db, h.secrets, { id: "b", provider: "nvidia", priority: -1 });
		const controller = new AbortController();
		const concurrent = request(controller.signal);
		try {
			const beforeRelease = await Promise.race([concurrent, setImmediate("queued")]);
			if (policy === "never") assert.equal(beforeRelease, "queued");
			else assert.equal(typeof beforeRelease === "object" && beforeRelease.kind === "json" && beforeRelease.status, 200);
			generation.resolve();
			const results = await Promise.all([active, concurrent]);
			assert.deepEqual(results.map((result) => result.kind === "json" && result.status), [200, 200]);
			const later = await request();
			assert.equal(later.kind === "json" && later.status, 200);
			assert.deepEqual(executor.calls.map(({ account }) => account.id), policy === "never" ? ["a", "a", "a"] : ["a", "b", "a"]);
		} finally {
			controller.abort();
			generation.resolve();
			await Promise.all([active, concurrent]);
		}
	});
}

test("a saturated strict binding still reports its quota bench", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const h = harness(t, executor, 100);
	const now = 1000;
	const usage = createUsageTracker();
	const pipeline = createPipeline({ ...h.deps, now: () => now, usage });
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	putSetting(h.db, "routing.rebindOn", "never");
	const bound = addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const request = (signal?: AbortSignal) => input("openai-chat", chatBody("nvidia/test-model"), { "x-session-id": "strict" }, signal);
	await pipeline.handleJson(request());
	usage.notePick(bound.id, now);
	saveAccountState(h.db, bound.id, createAccountState({
		models: [[modelId("test-model"), createModelState({ reason: "quota", retryAfter: now + 2000 })]],
	}), now);
	const controller = new AbortController();
	const pending = pipeline.handleJson(request(controller.signal));
	try {
		const result = await Promise.race([pending, setImmediate("queued")]);
		assert.equal(typeof result === "object" && result.kind === "json" && result.status, 429);
		assert.equal(typeof result === "object" && result.kind === "json" && result.retryAfterSeconds, 2);
	} finally {
		controller.abort();
		await pending;
	}
});

for (const status of [529, 429, 401, 404]) {
	test(`quota policy distinguishes transient failure from a durable bench (upstream ${status})`, async (t) => {
		const executor = stubExecutor("nvidia", () => executor.calls.length === 1
			? jsonUpstream({ error: { message: "fixture rejection" } }, { status })
			: jsonUpstream(chatCompletion()));
		const h = harness(t, executor, 0);
		const a = addAccount(h.db, h.secrets, { id: "a", provider: "nvidia", priority: -1 });
		addAccount(h.db, h.secrets, { id: "b", provider: "nvidia" });
		putSetting(h.db, "routing.rebindOn", "quota");
		const request = input("openai-chat", chatBody("nvidia/test-model"), { "x-session-id": "benched" });
		const first = await h.pipeline.handleJson(request);
		saveAccountState(h.db, a.id, createAccountState(), Date.now());
		const second = await h.pipeline.handleJson(request);
		assert.deepEqual([first, second].map((result) => result.kind === "json" && result.status), [200, 200]);
		assert.deepEqual(executor.calls.map(({ account }) => account.id), ["a", "b", status === 529 ? "a" : "b"]);
	});
}

test("a tried key can serve when its bench lifts while the other slot is still full", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	const executor = stubExecutor("nvidia", () => executor.calls.length === 1
		? jsonUpstream({ error: { message: "overloaded" } }, { status: 529, headers: { "retry-after": "1" } })
		: jsonUpstream(chatCompletion()));
	const h = harness(t, executor, 1500);
	h.deps.now = () => Date.now();
	h.deps.retryDelayMs = () => 2000;
	const usage = createUsageTracker();
	const pipeline = createPipeline({ ...h.deps, usage });
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const busy = addAccount(h.db, h.secrets, { id: "b", provider: "nvidia" });
	usage.notePick(busy.id, Date.now());
	const controller = new AbortController();
	const pending = pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), {}, controller.signal));
	try {
		await setImmediate();
		t.mock.timers.tick(1000);
		const result = await Promise.race([pending, setImmediate("queued")]);
		assert.equal(typeof result === "object" && result.kind === "json" && result.status, 200);
		assert.deepEqual(executor.calls.map(({ account }) => account.id), ["a", "a"]);
	} finally {
		controller.abort();
		await pending;
	}
});

test("retry backoff admits an already recovered key while the other slot stays full", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	const executor = stubExecutor("nvidia", () => executor.calls.length === 1
		? jsonUpstream({ error: { message: "overloaded" } }, { status: 529, headers: { "retry-after": "1" } })
		: jsonUpstream(chatCompletion()));
	const h = harness(t, executor, 100);
	h.deps.retryDelayMs = () => 25;
	const usage = createUsageTracker();
	const pipeline = createPipeline({ ...h.deps, now: Date.now, usage });
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	const tried = addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const busy = addAccount(h.db, h.secrets, { id: "b", provider: "nvidia" });
	usage.notePick(busy.id, Date.now());
	const controller = new AbortController();
	const pending = pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), {}, controller.signal));
	try {
		await setImmediate();
		t.mock.timers.tick(10);
		saveAccountState(h.db, tried.id, createAccountState(), Date.now());
		usage.noteFinish(accountId("unrelated"));
		await setImmediate();
		t.mock.timers.tick(10);
		usage.noteFinish(accountId("unrelated"));
		await setImmediate();
		assert.deepEqual(executor.calls.map(({ account }) => account.id), ["a"], "slot wakes must not bypass backoff");
		t.mock.timers.tick(15);
		const result = await Promise.race([pending, setImmediate("queued")]);
		assert.equal(typeof result === "object" && result.kind === "json" && result.status, 200);
		assert.deepEqual(executor.calls.map(({ account }) => account.id), ["a", "a"]);
	} finally {
		controller.abort();
		await pending;
	}
});

test("slot churn does not reset an armed retry deadline", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	const executor = stubExecutor("nvidia", () => executor.calls.length === 1
		? jsonUpstream({ error: { message: "overloaded" } }, { status: 529, headers: { "retry-after": "1" } })
		: jsonUpstream(chatCompletion()));
	const h = harness(t, executor, 100);
	h.deps.retryDelayMs = () => 25;
	const usage = createUsageTracker();
	const pipeline = createPipeline({ ...h.deps, now: Date.now, usage });
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	const tried = addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const busy = addAccount(h.db, h.secrets, { id: "b", provider: "nvidia" });
	usage.notePick(busy.id, Date.now());
	const controller = new AbortController();
	const pending = pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), {}, controller.signal));
	try {
		await setImmediate();
		saveAccountState(h.db, tried.id, createAccountState(), Date.now());
		usage.noteFinish(accountId("unrelated"));
		await setImmediate();
		t.mock.timers.tick(10);
		usage.notePick(tried.id, Date.now());
		usage.noteFinish(accountId("unrelated"));
		await setImmediate();
		t.mock.timers.tick(10);
		usage.noteFinish(tried.id);
		await setImmediate();
		t.mock.timers.tick(5);
		const result = await Promise.race([pending, setImmediate("queued")]);
		assert.equal(typeof result === "object" && result.kind === "json" && result.status, 200);
		assert.deepEqual(executor.calls.map(({ account }) => account.id), ["a", "a"]);
	} finally {
		controller.abort();
		await pending;
	}
});

for (const flag of ["provider", "model"]) {
	test(`disabling the ${flag} during retry backoff prevents another upstream attempt`, async (t) => {
		t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
		const executor = stubExecutor("nvidia", () => executor.calls.length === 1 ? queueFull() : jsonUpstream(chatCompletion()));
		const h = harness(t, executor, 100);
		h.deps.retryDelayMs = () => 25;
		h.deps.now = () => Date.now();
		const pipeline = createPipeline(h.deps);
		addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
		const model = modelId("test-model");
		syncProviderModels(h.db, "nvidia", [model]);
		const pending = pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
		await setImmediate();
		if (flag === "provider") upsertProvider(h.db, { id: "nvidia", enabled: false });
		else setProviderModelEnabled(h.db, "nvidia", model, false);
		t.mock.timers.tick(25);
		const result = await pending;
		assert.equal(result.kind === "json" && result.status, 404);
		assert.equal(executor.calls.length, 1);
	});
}

test("provider disable rejects a queued slot without interrupting the admitted generation", async (t) => {
	const generation = Promise.withResolvers<void>();
	const executor = stubExecutor("nvidia", async () => {
		await generation.promise;
		return jsonUpstream(chatCompletion());
	});
	const h = harness(t, executor);
	putSetting(h.db, "routing.maxConcurrent.nvidia", 1);
	addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const request = input("openai-chat", chatBody("nvidia/test-model"));
	const active = h.pipeline.handleJson(request);
	const pending = h.pipeline.handleJson(request);
	upsertProvider(h.db, { id: "nvidia", enabled: false });
	generation.resolve();
	const [done, rejected] = await Promise.all([active, pending]);
	assert.equal(done.kind === "json" && done.status, 200);
	assert.equal(rejected.kind === "json" && rejected.status, 404);
	assert.equal(executor.calls.length, 1);
});

test("NVIDIA shares the model's retry hint across calls without holding slots or delaying other models", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	const executor = stubExecutor("nvidia", () => executor.calls.length === 1
		? jsonUpstream({ error: { message: MAX_WAIT } }, { status: 503, headers: { "Retry-After": "2" } })
		: jsonUpstream(chatCompletion()));
	const h = harness(t, executor, 5000);
	addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	const pipeline = createPipeline({ ...h.deps, now: () => Date.now(), retryDelayMs: () => 25 });
	const request = (model: string, signal?: AbortSignal) =>
		pipeline.handleJson(input("openai-chat", chatBody("nvidia/" + model), {}, signal));
	const first = request("busy");
	await setImmediate();
	const second = request("busy");
	const controller = new AbortController();
	const third = request("busy", controller.signal);
	controller.abort();
	assert.equal((await third).kind, "cancelled");
	assert.equal((await request("other")).kind, "json");
	t.mock.timers.tick(1999);
	await setImmediate();
	assert.deepEqual(executor.calls.map(c => c.call.model), ["busy", "other"]);
	t.mock.timers.tick(1);
	for (const result of await Promise.all([first, second])) assert.equal(result.kind === "json" && result.status, 200);
	assert.equal(executor.calls.length, 4);
	assert.equal(pipeline.timings?.sharedWaits, 2);
	assert.equal(pipeline.timings?.queueRejections, 1);
});

test("a queue hint longer than the admission budget stops rotation and informs followers", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		jsonUpstream({ error: { message: MAX_WAIT } }, { status: 503, headers: { "Retry-After": "30" } }));
	const h = harness(t, executor, 1000);
	for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { id, provider: "nvidia" });
	for (let i = 0; i < 2; i++) {
		const result = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
		assert.equal(result.kind === "json" && result.status, 503);
		assert.equal(result.kind === "json" && result.retryAfterSeconds, 30);
	}
	assert.equal(executor.calls.length, 1);
});

test("a pause counts the time the attempt already spent failing", () => {
	assert.equal(pauseAfterAttempt(8_000, 0), 8_000);
	assert.equal(pauseAfterAttempt(8_000, 5_000), 3_000);
	assert.equal(pauseAfterAttempt(15_000, 15_000), 1_000);
	assert.equal(pauseAfterAttempt(0, 0), 0);
});

test("a dropped connection retries the same key without benching it", async (t) => {
	for (const provider of ["nvidia", "codex"]) {
		const executor = stubExecutor(provider, () => {
			if (executor.calls.length <= 2) throw new TypeError("fetch failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
			return jsonUpstream(chatCompletion());
		});
		const h = harness(t, executor);
		for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { id, provider });
		const result = await h.pipeline.handleJson(input("openai-chat", chatBody(`${provider}/test-model`)));
		assert.equal(result.kind === "json" && result.status, 200);
		assert.equal(new Set(executor.calls.map((c) => c.account.id)).size, 1);
		assert.equal(executor.calls.length, 3);
		assert.equal(loadAccountState(h.db, executor.calls[0].account.id).models.size, 0);
		const { error_summary } = h.db.prepare("SELECT error_summary FROM call_attempts WHERE ordinal = 0").get() as { error_summary: string };
		assert.equal(error_summary, "fetch failed (ECONNRESET)");
	}
});

test("a Codex overload with a long retry hint is tried again after 15 s", async (t) => {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
	const executor = stubExecutor("codex", () => executor.calls.length === 1
		? jsonUpstream({ error: { message: "Our servers are currently overloaded." } }, { status: 503, headers: { "retry-after": "331" } })
		: jsonUpstream({ id: "r", status: "completed", output: [] }), { protocol: "openai-responses" });
	const h = harness(t, executor);
	addAccount(h.db, h.secrets, { id: "a", provider: "codex" });
	const pipeline = createPipeline({ ...h.deps, now: () => Date.now() });
	const pending = pipeline.handleJson(input("openai-responses", { model: "codex/test-model", input: "hi" }));
	await setImmediate();
	t.mock.timers.tick(14_999);
	await setImmediate();
	assert.equal(executor.calls.length, 1);
	t.mock.timers.tick(1);
	const result = await pending;
	assert.equal(result.kind === "json" && result.status, 200);
	assert.equal(executor.calls.length, 2);
});

test("a model the endpoint does not have fails at once instead of trying every key", async (t) => {
	for (const [status, body, attempts] of [
		[404, "404 page not found", 1],
		[410, JSON.stringify({ title: "Gone", detail: "The model has reached its end of life" }), 1],
		[404, JSON.stringify({ detail: "Function not found for account" }), 3],
	] as const) {
		const executor = stubExecutor("nvidia", () => ({ status, headers: new Headers(), body: new Response(body).body }));
		const h = harness(t, executor, 500);
		for (const id of ["a", "b", "c"]) addAccount(h.db, h.secrets, { id, provider: "nvidia" });
		const result = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
		assert.equal(result.kind === "json" && result.status, status);
		assert.equal(executor.calls.length, attempts, body);
	}
});
