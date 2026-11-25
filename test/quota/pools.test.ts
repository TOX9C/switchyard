import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPool, periodFromLabel, poolEntries } from "../../src/quota/pools.ts";
import type { QuotaWindow } from "../../src/quota/types.ts";

const H = 3_600_000;
const D = 24 * H;

test("poolEntries: Antigravity splits into Gemini and Claude & GPT pools, falling back to the lowest model", () => {
	const windows: QuotaWindow[] = [
		{ scope: "family:gemini", label: "Weekly", fractionLeft: 0.8, resetAt: 7 * D, kind: "limit", group: "Gemini Models" },
		{ scope: "gemini-3-flash", label: "gemini-3-flash", fractionLeft: 0.2, resetAt: 7 * D, kind: "model", group: "Gemini Models" },
		{ scope: "claude-sonnet", label: "claude-sonnet", fractionLeft: 0.6, resetAt: 5 * D, kind: "model", group: "Claude and GPT models" },
		{ scope: "gpt-oss", label: "gpt-oss", fractionLeft: 0.9, resetAt: 5 * D, kind: "model", group: "Claude and GPT models" },
	];
	assert.deepEqual(poolEntries("antigravity", windows), [
		{ poolId: "antigravity:gemini", label: "Antigravity · Gemini", fraction: 0.8, resetAt: 7 * D, periodMs: 7 * D },
		{ poolId: "antigravity:claude-gpt", label: "Antigravity · Claude & GPT", fraction: 0.6, resetAt: 5 * D, periodMs: 7 * D },
	]);
});

test("poolEntries: other providers get one pool per limit window", () => {
	const windows: QuotaWindow[] = [
		{ scope: "*", label: "5-hour", fractionLeft: 0.5, resetAt: 1000, kind: "limit" },
		{ scope: "*", label: "7-day", fractionLeft: 0.9, resetAt: 2000, kind: "limit" },
	];
	assert.deepEqual(
		poolEntries("claude-code", windows).map((e) => [e.poolId, e.label, e.periodMs]),
		[
			["claude-code:5-hour", "Claude Code · 5-hour", 5 * H],
			["claude-code:7-day", "Claude Code · 7-day", 7 * D],
		],
	);
	assert.equal(periodFromLabel("weekly"), 7 * D);
	assert.equal(periodFromLabel("Session"), 5 * H);
	assert.equal(periodFromLabel("requests"), null);
});

test("buildPool: recorded line carries each account forward; burn comes from drops in the window", () => {
	const now = 10 * H;
	const p = buildPool({
		id: "x",
		label: "X",
		providerId: "p",
		accounts: [
			{ connectionKey: "p/a", label: "a", fraction: 0.5, resetAt: null, periodMs: null },
			{ connectionKey: "p/b", label: "b", fraction: 1, resetAt: null, periodMs: null },
		],
		samples: [
			{ connectionKey: "p/a", at: 6 * H, fraction: 0.8 },
			{ connectionKey: "p/b", at: 7 * H, fraction: 1 },
			{ connectionKey: "p/a", at: 8 * H, fraction: 0.65 },
			{ connectionKey: "p/a", at: 10 * H, fraction: 0.5 },
		],
		now,
		from: 0,
		to: now + D,
		burnMs: 3 * H,
		futureFactor: 1,
	});
	assert.equal(p.capacity, 200);
	assert.equal(p.remaining, 150);
	// b is not sampled until 7h; it counts at its first known value (1.0)
	// from the start, so the pool line never dips while accounts load.
	assert.deepEqual(p.recorded.slice(0, 3), [[6 * H, 180], [7 * H, 180], [8 * H, 165]]);
	// Window 7h..10h: a starts at 0.8 (carried from 6h), drops to 0.65 and
	// 0.5, so 0.3 over 3h = 10 points/h; b stays full.
	assert.ok(Math.abs((p.burnPerHour ?? 0) - 10) < 1e-9);
	// a empties 0.5 / 0.1 per hour = 5h from now.
	assert.equal(p.firstEmpty?.connectionKey, "p/a");
	assert.ok(Math.abs((p.firstEmpty?.at ?? 0) - (now + 5 * H)) <= 15 * 60_000);
	assert.equal(p.poolEmptyAt, null);
});

