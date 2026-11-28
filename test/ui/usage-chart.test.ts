import assert from "node:assert/strict";
import { test } from "node:test";
import {
	barPath,
	chartColumns,
	chartLayout,
	columnSegments,
	formatAxis,
	labelEvery,
	niceTicks,
} from "../../ui/screens/usage-chart.ts";
import type { UsageSeriesPoint } from "../../ui/api/types.ts";

const point = (at: string, requests: number, failures: number, inputTokens: number, outputTokens: number): UsageSeriesPoint => ({
	at,
	requests,
	failures,
	inputTokens,
	outputTokens,
});

test("requests split into succeeded and failed, tokens into input and output", () => {
	const series = [point("2026-11-28T10:00", 10, 3, 900, 100)];
	const [req] = chartColumns(series, "requests");
	assert.deepEqual(req?.parts, [
		{ key: "succeeded", value: 7 },
		{ key: "failed", value: 3 },
	]);
	assert.equal(req?.total, 10);
	const [tok] = chartColumns(series, "tokens");
	assert.equal(tok?.total, 1000);
	assert.deepEqual(tok?.parts.map((p) => p.key), ["input", "output"]);
});

test("niceTicks starts at zero and ends on a clean step covering the max", () => {
	assert.deepEqual(niceTicks(0), [0]);
	assert.deepEqual(niceTicks(87), [0, 25, 50, 75, 100]);
	assert.deepEqual(niceTicks(2332), [0, 1000, 2000, 3000]);
	const big = niceTicks(159_604_056);
	assert.equal(big[0], 0);
	assert.ok((big.at(-1) ?? 0) >= 159_604_056);
	assert.ok(big.length <= 6);
});

test("axis labels are in full under 10,000 and compact above", () => {
	assert.equal(formatAxis(2500), "2,500");
	assert.equal(formatAxis(50_000_000), "50M");
});

test("labelEvery keeps the label count within the fit", () => {
	assert.equal(labelEvery(24, 12), 2);
	assert.equal(labelEvery(7, 12), 1);
	assert.ok(Math.ceil(90 / labelEvery(90, 10)) <= 10);
});

test("stacked segments share one baseline, keep a 2px gap and round only the top", () => {
	const cols = chartColumns([point("2026-11-28", 100, 50, 0, 0)], "requests");
	const layout = chartLayout(cols, 400, 200, 40, 20);
	const segs = columnSegments(cols[0]!, layout);
	assert.equal(segs.length, 2);
	const [bottom, top] = segs;
	assert.equal(bottom!.y + bottom!.h, layout.plotY + layout.plotH);
	assert.equal(bottom!.y - (top!.y + top!.h), 2);
	assert.deepEqual(segs.map((s) => s.rounded), [false, true]);
});

test("a zero part draws nothing and the lone part is rounded", () => {
	const cols = chartColumns([point("2026-11-28", 12, 0, 0, 0)], "requests");
	const segs = columnSegments(cols[0]!, chartLayout(cols, 400, 200, 40, 20));
	assert.deepEqual(segs.map((s) => [s.key, s.rounded]), [["succeeded", true]]);
});

test("bars are capped at 24px wide", () => {
	const cols = chartColumns([point("2026-11-28", 1, 0, 0, 0)], "requests");
	assert.equal(chartLayout(cols, 1000, 200, 40, 20).barW, 24);
});

test("barPath squares the baseline and rounds only when asked", () => {
	assert.equal(barPath(0, 0, 10, 20, false), "M0 20V0H10V20Z");
	assert.match(barPath(0, 0, 10, 20, true), /Q/);
});
