import assert from "node:assert/strict";
import { test } from "node:test";
import type { TokenBreakdown } from "../../src/domain/usage.ts";
import { openDb } from "../../src/storage/db.ts";
import { recordCall } from "../../src/usage/rollup.ts";
import { queryUsage, type UsageAggregate } from "../../src/usage/query.ts";

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0); // Jan 15 2026, noon UTC

const breakdown: TokenBreakdown = {
	quality: "complete",
	total: 16,
	input: { total: 10, uncached: 6, cacheRead: 4, cacheWrite: 0 },
	output: { total: 6, nonReasoning: 1, reasoning: 5 },
	unclassified: 0,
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
	const db = openDb(":memory:");
	return db;
}

test("empty database reports zero counts and null metrics", () => {
	const db = setup();
	const report = queryUsage(db, "all", { now: NOW, timeZone: "UTC" });
	assert.equal(report.fromDay, null);
	assert.equal(report.toDay, null);
	assert.equal(report.totals.requests, 0);
	assert.equal(report.totals.tokensPerSecond, null);
	assert.equal(report.totals.meanTtftMs, null);
	assert.equal(report.totals.meanLatencyMs, null);
	assert.deepEqual(report.byProvider, []);
	db.close();
});

test("totals aggregate tokens, timing and quality counters", () => {
	const db = setup();
	recordCall(db, call(), { timeZone: "UTC" });
	recordCall(db, call({ ok: false, tokens: null, latencyMs: 500, ttftMs: null, genMs: null }), { timeZone: "UTC" });

	const report = queryUsage(db, "today", { now: NOW, timeZone: "UTC" });
	assert.equal(report.range, "today");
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

test("groups by provider, model and account", () => {
	const db = setup();
	recordCall(db, call(), { timeZone: "UTC" });
	recordCall(db, call({ provider: "agy", accountId: "agy--p--oauth", model: "claude" }), { timeZone: "UTC" });
	recordCall(db, call({ accountId: "nvidia--main--key-b" }), { timeZone: "UTC" });

	const report = queryUsage(db, "today", { now: NOW, timeZone: "UTC" });
	assert.deepEqual(
		report.byProvider.map((g) => [g.key, g.requests]),
		[
			["nvidia", 2],
			["agy", 1],
		],
	);
	assert.deepEqual(
		report.byModel.map((g) => [g.key, g.requests]),
		[
			["llama", 2],
			["claude", 1],
		],
	);
	assert.deepEqual(
		report.byAccount.map((g) => [g.key, g.requests]),
		[
			["agy--p--oauth", 1],
			["nvidia--main--key-a", 1],
			["nvidia--main--key-b", 1],
		],
	);
	db.close();
});

test("range month covers the whole month and excludes other months", () => {
	const db = setup();
	// Jan 15 (in month), Jan 1 (in month), Dec 31 2025 (out).
	recordCall(db, call({ now: NOW }), { timeZone: "UTC" });
	recordCall(db, call({ now: Date.UTC(2026, 0, 1, 0, 30) }), { timeZone: "UTC" });
	recordCall(db, call({ now: Date.UTC(2025, 11, 31, 23, 30) }), { timeZone: "UTC" });

	const report = queryUsage(db, "month", { now: NOW, timeZone: "UTC" });
	assert.equal(report.fromDay, "2026-01-01");
	assert.equal(report.toDay, "2026-01-15");
	assert.equal(report.totals.requests, 2);
	db.close();
});

test("inconsistent and unclassified requests surface in totals", () => {
	const db = setup();
	const inconsistent: TokenBreakdown = {
		quality: "inconsistent",
		total: 42,
		input: { total: 0, uncached: 0, cacheRead: 0, cacheWrite: 0 },
		output: { total: 0, nonReasoning: 0, reasoning: 0 },
		unclassified: 42,
	};
	recordCall(db, call({ tokens: inconsistent }), { timeZone: "UTC" });
	const t = queryUsage(db, "all", { now: NOW, timeZone: "UTC" }).totals;
	assert.equal(t.inconsistentRequests, 1);
	assert.equal(t.unclassified, 42);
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

	const report = queryUsage(db, "today", { now: NOW, timeZone: "UTC" });
	assert.equal(report.totals.requests, 1);
	assert.equal(report.totals.input.uncached, 6);
	// The account group still sees both grains under one account id.
	const account = report.byAccount.find((g) => g.key === "nvidia--main--key-a");
	assert.equal(account?.requests, 6);
	db.close();
});