test("buildPool: resets jump back to 100% and repeat each period; next reset reports what it adds", () => {
	const now = 0;
	const p = buildPool({
		id: "x",
		label: "X",
		providerId: "p",
		accounts: [{ connectionKey: "p/a", label: "a", fraction: 0.4, resetAt: 2 * H, periodMs: 5 * H }],
		samples: [
			{ connectionKey: "p/a", at: -H, fraction: 0.5 },
			{ connectionKey: "p/a", at: 0, fraction: 0.4 },
		],
		now,
		from: -2 * H,
		to: 12 * H,
		burnMs: 3 * H,
		futureFactor: 1,
	});
	// Burn 10 points/h: at the 2h reset the account has 20 left, so +80.
	assert.deepEqual(p.nextReset, { at: 2 * H, add: 80 });
	assert.deepEqual(p.resets.map((r) => r.at), [2 * H, 7 * H]);
	// 100% at 2h, burning 10/h, is empty by 12h but the 7h reset refills it.
	assert.equal(p.poolEmptyAt, null);
	const none = buildPool({
		id: "x",
		label: "X",
		providerId: "p",
		accounts: [{ connectionKey: "p/a", label: "a", fraction: 0.4, resetAt: null, periodMs: null }],
		samples: [{ connectionKey: "p/a", at: -H, fraction: 0.5 }, { connectionKey: "p/a", at: 0, fraction: 0.4 }],
		now,
		from: -2 * H,
		to: 12 * H,
		burnMs: 3 * H,
		futureFactor: 0,
	});
	assert.equal(none.projected.at(-1)?.[1], 40);
	assert.equal(none.poolEmptyAt, null);
});

test("buildPool: no history means burn is unknown and the projection stays flat", () => {
	const p = buildPool({
		id: "x",
		label: "X",
		providerId: "p",
		accounts: [{ connectionKey: "p/a", label: "a", fraction: 0.7, resetAt: null, periodMs: null }],
		samples: [],
		now: 0,
		from: -D,
		to: D,
		burnMs: 3 * H,
		futureFactor: 1,
	});
	assert.equal(p.burnPerHour, null);
	assert.equal(p.firstEmpty, null);
	assert.equal(p.projected.at(-1)?.[1], 70);
	assert.deepEqual(p.recorded, [[0, 70]]);
});

test("buildPool: far ranges and tiny periods stay bounded", () => {
	const started = Date.now();
	const p = buildPool({
		id: "x",
		label: "X",
		providerId: "p",
		accounts: [{ connectionKey: "p/a", label: "a", fraction: 0.5, resetAt: 1, periodMs: 1 }],
		samples: [],
		now: 0,
		from: 0,
		to: 1e15,
		burnMs: 3 * H,
		futureFactor: 1,
	});
	assert.ok(Date.now() - started < 2_000);
	assert.ok(p.projected.length <= 20_001);
});

test("buildPool: samples seconds apart merge into one point; a no-op reset is not reported first", () => {
	const p = buildPool({
		id: "x",
		label: "X",
		providerId: "p",
		accounts: [
			{ connectionKey: "p/a", label: "a", fraction: 1, resetAt: 2 * H, periodMs: 7 * D },
			{ connectionKey: "p/b", label: "b", fraction: 0.5, resetAt: 5 * H, periodMs: 7 * D },
		],
		samples: [
			{ connectionKey: "p/a", at: H, fraction: 1 },
			{ connectionKey: "p/b", at: H + 300, fraction: 0.5 },
		],
		now: H + 1_000,
		from: 0,
		to: 10 * H,
		burnMs: 3 * H,
		futureFactor: 0,
	});
	assert.deepEqual(p.recorded, [[H + 300, 150], [H + 1_000, 150]]);
	assert.deepEqual(p.nextReset, { at: 5 * H, add: 50 });
});
