import { test } from "node:test";
import assert from "node:assert/strict";
import { filterTree, sortTree } from "../../ui/usage.ts";
import type { UsageStats, UsageTree } from "../../ui/types.ts";

const s = (requests: number, over: Partial<UsageStats> = {}): UsageStats => ({
	requests,
	inputTokens: requests * 10,
	outputTokens: requests,
	cachedInputTokens: 0,
	reasoningTokens: 0,
	unknownTokenRequests: 0,
	avgLatencyMs: null,
	avgTtftMs: null,
	tps: null,
	...over,
});

const TREE: UsageTree = {
	total: s(16),
	providers: [
		{
			id: "nvidia",
			label: "NVIDIA",
			stats: s(12),
			models: [
				{ model: "kimi-k3", stats: s(8, { tps: 20 }), accounts: [{ connectionId: "main", label: "main", stats: s(8) }] },
				{ model: "glm-5.3", stats: s(4, { tps: 90 }), accounts: [{ connectionId: "main", label: "main", stats: s(4) }] },
			],
		},
		{
			id: "antigravity",
			label: "Antigravity",
			stats: s(4),
			models: [{ model: "gemini-3-flash", stats: s(4), accounts: [{ connectionId: "a1", label: "jams@x.com", stats: s(4) }] }],
		},
	],
};

test("filterTree keeps matching models and their providers, case-insensitively", () => {
	const t = filterTree(TREE, { query: "GLM", provider: "all" });
	assert.deepEqual(t.providers.map((p) => [p.id, p.models.map((m) => m.model)]), [["nvidia", ["glm-5.3"]]]);
	assert.deepEqual(filterTree(TREE, { query: "", provider: "antigravity" }).providers.map((p) => p.id), ["antigravity"]);
	assert.deepEqual(filterTree(TREE, { query: "jams", provider: "all" }).providers.map((p) => p.id), ["antigravity"]);
	assert.equal(filterTree(TREE, { query: "nothing", provider: "all" }).providers.length, 0);
	assert.equal(filterTree(TREE, { query: "nvidia", provider: "all" }).providers[0]?.models.length, 2);
});

test("sortTree sorts every level; unknown values always go last", () => {
	const byTps = sortTree(TREE, "tps", "desc");
	assert.deepEqual(byTps.providers[0]?.models.map((m) => m.model), ["glm-5.3", "kimi-k3"]);
	const asc = sortTree(TREE, "requests", "asc");
	assert.deepEqual(asc.providers.map((p) => p.id), ["antigravity", "nvidia"]);
	// Nothing measured TTFT, so the requests tie-break decides.
	const ttft = sortTree(TREE, "ttft", "asc");
	assert.deepEqual(ttft.providers.map((p) => p.id), ["nvidia", "antigravity"]);
});
