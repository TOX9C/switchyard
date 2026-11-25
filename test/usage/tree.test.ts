import { test } from "node:test";
import assert from "node:assert/strict";
import { buildUsageTree, type UsageDetailRow } from "../../src/usage/tree.ts";

const row = (over: Partial<UsageDetailRow>): UsageDetailRow => ({
	providerId: "nvidia",
	providerLabel: "NVIDIA",
	connectionId: "main",
	connectionLabel: "main",
	model: "m",
	requests: 1,
	inputTokens: 10,
	outputTokens: 5,
	cachedInputTokens: 0,
	reasoningTokens: 0,
	unknownTokenRequests: 0,
	latencyMsSum: 0,
	latencyCount: 0,
	ttftMsSum: 0,
	ttftCount: 0,
	genMsSum: 0,
	genOutputTokens: 0,
	...over,
});

test("tree groups provider > model > account, ranked by requests", () => {
	const t = buildUsageTree([
		row({ providerId: "amd", providerLabel: "amd", model: "x", requests: 3 }),
		row({ model: "a", requests: 5, connectionId: "k1" }),
		row({ model: "a", requests: 7, connectionId: "k2" }),
		row({ model: "b", requests: 20 }),
	]);
	assert.deepEqual(t.providers.map((p) => [p.id, p.stats.requests]), [["nvidia", 32], ["amd", 3]]);
	const nv = t.providers[0]!;
	assert.deepEqual(nv.models.map((m) => [m.model, m.stats.requests]), [["b", 20], ["a", 12]]);
	assert.deepEqual(nv.models[1]!.accounts.map((a) => [a.connectionId, a.stats.requests]), [["k2", 7], ["k1", 5]]);
	assert.equal(t.total.requests, 35);
});

test("speed is exact: averages from sums, TPS from generation time, unknown stays null", () => {
	const t = buildUsageTree([
		row({ latencyMsSum: 3000, latencyCount: 2, ttftMsSum: 500, ttftCount: 1, genMsSum: 2000, genOutputTokens: 100 }),
		row({ model: "n", latencyMsSum: 0, latencyCount: 0 }),
	]);
	const m = t.providers[0]!.models.find((x) => x.model === "m")!;
	assert.equal(m.stats.avgLatencyMs, 1500);
	assert.equal(m.stats.avgTtftMs, 500);
	assert.equal(m.stats.tps, 50);
	const n = t.providers[0]!.models.find((x) => x.model === "n")!;
	assert.equal(n.stats.avgLatencyMs, null);
	assert.equal(n.stats.tps, null);
	assert.equal(t.providers[0]!.stats.avgLatencyMs, 1500);
});

test("timingFor measures streams fully and non-streams by request time only", async () => {
	const { timingFor } = await import("../../src/pipeline/execute.ts");
	assert.deepEqual(timingFor(1000, 1400, 3400, 80), { latencyMs: 2400, ttftMs: 400, genMs: 2000, genOutputTokens: 80 });
	assert.deepEqual(timingFor(1000, null, 2500, 80), { latencyMs: 1500, ttftMs: null, genMs: null, genOutputTokens: null });
});
