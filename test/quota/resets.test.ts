import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openDb } from "../../src/storage/db.ts";
import { insertQuotaSamples } from "../../src/quota/store.ts";
import { resetAt, windowCovers } from "../../src/quota/resets.ts";
import type { QuotaSample } from "../../src/quota/store.ts";
import { upsertAccount, upsertProviderForTest } from "./helpers.ts";

const NOW = 1_800_000_000_000;
const H = 3_600_000;

function activeAccount(db: DatabaseSync, provider: string): void {
	upsertProviderForTest(db, provider);
	upsertAccount(db, { id: "acc", provider, label: "Account", secret: "sealed" });
}

function sample(partial: Partial<QuotaSample> & { pool: string; model?: string }): QuotaSample {
	return {
		at: NOW,
		providerId: "antigravity",
		accountId: "acc",
		usedFraction: 0.5,
		remaining: 0.5,
		limit: null,
		resetAt: null,
		...partial,
		model: partial.model ?? "",
	};
}

test("resetAt returns the soonest covering reset from latest samples", () => {
	const db = openDb(":memory:");
	activeAccount(db, "antigravity");
	const geminiReset = NOW + 2 * H;
	const weeklyReset = NOW + 5 * H;
	const claudeReset = NOW + 3 * H;
	insertQuotaSamples(db, "antigravity", "acc", NOW, [
		{ pool: "antigravity:gemini", model: "gemini-3-pro", usedFraction: 0.5, remaining: 0.5, limit: null, resetAt: geminiReset },
		{ pool: "antigravity:gemini:weekly", model: null, usedFraction: 0.4, remaining: 0.6, limit: null, resetAt: weeklyReset },
		{ pool: "antigravity:claude-gpt:weekly", model: null, usedFraction: 0.3, remaining: 0.7, limit: null, resetAt: claudeReset },
	]);
	// gemini-3-pro is covered by its own window and the gemini weekly limit.
	assert.equal(resetAt(db, "acc", "gemini-3-pro", NOW), geminiReset);
	// claude-sonnet is covered only by the claude-gpt weekly limit.
	assert.equal(resetAt(db, "acc", "claude-sonnet-4", NOW), claudeReset);
	// gpt-5 covered by claude-gpt family too.
	assert.equal(resetAt(db, "acc", "gpt-5", NOW), claudeReset);
	// A model outside every family with no own window gets null.
	assert.equal(resetAt(db, "acc", "llama-4", NOW), null);
	db.close();
});

test("resetAt uses only the latest sample per window", () => {
	const db = openDb(":memory:");
	activeAccount(db, "claude-code");
	const oldReset = NOW + H;
	const newReset = NOW + 9 * H;
	insertQuotaSamples(db, "claude-code", "acc", NOW - 2 * H, [
		{ pool: "claude-code:5-hour", model: null, usedFraction: 0.5, remaining: 0.5, limit: null, resetAt: oldReset },
	]);
	insertQuotaSamples(db, "claude-code", "acc", NOW, [
		{ pool: "claude-code:5-hour", model: null, usedFraction: 0.6, remaining: 0.4, limit: null, resetAt: newReset },
	]);
	assert.equal(resetAt(db, "acc", "any-model", NOW), newReset);
	// A future observation cannot replace the latest sample as of now.
	insertQuotaSamples(db, "claude-code", "acc", NOW + H, [
		{ pool: "claude-code:5-hour", model: null, usedFraction: 0.1, remaining: 0.9, limit: null, resetAt: NOW + 30 * H },
	]);
	assert.equal(resetAt(db, "acc", "any-model", NOW), newReset);
	db.close();
});

test("routing ignores resets from expired observations and ineligible accounts", () => {
	using db = openDb(":memory:");
	activeAccount(db, "claude-code");
	const window = { pool: "claude-code:weekly", model: null, usedFraction: 1, remaining: 0, limit: null, resetAt: NOW + H };
	insertQuotaSamples(db, "claude-code", "acc", NOW - 2 * H, [window]);
	assert.equal(resetAt(db, "acc", "m", NOW), null);
	insertQuotaSamples(db, "claude-code", "acc", NOW - 1, [window]);
	assert.equal(resetAt(db, "acc", "m", NOW), NOW + H);
	db.exec("UPDATE providers SET enabled = 0");
	assert.equal(resetAt(db, "acc", "m", NOW), null);
});

test("windowCovers matches per-model rows and family limits", () => {
	const modelRow = sample({ pool: "antigravity:gemini", model: "gemini-3-pro" });
	assert.equal(windowCovers(modelRow, "gemini-3-pro"), true);
	assert.equal(windowCovers(modelRow, "gemini-2.5-pro"), false);
	const weekly = sample({ pool: "antigravity:gemini:weekly" });
	assert.equal(windowCovers(weekly, "gemini-3-pro"), true);
	assert.equal(windowCovers(weekly, "claude-opus"), false);
	const claudePool = sample({ providerId: "claude-code", pool: "claude-code:5-hour" });
	assert.equal(windowCovers(claudePool, "claude-opus"), true);
});
