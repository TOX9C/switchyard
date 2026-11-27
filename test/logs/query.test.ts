import assert from "node:assert/strict";
import { test } from "node:test";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { getCallDetail, getCallFacets, listCalls } from "../../src/logs/query.ts";
import type { TokenBreakdown } from "../../src/domain/usage.ts";
import { makeArtifact, makeCall, tempDirs, testAttempt } from "./helpers.ts";

const TOKENS: TokenBreakdown = {
	quality: "complete",
	total: 120,
	input: { total: 100, uncached: 80, cacheRead: 20, cacheWrite: 0 },
	output: { total: 20, nonReasoning: 15, reasoning: 5 },
	unclassified: 0,
};

async function seedCalls(t: import("node:test").TestContext) {
	const { db, dataDir } = tempDirs(t);
	const base = 1_700_000_000_000;
	// Pin "now" just after the seeded calls so the throttled retention pass that
	// finish() schedules cannot age them out.
	const recorder = createCallRecorder({ db, dataDir, now: () => base + 100_000 });

	const running = makeCall({ id: "q-running", state: "streaming", startedAt: base, provider: providerId("nvidia"), model: modelId("nvidia/m1"), client: "omp", sessionId: "sess-1", accountId: accountId("a1"), accountLabel: "Alpha" });
	recorder.begin(running);

	const failed = makeCall({ id: "q-failed", state: "failed", startedAt: base + 1000, endedAt: base + 2000, provider: providerId("agy"), model: modelId("agy/m2"), client: "claude", sessionId: "sess-1", failure: "upstream_http", errorSummary: "boom happened", status: 500 });
	recorder.begin(failed);

	const cancelled = makeCall({ id: "q-cancelled", state: "cancelled", startedAt: base + 3000, endedAt: base + 4000, provider: providerId("opencode-go"), model: modelId("oc/m3") });
	recorder.begin(cancelled);

	const done1 = makeCall({ id: "q-done-1", state: "done", startedAt: base + 5000, endedAt: base + 9000, firstByteAt: base + 6000, provider: providerId("nvidia"), model: modelId("nvidia/m1"), client: "omp", sessionId: "sess-1", accountId: accountId("a1"), accountLabel: "Alpha", tokens: TOKENS, status: 200 });
	recorder.begin(done1);
	recorder.addAttempt(done1.id, testAttempt({ startedAt: base + 5000, endedAt: base + 9000, status: 200 }));
	recorder.finish(done1.id, { state: "done" }, makeArtifact());

	const done2 = makeCall({ id: "q-done-2", state: "done", startedAt: base + 10_000, endedAt: base + 12_000, provider: providerId("opencode-go"), model: modelId("oc/m3"), client: "codex", tokens: { ...TOKENS, total: 60, output: { total: 10, nonReasoning: 10, reasoning: 0 } } });
	recorder.begin(done2);
	recorder.finish(done2.id, { state: "done" }, makeArtifact());

	await recorder.flush();
	return { db, dataDir, recorder };
}

test("filters: running, failed, and field filters", async (t) => {
	const { db } = await seedCalls(t);

	const running = listCalls(db, { state: "running" });
	assert.deepEqual(running.calls.map((c) => c.id), ["q-running"]);

	const failed = listCalls(db, { state: "failed" });
	assert.deepEqual(failed.calls.map((c) => c.id).sort(), ["q-cancelled", "q-failed"]);

	const byProvider = listCalls(db, { provider: "nvidia" });
	assert.deepEqual(byProvider.calls.map((c) => c.id).sort(), ["q-done-1", "q-running"]);

	const byModel = listCalls(db, { model: "agy" });
	assert.deepEqual(byModel.calls.map((c) => c.id), ["q-failed"]);

	const byAccount = listCalls(db, { account: "Alpha" });
	assert.deepEqual(byAccount.calls.map((c) => c.id).sort(), ["q-done-1", "q-running"]);

	const byClient = listCalls(db, { client: "codex" });
	assert.deepEqual(byClient.calls.map((c) => c.id), ["q-done-2"]);

	const bySession = listCalls(db, { session: "sess-1" });
	assert.deepEqual(bySession.calls.map((c) => c.id).sort(), ["q-done-1", "q-failed", "q-running"]);

	const byText = listCalls(db, { q: "boom" });
	assert.deepEqual(byText.calls.map((c) => c.id), ["q-failed"]);
	const byId = listCalls(db, { q: "q-done-2" });
	assert.deepEqual(byId.calls.map((c) => c.id), ["q-done-2"]);

	assert.equal(listCalls(db, { state: "done" }).total, 2);
	assert.equal(listCalls(db, {}).total, 5);
	db.close();
});

test("sort by duration, tps and tokens", async (t) => {
	const { db } = await seedCalls(t);
	const base = 1_700_000_000_000;

	const byDuration = listCalls(db, { sort: "duration", order: "desc", now: base + 20_000 });
	// running call has the largest live duration (now - startedAt)
	assert.equal(byDuration.calls[0]?.id, "q-running");

	const byTps = listCalls(db, { sort: "tps", order: "desc" });
	// only q-done-1 has firstByteAt + output tokens
	assert.equal(byTps.calls[0]?.id, "q-done-1");
	assert.equal(byTps.calls[0]?.tps, 20 / 3);

	const byTokens = listCalls(db, { sort: "tokens", order: "desc" });
	assert.equal(byTokens.calls[0]?.id, "q-done-1");
	assert.equal(byTokens.calls[1]?.id, "q-done-2");

	const asc = listCalls(db, { sort: "time", order: "asc" });
	assert.equal(asc.calls[0]?.id, "q-running");
	assert.equal(asc.calls.at(-1)?.id, "q-done-2");
	db.close();
});

test("facets list distinct providers, models, accounts and clients", async (t) => {
	const { db } = await seedCalls(t);
	const facets = getCallFacets(db);
	assert.deepEqual(facets.providers, ["agy", "nvidia", "opencode-go"]);
	assert.deepEqual(facets.models, ["agy/m2", "nvidia/m1", "oc/m3"]);
	assert.deepEqual(facets.accounts, [{ id: "a1", label: "Alpha" }]);
	assert.deepEqual(facets.clients, ["claude", "codex", "omp"]);
	db.close();
});

test("detail returns call, attempts, artifact and session neighbors", async (t) => {
	const { db, dataDir } = await seedCalls(t);
	const detail = getCallDetail(db, dataDir, "q-done-1");
	assert.ok(detail);
	assert.equal(detail.call.id, "q-done-1");
	assert.equal(detail.call.tokens?.total, 120);
	assert.equal(detail.artifactState, "ready");
	assert.ok(detail.artifact);
	assert.equal(detail.artifact?.attempts.length, 1);
	assert.equal(detail.prev?.id, "q-failed");
	assert.equal(detail.next, null);

	const middle = getCallDetail(db, dataDir, "q-failed");
	assert.equal(middle?.prev?.id, "q-running");
	assert.equal(middle?.next?.id, "q-done-1");

	const noSession = getCallDetail(db, dataDir, "q-done-2");
	assert.equal(noSession?.prev, null);
	assert.equal(noSession?.next, null);

	assert.equal(getCallDetail(db, dataDir, "missing"), null);
	db.close();
});
