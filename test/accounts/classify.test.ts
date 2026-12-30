import assert from "node:assert/strict";
import { test } from "node:test";
import { accountId, modelId, type ModelId } from "../../src/domain/ids.ts";
import { createAccountState, createModelState, type AccountState, type ModelState } from "../../src/domain/state.ts";
import {
	ACCOUNT_BENCH_MS,
	MIN_QUOTA_COOLDOWN_FLOOR_MS,
	MODEL_NOT_FOUND_BENCH_MS,
	QUOTA_BACKOFF_MAX_MS,
	TRANSIENT_BENCH_MS,
	classify,
	type CallOutcome,
} from "../../src/accounts/classify.ts";
import { blockReason } from "../../src/accounts/blocked.ts";
import { createAccount } from "../../src/domain/account.ts";

const NOW = 1_700_000_000_000;
const MODEL_A = modelId("agy/gemini-3-pro");
const MODEL_B = modelId("agy/gemini-3-flash");

function emptyState(): AccountState {
	return createAccountState();
}

function stateWithModel(model: ModelId, patch: Partial<ModelState> = {}): AccountState {
	return createAccountState({
		models: [[model, createModelState(patch)]],
	});
}

function http(status: number, retryAfterMs: number | null = null, resetsAt?: number): CallOutcome {
	return {
		kind: "http",
		model: MODEL_A,
		status,
		retryAfterMs,
		...(resetsAt === undefined ? {} : { resetsAt }),
		bodySummary: `HTTP ${status}`,
	};
}

test("success clears only that model's state", () => {
	const prev = stateWithModel(MODEL_A, { reason: "quota", retryAfter: NOW + 60_000, backoffLevel: 3 });
	const withB = createAccountState({
		models: [
			[MODEL_A, prev.models.get(MODEL_A)!],
			[MODEL_B, createModelState({ reason: "not_found", retryAfter: NOW + 12 * 60 * 60_000 })],
		],
	});
	const next = classify({ kind: "success", model: MODEL_A }, NOW, prev.models.get(MODEL_A), withB);
	assert.equal(next.models.has(MODEL_A), false);
	assert.equal(next.models.get(MODEL_B)?.reason, "not_found");
});

test("success clears an expired account bench", () => {
	const account = createAccountState({ accountRetryAfter: NOW - 1, accountReason: "unauthorized" });
	const next = classify({ kind: "success", model: MODEL_A }, NOW, undefined, account);
	assert.equal(next.accountRetryAfter, null);
	assert.equal(next.accountReason, null);
});

test("403 benches only the model: a key may be barred from one model", () => {
	const next = classify(http(403), NOW, undefined, emptyState());
	assert.equal(next.accountRetryAfter, null);
	const ms = next.models.get(MODEL_A)!;
	assert.equal(ms.reason, "forbidden");
	assert.equal(ms.retryAfter, NOW + ACCOUNT_BENCH_MS);
});

test("400, 413 and 422 are request-scoped and bench nothing", () => {
	for (const status of [400, 413, 422]) {
		const before = emptyState();
		const next = classify(http(status), NOW, undefined, before);
		assert.equal(next, before, String(status));
	}
});

test("account-level benches: 401, invalid_grant, 402", () => {
	const cases: Array<[CallOutcome, "unauthorized" | "payment_required"]> = [
		[http(401), "unauthorized"],
		[{ kind: "invalid_grant", model: MODEL_A }, "unauthorized"],
		[http(402), "payment_required"],
	];
	for (const [outcome, reason] of cases) {
		const next = classify(outcome, NOW, undefined, emptyState());
		assert.equal(next.accountRetryAfter, NOW + ACCOUNT_BENCH_MS, outcome.kind);
		assert.equal(next.accountReason, reason, outcome.kind);
		assert.equal(next.models.size, 0, "account bench writes no model state");
	}
});

test("404 benches the model for 12h or Retry-After", () => {
	const noHint = classify(http(404), NOW, undefined, emptyState());
	const ms = noHint.models.get(MODEL_A)!;
	assert.equal(ms.retryAfter, NOW + MODEL_NOT_FOUND_BENCH_MS);
	assert.equal(ms.reason, "not_found");
	assert.equal(ms.lastError?.status, 404);

	const withHint = classify(http(404, 5_000), NOW, undefined, emptyState());
	assert.equal(withHint.models.get(MODEL_A)?.retryAfter, NOW + 5_000);
});

test("429 without Retry-After doubles backoff from 1s and caps at 30min", () => {
	let state = emptyState();
	const levels: number[] = [];
	const untils: number[] = [];
	for (let i = 0; i < 14; i++) {
		const t = NOW + i * QUOTA_BACKOFF_MAX_MS;
		const prevModel = state.models.get(MODEL_A);
		state = classify(http(429), t, prevModel, state);
		const ms = state.models.get(MODEL_A)!;
		levels.push(ms.backoffLevel);
		untils.push(ms.retryAfter! - t);
	}
	assert.deepEqual(untils.slice(0, 4), [1_000, 2_000, 4_000, 8_000]);
	assert.equal(untils[10], 1_024_000);
	assert.equal(untils[11], QUOTA_BACKOFF_MAX_MS);
	assert.equal(untils[12], QUOTA_BACKOFF_MAX_MS);
	assert.equal(levels[11], 11);
	assert.equal(levels[12], 11, "level stops growing once capped");
});

