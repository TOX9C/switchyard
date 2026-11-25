import { test } from "node:test";
import assert from "node:assert/strict";
import { localDay } from "../../src/usage/day.ts";

test("localDay uses Asia/Baghdad", () => {
	assert.equal(localDay(Date.UTC(2026, 10, 23, 21, 30), "Asia/Baghdad"), "2026-11-24");
});

test("localDay uses UTC when asked", () => {
	assert.equal(localDay(Date.UTC(2026, 10, 23, 21, 30), "UTC"), "2026-11-23");
});

test("localHour buckets by local hour", async () => {
	const { localHour } = await import("../../src/usage/day.ts");
	assert.equal(localHour(Date.UTC(2026, 10, 23, 21, 30), "Asia/Baghdad"), 0);
	assert.equal(localHour(Date.UTC(2026, 10, 23, 21, 30), "UTC"), 21);
});
