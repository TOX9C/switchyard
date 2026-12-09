import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TokenBreakdown } from "../../src/domain/usage.ts";
import { openDb } from "../../src/storage/db.ts";
import { recordCall } from "../../src/usage/rollup.ts";
import { queryUsage, type UsageGroupNode } from "../../src/usage/query.ts";
import type { PriceBook } from "../../src/pricing/pricing.ts";

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0); // Jan 15 2026, noon UTC

const breakdown: TokenBreakdown = {
	quality: "complete",
	total: 16,
	input: { total: 10, uncached: 6, cacheRead: 4, cacheWrite: 0 },
	output: { total: 6, nonReasoning: 1, reasoning: 5 },
	unclassified: 0,
};

// $1/M uncached+cacheRead, $2/M cacheWrite+nonReasoning, $4/M reasoning.
const BOOK: PriceBook = {
	source: "test",
	fetchedAt: "",
	models: { llama: { input: 1, cacheRead: 0.5, cacheWrite: 2, output: 2, reasoning: 4 } },
	aliases: {},
};

function call(overrides: Partial<Parameters<typeof recordCall>[1]> = {}) {
	return {
		now: NOW,
		provider: "nvidia",
		accountId: "nvidia--main--key-a",
		model: "llama",
		clientProtocol: "openai-chat",
		ok: true,
		tokens: breakdown,
		latencyMs: 1000,
		ttftMs: 200,
		genMs: 800,
		...overrides,
	};
}

function setup() {
	return openDb(":memory:");
}

function flatten(node: UsageGroupNode): UsageGroupNode[] {
	return [node, ...node.children.flatMap(flatten)];
}

