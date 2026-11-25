import { test } from "node:test";
import assert from "node:assert/strict";
import { formatReset, percent, summarize } from "../../ui/quota.ts";
import type { QuotaWindow } from "../../ui/types.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const win = (label: string, fractionLeft: number): QuotaWindow => ({
	scope: "*",
	label,
	fractionLeft,
	resetAt: null,
});

test("formatReset handles null and past times", () => {
	assert.equal(formatReset(null, NOW), "");
	assert.equal(formatReset(NOW, NOW), "resetting");
	assert.equal(formatReset(NOW - 1, NOW), "resetting");
});

test("formatReset renders minutes and hours", () => {
	assert.equal(formatReset(NOW + 45 * MIN, NOW), "resets in 45m");
	assert.equal(formatReset(NOW + 3 * HOUR + 10 * MIN, NOW), "resets in 3h 10m");
	assert.equal(formatReset(NOW + 3 * HOUR, NOW), "resets in 3h");
	assert.equal(formatReset(NOW + 47 * HOUR, NOW), "resets in 47h");
});

test("formatReset renders days at 48h and beyond", () => {
	assert.equal(formatReset(NOW + 2 * DAY, NOW), "resets in 2d");
	assert.equal(formatReset(NOW + 6 * DAY, NOW), "resets in 6d");
	assert.equal(formatReset(NOW + 6 * DAY + 12 * HOUR, NOW), "resets in 6d");
});

test("summarize picks the lowest window, ties by label", () => {
	const s = summarize([win("b", 0.5), win("a", 0.5), win("c", 0.2)]);
	assert.equal(s.lowest?.label, "c");
	const t = summarize([win("b", 0.5), win("a", 0.5)]);
	assert.equal(t.lowest?.label, "a");
});

test("summarize counts full and empty windows", () => {
	const s = summarize([win("a", 1), win("b", 0.999), win("c", 0), win("d", 0.5)]);
	assert.equal(s.full, 2);
	assert.equal(s.empty, 1);
});

test("summarize handles no windows", () => {
	const s = summarize([]);
	assert.equal(s.lowest, null);
	assert.equal(s.full, 0);
	assert.equal(s.empty, 0);
});

test("percent rounds and clamps to 0-100", () => {
	assert.equal(percent(0), "0%");
	assert.equal(percent(0.5), "50%");
	assert.equal(percent(1), "100%");
	assert.equal(percent(0.456), "46%");
	assert.equal(percent(0.999), "100%");
	assert.equal(percent(-0.2), "0%");
	assert.equal(percent(1.4), "100%");
});