test("429 with Retry-After uses the hint with the 10s floor", () => {
	const hinted = classify(http(429, 45_000), NOW, undefined, emptyState());
	const ms = hinted.models.get(MODEL_A)!;
	assert.equal(ms.retryAfter, NOW + 45_000);
	assert.equal(ms.reason, "quota");
	assert.equal(ms.backoffLevel, 0, "hint does not advance the backoff level");

	const floored = classify(http(429, 2_000), NOW, undefined, emptyState());
	assert.equal(floored.models.get(MODEL_A)?.retryAfter, NOW + MIN_QUOTA_COOLDOWN_FLOOR_MS);
});

test("429 with resets_at uses the absolute reset timestamp", () => {
	const resetAt = (NOW + 45_000) / 1_000;
	const next = classify(http(429, 60_000, resetAt), NOW, undefined, emptyState());
	assert.equal(next.models.get(MODEL_A)?.retryAfter, Math.floor(resetAt * 1_000));
	assert.equal(next.models.get(MODEL_A)?.reason, "quota");
});

test("429 inside an open quota window reuses it without escalating", () => {
	const open = stateWithModel(MODEL_A, {
		reason: "quota",
		retryAfter: NOW + 90_000,
		backoffLevel: 4,
	});
	const next = classify(http(429), NOW, open.models.get(MODEL_A), open);
	const ms = next.models.get(MODEL_A)!;
	assert.equal(ms.retryAfter, NOW + 90_000);
	assert.equal(ms.backoffLevel, 4);
});

test("a later failure never shortens a live bench", () => {
	const benched = stateWithModel(MODEL_A, { reason: "not_found", retryAfter: NOW + 12 * 60 * 60_000 });
	const next = classify(http(408), NOW, benched.models.get(MODEL_A), benched);
	assert.equal(next.models.get(MODEL_A)?.retryAfter, NOW + 12 * 60 * 60_000);
});

test("408 and 5xx bench the model transiently for 60s or Retry-After", () => {
	for (const status of [408, 500, 502, 503, 504, 529]) {
		const next = classify(http(status), NOW, undefined, emptyState());
		const ms = next.models.get(MODEL_A)!;
		assert.equal(ms.retryAfter, NOW + TRANSIENT_BENCH_MS, `status ${status}`);
		assert.equal(ms.reason, "transient");
	}
	const hinted = classify(http(503, 3_000), NOW, undefined, emptyState());
	assert.equal(hinted.models.get(MODEL_A)?.retryAfter, NOW + 3_000);
});

test("network error benches the model transiently", () => {
	const next = classify(
		{ kind: "network", model: MODEL_A, message: "ECONNRESET" },
		NOW,
		undefined,
		emptyState(),
	);
	const ms = next.models.get(MODEL_A)!;
	assert.equal(ms.retryAfter, NOW + TRANSIENT_BENCH_MS);
	assert.equal(ms.reason, "transient");
	assert.equal(ms.lastError?.summary, "ECONNRESET");
});

test("stream_truncated benches the model like transient", () => {
	const next = classify({ kind: "stream_truncated", model: MODEL_A }, NOW, undefined, emptyState());
	const ms = next.models.get(MODEL_A)!;
	assert.equal(ms.retryAfter, NOW + TRANSIENT_BENCH_MS);
	assert.equal(ms.reason, "stream_truncated");
});

test("a 429 on one model leaves the same account free for other models", () => {
	const next = classify(http(429), NOW, undefined, emptyState());
	const account = createAccount({ id: "a1", provider: "agy", label: "acct", secret: "s" });
	assert.equal(blockReason(account, next, MODEL_B, NOW), null);
	assert.equal(blockReason(account, next, MODEL_A, NOW)?.reason, "quota");
});

test("blockReason reports disabled, account and model blocks", () => {
	const account = createAccount({ id: "a1", provider: "agy", label: "acct", secret: "s" });
	const disabled = createAccount({ id: "a2", provider: "agy", label: "off", secret: "s", enabled: false });

	assert.deepEqual(blockReason(disabled, emptyState(), MODEL_A, NOW), { reason: "disabled", until: null });

	const benched = classify(http(401), NOW, undefined, emptyState());
	assert.deepEqual(blockReason(account, benched, MODEL_A, NOW), {
		reason: "unauthorized",
		until: NOW + ACCOUNT_BENCH_MS,
	});
	assert.equal(blockReason(account, benched, MODEL_A, NOW + ACCOUNT_BENCH_MS + 1), null);

	const modelBenched = stateWithModel(MODEL_A, { reason: "not_found", retryAfter: NOW + 1000 });
	assert.deepEqual(blockReason(account, modelBenched, MODEL_A, NOW), {
		reason: "not_found",
		until: NOW + 1000,
	});
	assert.equal(blockReason(account, modelBenched, MODEL_B, NOW), null);
	assert.equal(blockReason(account, emptyState(), MODEL_A, NOW), null);
});
