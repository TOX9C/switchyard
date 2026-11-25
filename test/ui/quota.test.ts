import { test } from "node:test";
import assert from "node:assert/strict";
import {
	formatReset,
	groupWindows,
	limitTitle,
	percent,
	relativeTime,
	summarize,
	toneFor,
} from "../../ui/quota.ts";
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

const mw = (scope: string, fractionLeft: number, group?: string): QuotaWindow => ({
	scope,
	label: scope,
	fractionLeft,
	resetAt: null,
	kind: "model",
	group,
});

test("groupWindows: limits first, model groups in a stable order, low models first", () => {
	const g = groupWindows([
		mw("gpt-oss", 1, "Claude and GPT models"),
		mw("gemini-b", 1, "Gemini Models"),
		{ scope: "family:gemini", label: "Weekly", fractionLeft: 0.5, resetAt: null, kind: "limit", group: "Gemini Models" },
		mw("gemini-a", 0.2, "Gemini Models"),
		mw("odd", 1, "Zeta"),
		mw("claude-x", 1, "Claude and GPT models"),
	]);
	assert.deepEqual(g.limits.map((w) => w.label), ["Weekly"]);
	assert.deepEqual(g.groups.map((x) => x.name), ["Gemini Models", "Claude and GPT models", "Zeta"]);
	assert.deepEqual(g.groups[0]?.models.map((w) => w.scope), ["gemini-a", "gemini-b"]);
	assert.deepEqual(g.groups[1]?.models.map((w) => w.scope), ["claude-x", "gpt-oss"]);
});

test("groupWindows: snapshots without kind fall back to scope", () => {
	const g = groupWindows([
		{ scope: "*", label: "5-hour", fractionLeft: 1, resetAt: null },
		{ scope: "m1", label: "m1", fractionLeft: 1, resetAt: null },
	]);
	assert.deepEqual(g.limits.map((w) => w.label), ["5-hour"]);
	assert.deepEqual(g.groups.map((x) => [x.name, x.models.length]), [["Models", 1]]);
});

test("limitTitle: short group names for Antigravity, bare label otherwise", () => {
	const base = { scope: "x", fractionLeft: 1, resetAt: null, kind: "limit" as const };
	assert.equal(limitTitle({ ...base, label: "Weekly", group: "Gemini Models" }), "Gemini · weekly");
	assert.equal(limitTitle({ ...base, label: "Weekly", group: "Claude and GPT models" }), "Claude & GPT · weekly");
	assert.equal(limitTitle({ ...base, label: "5-hour", group: "Claude" }), "5-hour");
});

test("toneFor: disabled and empty are bad, under 15% is low", () => {
	assert.equal(toneFor(null, true), "bad");
	assert.equal(toneFor(0, false), "bad");
	assert.equal(toneFor(0.14, false), "low");
	assert.equal(toneFor(0.15, false), "ok");
	assert.equal(toneFor(null, false), "idle");
});

test("relativeTime: seconds, minutes, hours", () => {
	assert.equal(relativeTime(NOW - 5_000, NOW), "just now");
	assert.equal(relativeTime(NOW - 3 * MIN, NOW), "3m ago");
	assert.equal(relativeTime(NOW - 2 * HOUR, NOW), "2h ago");
});
