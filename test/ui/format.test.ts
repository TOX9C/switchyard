import { test } from "node:test";
import assert from "node:assert/strict";
import {
	formatDuration,
	formatLatency,
	formatTime,
	formatTokens,
	formatTps,
} from "../../ui/format.ts";

test("formatTokens scales to K, M, B", () => {
	assert.equal(formatTokens(12_400_000), "12.4M");
	assert.equal(formatTokens(18_400_000_000), "18.4B");
	assert.equal(formatTokens(498_000), "498K");
});

test("formatTokens null and small values", () => {
	assert.equal(formatTokens(null), "n/a");
	assert.equal(formatTokens(undefined), "n/a");
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1500), "1.5K");
});

test("formatLatency", () => {
	assert.equal(formatLatency(38_200), "38.2 s");
	assert.equal(formatLatency(850), "850 ms");
	assert.equal(formatLatency(null), "n/a");
});

test("formatTps", () => {
	assert.equal(formatTps(41.8), "41.8");
	assert.equal(formatTps(null), "n/a");
});

test("formatDuration renders ms as m s", () => {
	assert.equal(formatDuration(80_000), "1m 20s");
	assert.equal(formatDuration(0), "0s");
	assert.equal(formatDuration(500), "500ms");
	assert.equal(formatDuration(61_000), "1m 1s");
});

test("formatTime renders local HH:MM:SS", () => {
	const d = new Date(2026, 0, 2, 10, 42, 7);
	assert.equal(formatTime(d.toISOString()), "10:42:07");
});
