import assert from "node:assert/strict";
import { test } from "node:test";
import {
	axisTicks,
	chartWindow,
	dateWindow,
	hourWindow,
	rangeLabel,
	dayLabel,
	dayTime,
	DEFAULT_PREFS,
	formatCountdown,
	healthCounts,
	levelOf,
	parsePrefs,
	poolName,
	poolRemaining,
	poolTitle,
	providerAccent,
	providerTabs,
	resetText,
	windowDays,
	windowText,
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
		periodMs: 7 * 24 * HOUR,
		latestAt: 0,
		staleAt: NOW + HOUR,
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
	const counts = healthCounts([pool([0, 0]), pool([0.9, 0.9]), pool([1, 1]), pool([0, 1]), pool([1], { staleAt: NOW })], NOW);
	assert.deepEqual(counts, { healthy: 2, low: 1, exhausted: 1, stale: 1 });
});

test("countdowns use the two largest units", () => {
	assert.equal(formatCountdown(4 * 24 * HOUR + 2 * HOUR + 5 * 60_000), "4d 2h");
	assert.equal(formatCountdown(3 * HOUR + 12 * 60_000), "3h 12m");
	assert.equal(formatCountdown(12 * 60_000), "12m");
	assert.equal(formatCountdown(20_000), "under 1m");
	assert.equal(resetText(null, NOW), "No reset recorded");
	assert.equal(resetText(NOW + HOUR, NOW), "Resets in 1h");
});

test("card titles name the provider once", () => {
	assert.equal(poolTitle("codex:codex:5h", "codex", "Codex"), "Codex 5-hour");
	assert.equal(poolTitle("antigravity:gemini:weekly", "antigravity", "Antigravity"), "Antigravity · Gemini weekly");
});

test("provider accents fall back to the app accent", () => {
	assert.equal(providerAccent("claude-code"), "var(--orange)");
	assert.equal(providerAccent("antigravity"), "var(--teal)");
	assert.equal(providerAccent("nobody"), "var(--accent)");
});

test("provider tabs count accounts and sort by display name", () => {
	const account = (accountId: string, providerId: string): QuotaAccountView => ({ accountId, providerId, label: null, latestAt: NOW, windows: [] });
	const pools = [pool([0], { providerId: "codex" }), pool([0], { providerId: "zeta" })];
	const accounts = [account("c1", "codex"), account("c2", "codex"), account("g1", "antigravity")];
	const label = (id: string) => ({ codex: "Codex", antigravity: "Antigravity", zeta: "Alpha" })[id] ?? id;
	assert.deepEqual(providerTabs(pools, accounts, label), [
		{ providerId: "zeta", accounts: 0 },
		{ providerId: "antigravity", accounts: 1 },
		{ providerId: "codex", accounts: 2 },
	]);
});

test("the date window spans 14 whole days from three days before today", () => {
	const now = new Date(2026, 11, 8, 15, 30).getTime();
	const w = dateWindow(now, 0);
	assert.equal(w.start, new Date(2026, 11, 5).getTime());
	assert.equal(w.end, new Date(2026, 11, 19).getTime());
	assert.equal(windowText(w), "Dec 5 to Dec 18");
	assert.equal(windowDays(w).length, 14);
	assert.equal(dayLabel(w.start), "Sat 5");
	assert.equal(dateWindow(now, -1).start, new Date(2026, 10, 28).getTime());
	assert.equal(dateWindow(now, 1).end, new Date(2026, 11, 26).getTime());
	assert.equal(dayTime(new Date(2026, 11, 13, 16, 40).getTime()), "Sun 4:40 PM");
});

test("saved view settings fall back field by field", () => {
	assert.deepEqual(parsePrefs(null), DEFAULT_PREFS);
	assert.deepEqual(parsePrefs({ tab: "codex", mode: "drain", burnHours: 6, future: "none", accounts: true }), {
		tab: "codex",
		mode: "drain",
		burnHours: 6,
		future: "none",
		accounts: true,
	});
	assert.deepEqual(parsePrefs({ tab: 4, mode: "x", burnHours: 2, future: "all", accounts: "yes" }), DEFAULT_PREFS);
});

test("sub-day pools chart 24 hours with three-hourly ticks; longer pools keep 14 days", () => {
	const now = new Date(2026, 11, 8, 14, 34).getTime();
	const w = hourWindow(now, 0);
	assert.equal(w.start, new Date(2026, 11, 8, 8).getTime());
	assert.equal(w.end, new Date(2026, 11, 9, 8).getTime());
	assert.equal(hourWindow(now, -1).start, new Date(2026, 11, 7, 8).getTime());

	assert.deepEqual(chartWindow(5 * 3_600_000, now, 0), w);
	assert.deepEqual(chartWindow(7 * 86_400_000, now, 0), dateWindow(now, 0));
	assert.deepEqual(chartWindow(null, now, 0), dateWindow(now, 0));

	const axis = axisTicks(w);
	assert.equal(axis.centered, false);
	assert.deepEqual(
		axis.ticks.map((t) => t.label),
		["9 AM", "12 PM", "3 PM", "6 PM", "9 PM", "Wed 9", "3 AM", "6 AM"],
	);
	assert.equal(axisTicks(dateWindow(now, 0)).centered, true);
	assert.equal(axisTicks(dateWindow(now, 0)).ticks.length, 14);
});

test("each card names the span its chart covers", () => {
	const now = new Date(2026, 11, 8, 14, 34).getTime();
	assert.equal(rangeLabel(hourWindow(now, 0), now), "Today 8 AM → Tomorrow 8 AM · 24h");
	assert.equal(rangeLabel(hourWindow(now, -1), now), "Yesterday 8 AM → Today 8 AM · 24h");
	assert.equal(rangeLabel(hourWindow(now, 2), now), "Thu 10, 8 AM → Fri 11, 8 AM · 24h");
	assert.equal(rangeLabel(dateWindow(now, 0), now), "Dec 5 – Dec 18 · 14 days");
});
