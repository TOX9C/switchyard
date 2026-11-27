import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../../src/storage/db.ts";
import type { TokenBreakdown } from "../../src/domain/usage.ts";
import { localDay, localHour } from "../../src/usage/day.ts";
import { recordCall } from "../../src/usage/rollup.ts";

const breakdown: TokenBreakdown = {
	quality: "complete",
	total: 16,
	input: { total: 10, uncached: 6, cacheRead: 4, cacheWrite: 0 },
	output: { total: 6, nonReasoning: 1, reasoning: 5 },
	unclassified: 0,
};

function setup() {
	return openDb(":memory:");
}

function dailyRow(db: ReturnType<typeof setup>, day: string, accountId: string) {
	return db
		.prepare("SELECT * FROM daily_usage WHERE day = ? AND account_id = ?")
		.get(day, accountId) as Record<string, unknown>;
}

test("recordCall upserts daily and hourly rows and sums repeat calls", () => {
	const db = setup();
	const now = Date.UTC(2026, 0, 15, 13, 30, 0);
	const call = {
		now,
		provider: "nvidia",
		accountId: "nvidia--main--key-a",
		model: "llama-3.3-70b",
		clientProtocol: "openai-chat",
		ok: true,
		tokens: breakdown,
		latencyMs: 1200,
		ttftMs: 300,
		genMs: 900,
	};
	recordCall(db, call, { timeZone: "UTC" });
	recordCall(db, { ...call, latencyMs: 800, ttftMs: 100, genMs: 700 }, { timeZone: "UTC" });

	const row = dailyRow(db, "2026-01-15", "nvidia--main--key-a");
	assert.equal(row.requests, 2);
	assert.equal(row.failures, 0);
	assert.equal(row.input_uncached, 12);
	assert.equal(row.cache_read, 8);
	assert.equal(row.output_non_reasoning, 2);
	assert.equal(row.reasoning, 10);
	assert.equal(row.latency_ms_sum, 2000);
	assert.equal(row.latency_count, 2);
	assert.equal(row.ttft_ms_sum, 400);
	assert.equal(row.ttft_count, 2);
	assert.equal(row.gen_ms_sum, 1600);
	assert.equal(row.gen_output_tokens, 12);

	const hourly = db.prepare("SELECT * FROM hourly_usage WHERE day = '2026-01-15' AND hour = 13").get() as Record<string, unknown>;
	assert.equal(hourly.requests, 2);
	assert.equal(hourly.input_total, 20);
	assert.equal(hourly.output_total, 12);
	db.close();
});

test("recordCall counts failures and unknown usage without token buckets", () => {
	const db = setup();
	const now = Date.UTC(2026, 0, 15, 13, 30, 0);
	recordCall(
		db,
		{
			now,
			provider: "nvidia",
			accountId: "nvidia--main--key-a",
			model: "m",
			clientProtocol: "openai-chat",
			ok: false,
			tokens: null,
			latencyMs: 50,
			ttftMs: null,
			genMs: null,
		},
		{ timeZone: "UTC" },
	);
	const row = dailyRow(db, "2026-01-15", "nvidia--main--key-a");
	assert.equal(row.requests, 1);
	assert.equal(row.failures, 1);
	assert.equal(row.unknown_usage_requests, 1);
	assert.equal(row.input_uncached, 0);
	assert.equal(row.latency_count, 1);
	assert.equal(row.ttft_count, 0);
	assert.equal(row.gen_ms_sum, 0);
	db.close();
});

test("gen timing only counts successful calls with measured output", () => {
	const db = setup();
	const now = Date.UTC(2026, 0, 15, 13, 30, 0);
	const base = {
		now,
		provider: "p",
		accountId: "a",
		model: "m",
		clientProtocol: "openai-chat",
		tokens: breakdown,
		latencyMs: 100,
		ttftMs: null,
	};
	// Failed call: gen_ms must not accumulate even with genMs set.
	recordCall(db, { ...base, ok: false, genMs: 500 }, { timeZone: "UTC" });
	// Successful call without output tokens: no gen time.
	recordCall(db, { ...base, ok: true, tokens: null, genMs: 500 }, { timeZone: "UTC" });
	// Successful call with output: counts.
	recordCall(db, { ...base, ok: true, genMs: 400 }, { timeZone: "UTC" });
	// Successful call with zero genMs: not counted.
	recordCall(db, { ...base, ok: true, genMs: 0 }, { timeZone: "UTC" });

	const row = db.prepare("SELECT * FROM daily_usage").get() as Record<string, unknown>;
	assert.equal(row.requests, 4);
	assert.equal(row.gen_ms_sum, 400);
	assert.equal(row.gen_output_tokens, 6);
	db.close();
});

test("day and hour buckets follow the configured timezone", () => {
	const db = setup();
	const now = Date.UTC(2026, 0, 15, 2, 30, 0); // Jan 15 02:30 UTC
	recordCall(
		db,
		{
			now,
			provider: "p",
			accountId: "a",
			model: "m",
			clientProtocol: "openai-chat",
			ok: true,
			tokens: null,
			latencyMs: null,
			ttftMs: null,
			genMs: null,
		},
		{ timeZone: "America/New_York" }, // Jan 14 21:30 EST
	);
	const row = db.prepare("SELECT * FROM daily_usage").get() as Record<string, unknown>;
	assert.equal(row.day, "2026-01-14");
	const hourly = db.prepare("SELECT * FROM hourly_usage").get() as Record<string, unknown>;
	assert.equal(hourly.day, "2026-01-14");
	assert.equal(hourly.hour, 21);
	db.close();
});

test("localDay and localHour format local time", () => {
	const now = Date.UTC(2026, 5, 1, 15, 45, 0);
	assert.equal(localDay(now, "UTC"), "2026-06-01");
	assert.equal(localHour(now, "UTC"), 15);
	assert.equal(localDay(now, "Asia/Tokyo"), "2026-06-02");
	assert.equal(localHour(now, "Asia/Tokyo"), 0);
});
