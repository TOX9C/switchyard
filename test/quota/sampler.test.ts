import { test } from "node:test";
import assert from "node:assert/strict";
import { createQuotaSampler } from "../../src/quota/sampler.ts";

test("sampler refreshes once per interval and stays idle when set to 0", async () => {
	let calls = 0;
	let minutes = 30;
	const s = createQuotaSampler({ refreshAll: async () => { calls++; return []; }, minutes: () => minutes });
	await s.tick(0);
	await s.tick(10 * 60_000);
	await s.tick(30 * 60_000);
	assert.equal(calls, 2);
	minutes = 0;
	await s.tick(120 * 60_000);
	assert.equal(calls, 2);
});
