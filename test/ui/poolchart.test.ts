import { test } from "node:test";
import assert from "node:assert/strict";
import { dayTicks, drainSeries, formatIn, valueAt } from "../../ui/poolmath.ts";

const H = 3_600_000;

test("formatIn: minutes, hours, days", () => {
	assert.equal(formatIn(45 * 60_000), "in 45m");
	assert.equal(formatIn(15 * H + 49 * 60_000), "in 15h 49m");
	assert.equal(formatIn(2 * 24 * H + 18 * H + 5 * 60_000), "in 2d 18h");
	assert.equal(formatIn(-5), "now");
});

test("dayTicks: one tick per local midnight inside the range", () => {
	const from = new Date(2026, 9, 23, 0, 0).getTime();
	const to = new Date(2026, 9, 26, 0, 0).getTime();
	const ticks = dayTicks(from, to);
	assert.deepEqual(ticks.map((t) => t.label), ["Fri 23", "Sat 24", "Sun 25"]);
	assert.equal(ticks[0]?.at, from);
});

test("drainSeries: hourly drop between points, rises ignored", () => {
	const s = drainSeries([[0, 100], [H, 90], [2 * H, 95], [4 * H, 75]]);
	assert.deepEqual(s, [[H, 10], [2 * H, 0], [4 * H, 10]]);
});

test("valueAt: step lookup on recorded, linear on projected", () => {
	const rec: Array<[number, number]> = [[0, 100], [10, 80]];
	const proj: Array<[number, number]> = [[10, 80], [20, 60]];
	assert.deepEqual(valueAt(5, 10, rec, proj), { value: 100, projected: false });
	assert.deepEqual(valueAt(15, 10, rec, proj), { value: 70, projected: true });
	assert.equal(valueAt(-1, 10, rec, proj), null);
});
