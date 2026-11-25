import { test } from "node:test";
import assert from "node:assert/strict";
import { createQuotaStore, isExhausted, nextResetFor } from "../../src/quota/store.ts";
import type { QuotaSnapshot, QuotaWindow } from "../../src/quota/types.ts";

function snap(windows: QuotaWindow[], fetchedAt = 0): QuotaSnapshot {
	return { connectionKey: "p/c", fetchedAt, windows, error: null };
}

function win(over: Partial<QuotaWindow> = {}): QuotaWindow {
	return {
		scope: "m",
		label: "m",
		fractionLeft: 0,
		resetAt: null,
		...over,
	};
}

test("isExhausted: null snapshot and empty windows never exhaust", () => {
	assert.equal(isExhausted(null, "m", 1000), false);
	assert.equal(isExhausted(snap([]), "m", 1000), false);
});

test("isExhausted: model-scoped zero window exhausts only that model", () => {
	const s = snap([win({ scope: "m1", fractionLeft: 0 })]);
	assert.equal(isExhausted(s, "m1", 1000), true);
	assert.equal(isExhausted(s, "m2", 1000), false);
});

test("isExhausted: star scope covers every model", () => {
	const s = snap([win({ scope: "*", label: "5-hour", fractionLeft: 0 })]);
	assert.equal(isExhausted(s, "anything", 1000), true);
});

test("isExhausted: positive fraction and expired reset do not exhaust", () => {
	assert.equal(
		isExhausted(snap([win({ fractionLeft: 0.01 })]), "m", 1000),
		false,
	);
	// resetAt in the past means the window already reset.
	assert.equal(
		isExhausted(snap([win({ resetAt: 500 })]), "m", 1000),
		false,
	);
	// resetAt in the future still exhausts; null resetAt exhausts indefinitely.
	assert.equal(
		isExhausted(snap([win({ resetAt: 2000 })]), "m", 1000),
		true,
	);
	assert.equal(isExhausted(snap([win({ resetAt: null })]), "m", 1000), true);
});

test("quota store keeps snapshots by connection key", () => {
	const store = createQuotaStore();
	assert.equal(store.get("p/c"), null);
	const s = snap([win()], 42);
	store.put(s);
	assert.deepEqual(store.get("p/c"), s);
	assert.deepEqual(store.all(), [s]);
	store.put({ ...s, fetchedAt: 43 });
	assert.equal(store.get("p/c")?.fetchedAt, 43);
	assert.equal(store.all().length, 1);
});

test("isExhausted: a family limit covers the models of that family only", () => {
	const s = snap([win({ scope: "family:gemini", label: "Weekly", fractionLeft: 0 })]);
	assert.equal(isExhausted(s, "gemini-3.8-flash-high", 1000), true);
	assert.equal(isExhausted(s, "claude-sonnet-4-6", 1000), false);
	const c = snap([win({ scope: "family:claude-gpt", label: "Weekly", fractionLeft: 0 })]);
	assert.equal(isExhausted(c, "claude-opus-4-6-thinking", 1000), true);
	assert.equal(isExhausted(c, "gpt-oss-120b-medium", 1000), true);
	assert.equal(isExhausted(c, "gemini-3-flash", 1000), false);
});

test("nextResetFor prefers covering limits, then the model's own window, and ignores past resets", () => {
	const s = snap([
		win({ scope: "family:gemini", label: "Weekly", kind: "limit", fractionLeft: 0.5, resetAt: 9_000 }),
		win({ scope: "gemini-3-flash", kind: "model", fractionLeft: 0.5, resetAt: 4_000 }),
		win({ scope: "claude-x", kind: "model", fractionLeft: 1, resetAt: 2_000 }),
		win({ scope: "family:claude-gpt", label: "Weekly", kind: "limit", fractionLeft: 1, resetAt: 500 }),
	]);
	assert.equal(nextResetFor(s, "gemini-3-flash", 1_000), 9_000);
	assert.equal(nextResetFor(s, "claude-x", 1_000), 2_000);
	assert.equal(nextResetFor(s, "unknown-model", 1_000), null);
	assert.equal(nextResetFor(null, "m", 0), null);
});
