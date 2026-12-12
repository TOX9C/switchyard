import assert from "node:assert/strict";
import { test } from "node:test";
import {
	formatBytes,
	formatCacheRate,
	formatClock,
	formatCount,
	formatDateTime,
	formatDuration,
	formatPercent,
	formatRelative,
	formatTimeLeft,
	formatTokens,
	formatTps,
	formatWhen,
	UNKNOWN,
} from "../../ui/format.ts";

test("tokens format compactly and never fake unknowns", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1500), "1.5K");
	assert.equal(formatTokens(24_000), "24K");
	assert.equal(formatTokens(3_400_000), "3.4M");
	assert.equal(formatTokens(null), UNKNOWN);
	assert.equal(formatTokens(undefined), UNKNOWN);
	assert.equal(formatTokens(Number.NaN), UNKNOWN);
});

test("cache rates distinguish zero reuse from unknown or invalid input", () => {
	assert.equal(formatCacheRate({ total: 32000, cacheRead: 30848 }), "96.4%");
	assert.equal(formatCacheRate({ total: 42, cacheRead: 0 }), "0.0%");
	assert.equal(formatCacheRate({ total: 42, cacheRead: 42 }), "100.0%");
	assert.equal(formatCacheRate(), UNKNOWN);
	assert.equal(formatCacheRate({ total: 0, cacheRead: 0 }), UNKNOWN);
	assert.equal(formatCacheRate({ total: 1, cacheRead: 2 }), UNKNOWN);
	assert.equal(formatCacheRate({ total: 1, cacheRead: -1 }), UNKNOWN);
	assert.equal(formatCacheRate({ total: Infinity, cacheRead: 0 }), UNKNOWN);
	assert.equal(formatCacheRate({ total: 1, cacheRead: NaN }), UNKNOWN);
});

test("durations stay honest for null and sub-second values", () => {
	assert.equal(formatDuration(null), UNKNOWN);
	assert.equal(formatDuration(-5), UNKNOWN);
	assert.equal(formatDuration(0), "0ms");
	assert.equal(formatDuration(842), "842ms");
	assert.equal(formatDuration(12_400), "12s");
	assert.equal(formatDuration(95_000), "1m 35s");
	assert.equal(formatDuration(3_720_000), "1h 2m");
});

test("tps, bytes, percent and counts", () => {
	assert.equal(formatTps(null), UNKNOWN);
	assert.equal(formatTps(42.34), "42.3");
	assert.equal(formatTps(8.26), "8.3");
	assert.equal(formatBytes(null), UNKNOWN);
	assert.equal(formatBytes(512), "512 B");
	assert.equal(formatBytes(2048), "2.0 KB");
	assert.equal(formatBytes(5 * 1024 * 1024), "5.0 MB");
	assert.equal(formatPercent(null), UNKNOWN);
	assert.equal(formatPercent(0.42), "42%");
	assert.equal(formatPercent(1), "100%");
	assert.equal(formatCount(null), UNKNOWN);
	assert.equal(formatCount(1234567), "1,234,567");
});

test("date and time formatting matches locale helpers, including midnight", () => {
	const date = new Date(2026, 0, 2, 0, 0, 0);
	const ts = date.getTime();
	const time = date.toLocaleTimeString("en-US", { hour12: false });
	assert.equal(formatWhen(ts), time);
	assert.equal(formatClock(ts), time);
	assert.equal(
		formatDateTime(ts),
		`${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`,
	);
	assert.equal(formatWhen(null), UNKNOWN);
	assert.equal(formatDateTime(undefined), UNKNOWN);
	assert.equal(formatWhen(Number.MAX_VALUE), "Invalid Date");
	assert.equal(formatDateTime(Number.MAX_VALUE), "Invalid Date, Invalid Date");
	assert.equal(formatClock(Number.MAX_VALUE), "Invalid Date");
});

test("relative time reads as in/ago", () => {
	const now = 1_800_000_000_000;
	assert.equal(formatRelative(now + 5 * 60_000, now), "in 5m");
	assert.equal(formatRelative(now - 2 * 3_600_000, now), "2h ago");
	assert.equal(formatRelative(null, now), UNKNOWN);
	assert.equal(formatTimeLeft(now + 3_600_000, now), "in 1h");
	assert.equal(formatTimeLeft(now - 1, now), "now");
	assert.equal(formatTimeLeft(null, now), "no expiry");
});