test("empty database reports zero counts and null metrics", () => {
	const db = setup();
	const report = queryUsage(db, "all", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	assert.equal(report.fromDay, null);
	assert.equal(report.toDay, null);
	assert.equal(report.bucket, "day");
	assert.equal(report.totals.requests, 0);
	assert.equal(report.totals.tokensPerSecond, null);
	assert.equal(report.totals.meanTtftMs, null);
	assert.equal(report.totals.meanLatencyMs, null);
	assert.equal(report.totals.cost.usd, null);
	assert.deepEqual(report.groups, []);
	assert.deepEqual(report.series, []);
	db.close();
});

test("totals aggregate tokens, timing and quality counters", () => {
	const db = setup();
	recordCall(db, call(), { timeZone: "UTC" });
	recordCall(db, call({ ok: false, tokens: null, latencyMs: 500, ttftMs: null, genMs: null }), { timeZone: "UTC" });

	const report = queryUsage(db, "today", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	assert.equal(report.range, "today");
	assert.equal(report.bucket, "hour");
	assert.equal(report.fromDay, "2026-01-15");
	assert.equal(report.toDay, "2026-01-15");

	const t = report.totals;
	assert.equal(t.requests, 2);
	assert.equal(t.failures, 1);
	assert.equal(t.input.total, 10);
	assert.equal(t.input.uncached, 6);
	assert.equal(t.input.cacheRead, 4);
	assert.equal(t.output.total, 6);
	assert.equal(t.output.reasoning, 5);
	assert.equal(t.unknownUsageRequests, 1);
	// TPS: only the successful call contributes gen time (800ms, 6 output tokens).
	assert.equal(t.tokensPerSecond, 6 / 0.8);
	// Mean latency over both calls; TTFT only over the one measured call.
	assert.equal(t.meanLatencyMs, 750);
	assert.equal(t.meanTtftMs, 200);
	db.close();
});

test("groups nest provider -> model -> account", () => {
	const db = setup();
	recordCall(db, call(), { timeZone: "UTC" });
	recordCall(db, call({ provider: "agy", accountId: "agy--p--oauth", model: "claude" }), { timeZone: "UTC" });
	recordCall(db, call({ accountId: "nvidia--main--key-b" }), { timeZone: "UTC" });

	const report = queryUsage(db, "today", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	// Default sort is tokens desc: nvidia has two calls' worth of tokens.
	const providers = report.groups.map((g) => [g.key, g.requests]);
	assert.deepEqual(providers, [
		["nvidia", 2],
		["agy", 1],
	]);

	const nvidia = report.groups.find((g) => g.key === "nvidia");
	assert.ok(nvidia);
	const modelKeys = nvidia.children.map((m) => m.key);
	assert.deepEqual(modelKeys, ["nvidia/llama"]);
	const accounts = nvidia.children[0]!.children.map((a) => [a.key, a.requests]);
	assert.deepEqual(accounts, [
		["nvidia--main--key-b", 1],
		["nvidia--main--key-a", 1],
	]);
	db.close();
});

test("range 7d covers today plus six prior days and excludes older", () => {
	const db = setup();
	recordCall(db, call({ now: NOW }), { timeZone: "UTC" }); // Jan 15
	recordCall(db, call({ now: Date.UTC(2026, 0, 9, 23, 30) }), { timeZone: "UTC" }); // Jan 9, inside
	recordCall(db, call({ now: Date.UTC(2026, 0, 8, 23, 30) }), { timeZone: "UTC" }); // Jan 8, outside

	const report = queryUsage(db, "7d", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	assert.equal(report.fromDay, "2026-01-09");
	assert.equal(report.toDay, "2026-01-15");
	assert.equal(report.totals.requests, 2);
	assert.equal(report.bucket, "day");
	// Daily series fills the empty days inside the window.
	assert.equal(report.series.length, 7);
	assert.equal(report.series[0]!.at, "2026-01-09");
	assert.equal(report.series.at(-1)!.at, "2026-01-15");
	db.close();
});

test("range 30d window and all range have no lower bound", () => {
	const db = setup();
	recordCall(db, call({ now: NOW }), { timeZone: "UTC" });
	recordCall(db, call({ now: Date.UTC(2025, 0, 1, 12) }), { timeZone: "UTC" }); // >30d ago

	const month = queryUsage(db, "30d", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	assert.equal(month.fromDay, "2025-12-17");
	assert.equal(month.totals.requests, 1);

	const all = queryUsage(db, "all", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	assert.equal(all.fromDay, null);
	assert.equal(all.totals.requests, 2);
	db.close();
});

function insertCallRow(db: DatabaseSync, startedAt: number, state = "done", accountId: string | null = "nvidia--main--key-a"): void {
	db.prepare(
		`INSERT INTO calls(id, state, started_at, ended_at, client, client_protocol, stream,
			provider, model, account_id, tokens_quality, tokens_total,
			tokens_input_total, tokens_input_uncached, tokens_input_cache_read, tokens_input_cache_write,
			tokens_output_total, tokens_output_non_reasoning, tokens_output_reasoning, tokens_unclassified)
		VALUES(?, ?, ?, ?, 'test', 'openai-chat', 0,
			'nvidia', 'llama', ?, 'complete', 16,
			10, 6, 4, 0, 6, 1, 5, 0)`,
	).run(`call-${startedAt}`, state, startedAt, startedAt + 1, accountId);
}

test("24h totals, groups and series use exactly the same calls and separate routing rejections", () => {
	const db = setup();
	const h = 3_600_000;
	const now = NOW + h / 2;
	const start = now - 24 * h;
	insertCallRow(db, start - 1);
	insertCallRow(db, start);
	insertCallRow(db, now - h, "failed");
	insertCallRow(db, now - 5, "failed", null);
	insertCallRow(db, now - 4, "cancelled");
	insertCallRow(db, now - 3, "cancelled", null);
	insertCallRow(db, now - 2, "done", null);
	insertCallRow(db, now);
	insertCallRow(db, now + 1, "failed", null);
	recordCall(db, call({ now, ok: false }), { timeZone: "UTC" });

	const report = queryUsage(db, "24h", { now, timeZone: "UTC", priceBook: BOOK });
	assert.equal(report.bucket, "hour");
	assert.equal(report.totals.requests, 2);
	assert.equal(report.totals.failures, 1);
	assert.equal(report.totals.input.total, 20);
	assert.equal(report.totals.output.total, 12);
	assert.equal(report.routingRejections, 1);
	assert.equal(report.groups[0]?.children[0]?.children[0]?.failures, 1);
	assert.equal(report.groups[0]?.children[0]?.children.length, 1);
	assert.equal(report.series.length, 25);
	assert.deepEqual(report.series.filter((p) => p.requests !== 0).map((p) => [p.at, p.requests, p.failures, p.inputTokens, p.outputTokens]), [
		["2026-01-14T12:00", 1, 0, 10, 6],
		["2026-01-15T11:00", 1, 1, 10, 6],
	]);
	assert.equal(report.totals.meanLatencyMs, null);
	const today = queryUsage(db, "today", { now, timeZone: "UTC", priceBook: BOOK });
	assert.equal(today.totals.requests, 1);
	assert.equal(today.totals.failures, 1);
	assert.equal(today.routingRejections, null);
	db.close();
});

test("rolling and historical grains use the same scoped price and preserve the upstream model namespace", () => {
	const db = setup();
	insertCallRow(db, NOW - 1);
	db.exec(`UPDATE calls SET id = 'call_m0_1_m70d3lxx', model = 'nvidia/vendor/llama';
		INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol, requests,
			input_uncached, cache_read, output_non_reasoning, reasoning)
		VALUES('2026-01-15','nvidia','nvidia--main--key-a','vendor/llama','openai-chat',1,6,4,1,5);
		INSERT INTO pricing_overrides(model, input, output, source, updated_at)
		VALUES('nvidia/vendor/llama',2,3,'manual',1),('vendor/llama',88,99,'manual',1)`);
	for (const range of ["24h", "today", "7d"] as const) {
		const report = queryUsage(db, range, { now: NOW, timeZone: "UTC", priceBook: BOOK });
		const [model] = report.groups[0]!.children;
		assert.equal(model?.key, "nvidia/vendor/llama", range);
		assert.deepEqual(model?.cost, { usd: 38 / 1_000_000, unpricedTokens: 0 }, range);
		assert.equal(report.totals.requests, 1, range);
		assert.equal(report.totals.input.total, 10, range);
	}
	assert.equal(db.prepare("SELECT model FROM daily_usage").get()?.model, "vendor/llama");
	db.close();
});

test("an imported upstream ID and a live qualified name with the same spelling remain distinct", () => {
	using db = setup();
	insertCallRow(db, NOW - 2);
	insertCallRow(db, NOW - 1);
	db.prepare("UPDATE calls SET id = ?, model = 'nvidia/llama' WHERE started_at = ?")
		.run("92e40ad2-625a-4fd3-b0b2-a17c59cb970f", NOW - 2);
	db.prepare("UPDATE calls SET id = ?, model = 'nvidia/llama' WHERE started_at = ?")
		.run("call_m0_1_m70d3lxx", NOW - 1);
	for (const model of ["nvidia/llama", "llama"]) {
		recordCall(db, call({ model }), { timeZone: "UTC" });
	}
	db.exec(`INSERT INTO pricing_overrides(model, input, output, source, updated_at)
		VALUES ('nvidia/nvidia/llama', 5, 7, 'manual', 1), ('nvidia/llama', 2, 3, 'manual', 1)`);
	for (const range of ["24h", "today"] as const) {
		const report = queryUsage(db, range, { now: NOW, timeZone: "UTC", priceBook: BOOK, sort: "name", dir: "asc" });
		assert.deepEqual(report.groups[0]?.children.map(({ key, requests, cost }) => [key, requests, cost.usd]), [
			["nvidia/llama", 1, 38 / 1_000_000], ["nvidia/nvidia/llama", 1, 92 / 1_000_000],
		], range);
		assert.equal(report.totals.input.total, 20);
	}
});

test("cost math prices cache buckets and flags unpriced models", () => {
	const db = setup();
	recordCall(db, call(), { timeZone: "UTC" });
	recordCall(db, call({ model: "mystery", accountId: "nvidia--main--key-b" }), { timeZone: "UTC" });

	const report = queryUsage(db, "all", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	// llama: (6*1 + 4*0.5 + 1*2 + 5*4) / 1e6 = 30/1e6.
	assert.ok(report.totals.cost.usd !== null);
	assert.ok(Math.abs((report.totals.cost.usd ?? 0) - 30 / 1_000_000) < 1e-12);
	// The unpriced model contributes all of its classified tokens as unpriced.
	assert.equal(report.totals.cost.unpricedTokens, 16);
	const mystery = report.groups
		.flatMap(flatten)
		.find((n) => n.key === "nvidia/mystery");
	assert.equal(mystery?.cost.usd, null);
	db.close();
});

test("unclassified tokens are never priced", () => {
	const db = setup();
	const inconsistent: TokenBreakdown = {
		quality: "inconsistent",
		total: 42,
		input: { total: 0, uncached: 0, cacheRead: 0, cacheWrite: 0 },
		output: { total: 0, nonReasoning: 0, reasoning: 0 },
		unclassified: 42,
	};
	recordCall(db, call({ tokens: inconsistent }), { timeZone: "UTC" });
	const report = queryUsage(db, "all", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	const t = report.totals;
	assert.equal(t.inconsistentRequests, 1);
	assert.equal(t.unclassified, 42);
	assert.equal(t.cost.usd, null);
	assert.equal(t.cost.unpricedTokens, 42);
	db.close();
});

test("sort and dir order groups server-side", () => {
	const db = setup();
	recordCall(db, call(), { timeZone: "UTC" });
	recordCall(db, call({ provider: "agy", accountId: "agy--p--oauth", model: "claude" }), { timeZone: "UTC" });

	const byName = queryUsage(db, "all", { now: NOW, timeZone: "UTC", priceBook: BOOK, sort: "name", dir: "asc" });
	assert.deepEqual(byName.groups.map((g) => g.key), ["agy", "nvidia"]);
	const byNameDesc = queryUsage(db, "all", { now: NOW, timeZone: "UTC", priceBook: BOOK, sort: "name", dir: "desc" });
	assert.deepEqual(byNameDesc.groups.map((g) => g.key), ["nvidia", "agy"]);
	const byRequests = queryUsage(db, "all", { now: NOW, timeZone: "UTC", priceBook: BOOK, sort: "requests", dir: "asc" });
	assert.deepEqual(byRequests.groups.map((g) => g.key), ["agy", "nvidia"]);
	db.close();
});

test("request-grain filter keeps imported account rows out of totals", () => {
	const db = setup();
	recordCall(db, call(), { timeZone: "UTC" });
	// Simulate an imported per-account row: model = '' client_protocol = ''.
	db.prepare(
		`INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol,
			requests, input_uncached) VALUES('2026-01-15', 'nvidia', 'nvidia--main--key-a', '', '', 5, 50)`,
	).run();

	const report = queryUsage(db, "today", { now: NOW, timeZone: "UTC", priceBook: BOOK });
	assert.equal(report.totals.requests, 1);
	assert.equal(report.totals.input.uncached, 6);
	// The tree still surfaces the account-grain row under "(all models)".
	const provider = report.groups.find((g) => g.key === "nvidia");
	// The provider node matches the totals instead of adding the account rows on top.
	assert.equal(provider?.requests, 1);
	assert.equal(provider?.input.uncached, 6);
	const allModels = provider?.children.find((m) => m.key === "nvidia/(all models)");
	assert.equal(allModels?.requests, 5);
	const account = allModels?.children.find((a) => a.key === "nvidia--main--key-a");
	assert.equal(account?.requests, 5);
	// And the same account under the real model node keeps its own grain.
	const model = provider?.children.find((m) => m.key === "nvidia/llama");
	assert.equal(model?.children.find((a) => a.key === "nvidia--main--key-a")?.requests, 1);
	db.close();
});
