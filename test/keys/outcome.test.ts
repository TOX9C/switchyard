import { test } from "node:test";
import assert from "node:assert/strict";
import {
	applyOutcome,
	classifyStatus,
	isRetryable,
	parseRetryAfterMs,
	type KeyOutcome,
} from "../../src/keys/outcome.ts";
import { credentialKey, type KeyState } from "../../src/storage/repo.ts";
import type { KeyPolicy } from "../../src/domain/types.ts";

const CONN = "nvidia/work";
const NOW = 1_000_000;

const POLICY: KeyPolicy = {
	strategy: "fill-first",
	stickyLimit: 3,
	cooldownMs: 60_000,
	retryDelayMs: 0,
};

function freshState(): KeyState {
	return {
		credentialId: credentialKey(CONN, "A"),
		status: "active",
		consecutiveFailures: 0,
		cooldownUntil: null,
		lastUsedAt: null,
		consecutiveUses: 0,
		backoffLevel: 0,
		requests: 0,
		failures: 0,
		inputTokens: 0,
		outputTokens: 0,
	};
}

test("two auth failures invalidate", () => {
	let s = freshState();
	s = applyOutcome(s, { kind: "auth-failed" }, POLICY, NOW);
	assert.equal(s.status, "warning");
	assert.equal(s.consecutiveFailures, 1);
	assert.equal(s.failures, 1);

	s = applyOutcome(s, { kind: "auth-failed" }, POLICY, NOW);
	assert.equal(s.status, "invalid");
	assert.equal(s.consecutiveFailures, 2);
	assert.equal(s.failures, 2);
});

test("402 invalidates immediately", () => {
	const s = applyOutcome(freshState(), classifyStatus(402, null, NOW), POLICY, NOW);
	assert.equal(s.status, "invalid");
	assert.equal(s.failures, 1);
});

test("429 uses Retry-After over cooldownMs", () => {
	const o = classifyStatus(429, "30", NOW);
	assert.deepEqual(o, { kind: "rate-limited", retryAfterMs: 30_000 });

	const s = applyOutcome(freshState(), o, POLICY, NOW);
	assert.equal(s.cooldownUntil, NOW + 30_000);
	assert.equal(s.backoffLevel, 1);
	assert.equal(s.status, "active");

	const oNull = classifyStatus(429, null, NOW);
	assert.deepEqual(oNull, { kind: "rate-limited", retryAfterMs: null });
	const s2 = applyOutcome(freshState(), oNull, POLICY, NOW);
	assert.equal(s2.cooldownUntil, NOW + POLICY.cooldownMs);
});

test("retry-after clamps", () => {
	assert.equal(parseRetryAfterMs("99999999", NOW), 21_600_000);
	assert.equal(parseRetryAfterMs("Thu, 01 Jan 1970 00:00:00 GMT", NOW), 0);
	assert.equal(parseRetryAfterMs("abc", NOW), null);
	assert.equal(parseRetryAfterMs(null, NOW), null);
});

test("success clears cooldown and consecutive failures, keeps lifetime failures", () => {
	const s = {
		...freshState(),
		status: "warning" as const,
		consecutiveFailures: 2,
		failures: 3,
		cooldownUntil: NOW + 1000,
		backoffLevel: 2,
		inputTokens: 5,
		outputTokens: 7,
	};
	const r = applyOutcome(s, { kind: "success", inputTokens: 10, outputTokens: null }, POLICY, NOW);
	assert.equal(r.status, "active");
	assert.equal(r.consecutiveFailures, 0);
	assert.equal(r.failures, 3);
	assert.equal(r.cooldownUntil, null);
	assert.equal(r.backoffLevel, 0);
	assert.equal(r.inputTokens, 15);
	assert.equal(r.outputTokens, 7);
});

test("applyOutcome does not mutate input", () => {
	const s = Object.freeze({
		...freshState(),
		status: "warning" as const,
		cooldownUntil: NOW + 500,
	});
	const snapshot = { ...s };
	const r = applyOutcome(s, { kind: "rate-limited", retryAfterMs: 1000 }, POLICY, NOW);
	assert.notEqual(r, s);
	assert.deepEqual(s, snapshot);
	assert.equal(r.cooldownUntil, NOW + 1000);
});

test("classifyStatus table", () => {
	const cases: [number, KeyOutcome["kind"]][] = [
		[400, "client-error"],
		[401, "auth-failed"],
		[402, "payment-required"],
		[403, "forbidden"],
		[404, "client-error"],
		[408, "server-error"],
		[429, "rate-limited"],
		[500, "server-error"],
		[502, "server-error"],
		[503, "server-error"],
		[504, "server-error"],
	];
	for (const [status, kind] of cases) {
		assert.equal(classifyStatus(status, null, NOW).kind, kind, `status ${status}`);
	}
	assert.equal(isRetryable({ kind: "success", inputTokens: null, outputTokens: null }), false);
	assert.equal(isRetryable({ kind: "client-error" }), false);
	assert.equal(isRetryable({ kind: "rate-limited", retryAfterMs: null }), true);
	assert.equal(isRetryable({ kind: "auth-failed" }), true);
	assert.equal(isRetryable({ kind: "payment-required" }), true);
	assert.equal(isRetryable({ kind: "server-error" }), true);
	assert.equal(isRetryable({ kind: "network-error" }), true);
});

test("403 is forbidden: retry another key without counting toward invalid", () => {
	const s0 = Object.freeze(freshState());
	const s = applyOutcome(applyOutcome(s0, { kind: "forbidden" }, POLICY, NOW), { kind: "forbidden" }, POLICY, NOW);
	assert.equal(s.status, "active");
	assert.equal(s.consecutiveFailures, 0);
	assert.equal(s.failures, 2);
	assert.equal(s.cooldownUntil, null);
	assert.equal(isRetryable({ kind: "forbidden" }), true);
});
