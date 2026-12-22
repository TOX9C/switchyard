import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createPipeline } from "../../src/pipeline/index.ts";
import type { UpstreamResponse } from "../../src/providers/types.ts";
import { readCall } from "../../src/logs/rows.ts";
import { loadAccountState } from "../../src/storage/accounts.ts";
import { accountId } from "../../src/domain/ids.ts";
import { createUsageTracker } from "../../src/routing/usage.ts";
import {
	addAccount, chatBody, chatCompletion, collectSink, input, jsonUpstream, makeHarness, openAIChunk, SSE_DONE, sseUpstream, stubExecutor, type StubCall,
} from "./helpers.ts";

const QUEUE_FULL = 'router policy class "default" queue max_wait_ms limit reached (current=15000, limit=15000)';
const answer = (text: string) => sseUpstream(openAIChunk(text) + SSE_DONE);
const silent = ({ signal }: StubCall) => new Promise<UpstreamResponse>((_, reject) => {
	signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});
const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(resolve, ms, value));

// Answers by order of arrival: handlers[0] serves the first key, and so on.
function race(t: TestContext, handlers: Array<(stub: StubCall) => UpstreamResponse | Promise<UpstreamResponse>>, provider = "nvidia", deps = {}) {
	let n = 0;
	const executor = stubExecutor(provider, (stub) => (handlers[n++] ?? (() => assert.fail("unexpected attempt")))(stub));
	const h = makeHarness(t, [executor]);
	for (const id of ["a", "b", "c"]) addAccount(h.db, h.secrets, { id, provider });
	const usage = createUsageTracker();
	const pipeline = createPipeline({ ...h.deps, usage, raceAfterMs: 20, ...deps });
	const sink = collectSink();
	const run = (signal?: AbortSignal) => pipeline.handleStream(input("openai-chat", chatBody(`${provider}/m`, { stream: true }), {}, signal), sink);
	const call = () => readCall(h.db, (h.db.prepare("SELECT id FROM calls").get() as { id: string }).id)!;
	const idle = () => assert.deepEqual(["a", "b", "c"].map((id) => usage.stats(accountId(id)).inFlight), [0, 0, 0]);
	return { ...h, executor, pipeline, sink, run, call, idle };
}

test("a second key answers when the first stays silent, and the client sees one answer", async (t) => {
	const r = race(t, [silent, () => answer("from second")]);
	await r.run();
	const [first, second] = r.executor.calls;
	assert.notEqual(first!.account.id, second!.account.id);
	assert.equal(first!.signal.aborted, true);
	const text = r.sink.events.map((e) => e.data).join("");
	assert.match(text, /from second/);
	const call = r.call();
	assert.equal(call.state, "done");
	assert.equal(call.accountId, second!.account.id);
	assert.deepEqual(call.attempts.map((a) => [a.accountId, a.failure, a.errorSummary]), [
		[first!.account.id, null, "Another key answered first"],
		[second!.account.id, null, null],
	]);
	r.idle();
});

test("a key that answers in time is never raced", async (t) => {
	const r = race(t, [() => answer("fast")]);
	await r.run();
	await after(40, null);
	assert.equal(r.executor.calls.length, 1);
	assert.equal(r.pipeline.timings?.races, 0);
});

test("the first key can still win, and its slower rival is dropped", async (t) => {
	const r = race(t, [() => after(60, answer("first")), silent]);
	await r.run();
	assert.match(r.sink.events.map((e) => e.data).join(""), /first/);
	assert.equal(r.call().accountId, r.executor.calls[0]!.account.id);
	assert.equal(r.executor.calls[1]!.signal.aborted, true);
	r.idle();
});

test("a rival's rate limit benches that key and leaves the other running", async (t) => {
	const r = race(t, [() => after(80, answer("first")), () => jsonUpstream({ error: "slow down" }, { status: 429 })]);
	await r.run();
	const [first, second] = r.executor.calls;
	assert.equal(r.call().accountId, first!.account.id);
	assert.equal(r.call().attempts[0]!.status, 429);
	assert.notEqual(r.call().attempts[0]!.benched, null);
	assert.equal(loadAccountState(r.db, first!.account.id).models.get("m" as never)?.retryAfter ?? null, null);
	assert.notDeepEqual(loadAccountState(r.db, second!.account.id), loadAccountState(r.db, accountId("c")));
	r.idle();
});

test("when both keys meet a full queue the request retries without benching either", async (t) => {
	const full = () => after(40, jsonUpstream({ error: { message: QUEUE_FULL } }, { status: 503 }));
	const r = race(t, [full, full, () => answer("later")], "nvidia", { retryBudgetMs: 5_000, retryDelayMs: () => 5 });
	await r.run();
	assert.equal(r.call().state, "done");
	assert.deepEqual(r.call().attempts.map((a) => [a.status, a.benched]), [[503, null], [503, null], [200, null]]);
	r.idle();
});

test("a rejected request ends the race instead of waiting for the other key", async (t) => {
	const r = race(t, [silent, () => jsonUpstream({ error: { message: "bad field" } }, { status: 400 })]);
	const result = await r.run();
	assert.equal(result.kind === "error" && result.status, 400);
	r.idle();
});

test("a client that leaves mid-race stops both keys", async (t) => {
	const r = race(t, [silent, silent]);
	const ctrl = new AbortController();
	setTimeout(() => ctrl.abort(), 60);
	await r.run(ctrl.signal);
	assert.equal(r.executor.calls.length, 2);
	assert.ok(r.executor.calls.every((c) => c.signal.aborted));
	assert.equal(r.call().state, "cancelled");
	r.idle();
});

test("two silent keys share one first-byte deadline", async (t) => {
	const r = race(t, [silent, silent], "nvidia", { firstByteTimeoutMs: 60, retryBudgetMs: 0 });
	const third = r.executor.calls;
	await r.run().catch(() => {});
	assert.deepEqual(r.call().attempts.slice(0, 2).map((a) => [a.failure, a.errorSummary]), [
		["network", "no response within 60ms"], ["network", "no response within 60ms"],
	]);
	assert.ok(third.length >= 2);
	r.idle();
});

test("with one key there is nobody to race", async (t) => {
	const executor = stubExecutor("nvidia", () => after(50, answer("only")));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "a", provider: "nvidia" });
	await createPipeline({ ...h.deps, raceAfterMs: 10 }).handleStream(input("openai-chat", chatBody("nvidia/m", { stream: true })), collectSink());
	assert.equal(executor.calls.length, 1);
});

test("other providers and JSON calls are not raced", async (t) => {
	const executor = stubExecutor("nvidia", () => after(40, jsonUpstream(chatCompletion())));
	const other = stubExecutor("other", () => after(40, answer("one")));
	const h = makeHarness(t, [executor, other]);
	for (const provider of ["nvidia", "other"]) for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { id: `${provider}-${id}`, provider });
	const { raceAfterMs } = await import("../../src/pipeline/deps.ts");
	assert.equal(raceAfterMs("other" as never), null);
	assert.equal(raceAfterMs("nvidia" as never), 5_000);
	await createPipeline({ ...h.deps, raceAfterMs: 5 }).handleJson(input("openai-chat", chatBody("nvidia/m")));
	assert.equal(executor.calls.length, 1);
	await createPipeline(h.deps).handleStream(input("openai-chat", chatBody("other/m", { stream: true })), collectSink());
	assert.equal(other.calls.length, 1);
});
