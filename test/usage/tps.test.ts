import { test } from "node:test";
import assert from "node:assert/strict";
import { computeTps } from "../../src/usage/tps.ts";

test("tps excludes ttft", () => {
	assert.equal(computeTps(100, 0, 1000, 3000), 50);
});

test("tps null without first token", () => {
	assert.equal(computeTps(100, 0, null, 3000), null);
});

test("tps null with unknown or zero output", () => {
	assert.equal(computeTps(null, 0, 1000, 3000), null);
	assert.equal(computeTps(0, 0, 1000, 3000), null);
	assert.equal(computeTps(-5, 0, 1000, 3000), null);
});

test("tps null when generation window is empty", () => {
	assert.equal(computeTps(100, 0, 2000, 2000), null);
});
