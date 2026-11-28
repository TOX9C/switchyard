import assert from "node:assert/strict";
import { test } from "node:test";
import type { PricingOverride } from "../../ui/api/pricing.ts";
import { BLANK_RATES, editOf, filterOverrides, formatRate, parseEdit } from "../../ui/screens/settings-pricing-model.ts";

const row = (model: string, over: Partial<PricingOverride> = {}): PricingOverride => ({
	model,
	input: null,
	cache_read: null,
	cache_write: null,
	output: null,
	reasoning: null,
	source: "manual",
	updated_at: 0,
	...over,
});

const ROWS = [row("claude-sonnet-5-5", { input: 3, output: 15, cache_read: 0.3 }), row("gpt-5", { source: "models.dev" })];

test("editing an existing row round-trips its rates as camelCase API fields", () => {
	const edit = editOf(ROWS[0] as PricingOverride);
	assert.equal(edit.rates.cache_read, "0.3");
	assert.equal(edit.rates.reasoning, "");
	assert.deepEqual(parseEdit(edit, ROWS), {
		ok: true,
		model: "claude-sonnet-5-5",
		rates: { input: 3, output: 15, cacheRead: 0.3 },
	});
});

test("a new row needs a fresh model id and at least one rate", () => {
	const blank = parseEdit({ isNew: true, model: " ", rates: BLANK_RATES }, ROWS);
	assert.equal(blank.ok, false);
	assert.deepEqual(Object.keys(blank.ok ? {} : blank.errors).sort(), ["input", "model"]);

	const dupe = parseEdit({ isNew: true, model: "gpt-5", rates: { ...BLANK_RATES, input: "1" } }, ROWS);
	assert.equal(dupe.ok ? "" : dupe.errors.model, "This model already has an override.");

	const ok = parseEdit({ isNew: true, model: " new-model ", rates: { ...BLANK_RATES, output: "2.5" } }, ROWS);
	assert.deepEqual(ok, { ok: true, model: "new-model", rates: { output: 2.5 } });
});

test("negative or non-numeric rates are flagged on their own field", () => {
	const res = parseEdit({ isNew: false, model: "gpt-5", rates: { ...BLANK_RATES, input: "-1", output: "abc", reasoning: "4" } }, ROWS);
	assert.equal(res.ok, false);
	assert.deepEqual(Object.keys(res.ok ? {} : res.errors).sort(), ["input", "output"]);
});

test("search matches model or source, case-insensitively", () => {
	assert.deepEqual(filterOverrides(ROWS, "SONNET").map((r) => r.model), ["claude-sonnet-5-5"]);
	assert.deepEqual(filterOverrides(ROWS, "models.dev").map((r) => r.model), ["gpt-5"]);
	assert.equal(filterOverrides(ROWS, "  ").length, 2);
});

test("rates show as dollars with at least two decimals", () => {
	assert.equal(formatRate(3), "$3.00");
	assert.equal(formatRate(0.075), "$0.075");
	assert.equal(formatRate(1250), "$1,250.00");
	assert.equal(formatRate(null), "—");
});
