import assert from "node:assert/strict";
import { test } from "node:test";
import {
	accountWindows,
	buildChartGeometry,
	formatCountdown,
	groupByProvider,
	healthCounts,
	levelOf,
	poolName,
	poolRemaining,
	resetText,
} from "../../ui/screens/quotas-model.ts";
import type { PoolProjection, QuotaAccountView } from "../../ui/api/types.ts";

const HOUR = 3_600_000;
const NOW = 1_800_000_000_000;

function pool(used: Array<number | null>, overrides: Partial<PoolProjection> = {}): PoolProjection {
	const known = used.filter((u): u is number => u !== null);
	return {
		providerId: "antigravity",
		pool: "antigravity:gemini:weekly",
		accountCount: used.length,
		usedFraction: known.reduce((n, u) => n + u, 0),
		remainingFraction: known.reduce((n, u) => n + (1 - u), 0),
		burnPerHour: null,
		emptyAt: null,
		nextResetAt: null,
		accounts: used.map((u, i) => ({ accountId: `a${i}`, usedFraction: u, burnPerHour: null, resetAt: null })),
		...overrides,
	};
}

test("pool names drop the provider prefix and read as words", () => {
	assert.equal(poolName("antigravity:gemini:weekly", "antigravity"), "Gemini weekly");
	assert.equal(poolName("antigravity:gemini", "antigravity"), "Gemini");
	assert.equal(poolName("antigravity:claude-gpt:5h", "antigravity"), "Claude + GPT 5-hour");
	assert.equal(poolName("antigravity:other", "antigravity"), "Other");
	assert.equal(poolName("codex:primary", "codex"), "Primary");
	assert.equal(poolName("codex:codex:5h", "codex"), "Codex 5-hour");
	assert.equal(poolName("codex:codex:weekly", "codex"), "Codex weekly");
	assert.equal(poolName("five_hour", "claude-code"), "Five hour");
	assert.equal(poolName("", "claude-code"), "claude-code");
});

test("groupByProvider keeps one section per provider, sorted by name, items in order", () => {
	const items = [
		{ providerId: "codex", n: 1 },
		{ providerId: "antigravity", n: 2 },
		{ providerId: "codex", n: 3 },
		{ providerId: "antigravity", n: 4 },
	];
	assert.deepEqual(groupByProvider(items, (id) => id), [
		{ providerId: "antigravity", items: [{ providerId: "antigravity", n: 2 }, { providerId: "antigravity", n: 4 }] },
		{ providerId: "codex", items: [{ providerId: "codex", n: 1 }, { providerId: "codex", n: 3 }] },
	]);
	assert.deepEqual(groupByProvider([], (id) => id), []);
});

test("pool remaining is the mean across accounts, never a sum over 100%", () => {
	const seven = pool([0, 0, 0, 0, 0, 0, 0]);
	assert.equal(poolRemaining(seven), 1);
	assert.equal(poolRemaining(pool([0, 0.5])), 0.75);
	assert.equal(poolRemaining(pool([0.5, null])), 0.5);
});

test("levels: below 25% is low, zero is exhausted, unknown stays unknown", () => {
	assert.equal(levelOf(0.5), "ok");
	assert.equal(levelOf(0.25), "ok");
	assert.equal(levelOf(0.2), "low");
	assert.equal(levelOf(0), "out");
	assert.equal(levelOf(null), "unknown");
});

test("health counts classify each pool by its mean remaining", () => {
	const counts = healthCounts([pool([0, 0]), pool([0.9, 0.9]), pool([1, 1]), pool([0, 1])]);
	assert.deepEqual(counts, { healthy: 2, low: 1, exhausted: 1 });
});

test("countdowns use the two largest units", () => {
	assert.equal(formatCountdown(4 * 24 * HOUR + 2 * HOUR + 5 * 60_000), "4d 2h");
	assert.equal(formatCountdown(3 * HOUR + 12 * 60_000), "3h 12m");
	assert.equal(formatCountdown(12 * 60_000), "12m");
	assert.equal(formatCountdown(20_000), "under 1m");
	assert.equal(resetText(null, NOW), "No reset recorded");
	assert.equal(resetText(NOW + HOUR, NOW), "Resets in 1h");
});

test("account windows collapse per-model windows to the binding one per pool", () => {
	const account: QuotaAccountView = {
		accountId: "a",
		providerId: "antigravity",
		label: "a",
		latestAt: NOW,
		windows: [
			{ pool: "antigravity:gemini", model: "flash", usedFraction: 0.1, remaining: null, limit: null, resetAt: NOW + 5 * HOUR, at: NOW },
			{ pool: "antigravity:gemini", model: "pro", usedFraction: 0.6, remaining: null, limit: null, resetAt: NOW + 2 * HOUR, at: NOW },
			{ pool: "antigravity:gemini", model: null, usedFraction: null, remaining: null, limit: null, resetAt: NOW - HOUR, at: NOW },
			{ pool: "antigravity:claude-gpt", model: null, usedFraction: 0, remaining: null, limit: null, resetAt: null, at: NOW },
		],
	};
	const rows = accountWindows(account, NOW);
	assert.deepEqual(rows.map((r) => r.pool), ["antigravity:claude-gpt", "antigravity:gemini"]);
	const gemini = rows[1]!;
	assert.ok(Math.abs((gemini.remaining ?? 0) - 0.4) < 1e-9);
	assert.equal(gemini.resetAt, NOW + 2 * HOUR);
	assert.deepEqual(gemini.models, ["flash", "pro"]);
});

test("history chart marks now, reset and a projection inside the plot", () => {
	const p = pool([0.5], { burnPerHour: 1, nextResetAt: NOW + 24 * HOUR });
	const geom = buildChartGeometry([{ at: NOW - 48 * HOUR, share: 1 }, { at: NOW - HOUR, share: 0.5 }], p, NOW);
	assert.ok(geom !== null);
	assert.ok(geom.resetX !== null && geom.resetX > geom.nowX);
	assert.match(geom.projection ?? "", /^M /);
	assert.equal(buildChartGeometry([], p, NOW), null);
});
