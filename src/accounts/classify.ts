// Ported from cliproxy/sdk/cliproxy/auth/conductor_cooldown.go @ 47f18e4
// (status -> cooldown table, nextQuotaCooldown, quotaCooldownAfterFailure)
// and cliproxy/sdk/cliproxy/auth/conductor_refresh.go @ 47f18e4
// (quotaBackoffBase, quotaBackoffMax, minQuotaCooldownFloor, transientErrorCooldown).
import type { ModelId } from "../domain/ids.ts";
import type { AccountState, ModelState } from "../domain/state.ts";

export const ACCOUNT_BENCH_MS = 30 * 60_000;
export const MODEL_NOT_FOUND_BENCH_MS = 12 * 60 * 60_000;
export const QUOTA_BACKOFF_BASE_MS = 1_000;
export const QUOTA_BACKOFF_MAX_MS = 30 * 60_000;
export const MIN_QUOTA_COOLDOWN_FLOOR_MS = 10_000;
export const TRANSIENT_BENCH_MS = 60_000;

// The request itself was wrong (bad body, too large, unprocessable). Upstream
// marks these request_scoped: no account or model is benched.
const REQUEST_SCOPED: ReadonlySet<number> = new Set([400, 413, 422]);

export type CallOutcome =
	| { kind: "success"; model: ModelId }
	| {
			kind: "http";
			model: ModelId;
			status: number;
			retryAfterMs: number | null;
			resetsAt?: number;
			bodySummary: string;
	  }
	| { kind: "invalid_grant"; model: ModelId; bodySummary?: string }
	| { kind: "stream_truncated"; model: ModelId }
	| { kind: "network"; model: ModelId; message: string };

function benchModel(
	models: Map<ModelId, ModelState>,
	model: ModelId,
	prev: ModelState | undefined,
	patch: Partial<ModelState>,
): void {
	const base = prev ?? { retryAfter: null, backoffLevel: 0, reason: null, lastError: null };
	models.set(model, { ...base, ...patch });
}

// A later failure only extends a still-live cooldown; it never shortens one
// (conductor_cooldown.go "A later failure only extends a still-live cooldown").
function neverShorter(until: number, prev: ModelState | undefined, now: number): number {
	const prevUntil = prev?.retryAfter ?? null;
	if (prevUntil !== null && prevUntil > until && prevUntil > now) return prevUntil;
	return until;
}

function accountBench(until: number, prevAccountUntil: number | null, now: number): number {
	if (prevAccountUntil !== null && prevAccountUntil > until && prevAccountUntil > now) {
		return prevAccountUntil;
	}
	return until;
}

// nextQuotaCooldown ports the upstream backoff ladder: 1s * 2^level, and once
// the duration reaches the 30 minute cap the level stops growing.
function nextQuotaCooldown(prevLevel: number): { cooldownMs: number; level: number } {
	const level = Math.max(0, prevLevel);
	const cooldownMs = QUOTA_BACKOFF_BASE_MS * 2 ** level;
	if (cooldownMs >= QUOTA_BACKOFF_MAX_MS) {
		return { cooldownMs: QUOTA_BACKOFF_MAX_MS, level };
	}
	return { cooldownMs, level: level + 1 };
}

function quotaFailure(
	prev: ModelState | undefined,
	now: number,
	retryAfterMs: number | null,
	resetsAt: number | undefined,
): { until: number; level: number } {
	// quotaCooldownAfterFailure: a failure landing inside an open quota window
	// reuses that window instead of escalating the backoff ladder.
	if (prev?.reason === "quota" && prev.retryAfter !== null && prev.retryAfter > now) {
		return { until: prev.retryAfter, level: prev.backoffLevel };
	}
	const prevLevel = prev?.backoffLevel ?? 0;
	if (resetsAt !== undefined && Number.isFinite(resetsAt)) {
		const resetAtMs = Math.floor(resetsAt * 1_000);
		if (resetAtMs > now) return { until: resetAtMs, level: prevLevel };
	}
	if (retryAfterMs !== null) {
		return { until: now + Math.max(retryAfterMs, MIN_QUOTA_COOLDOWN_FLOOR_MS), level: prevLevel };
	}
	const { cooldownMs, level } = nextQuotaCooldown(prevLevel);
	return { until: now + cooldownMs, level };
}

function transientUntil(now: number, retryAfterMs: number | null): number {
	if (retryAfterMs !== null && retryAfterMs > 0) return now + retryAfterMs;
	return now + TRANSIENT_BENCH_MS;
}

export function classify(
	outcome: CallOutcome,
	now: number,
	prev: ModelState | undefined,
	account: AccountState,
): AccountState {
	const models = new Map<ModelId, ModelState>(account.models);
	const model = outcome.model;

	if (outcome.kind === "success") {
		models.delete(model);
		const accountRetryAfter =
			account.accountRetryAfter !== null && account.accountRetryAfter <= now
				? null
				: account.accountRetryAfter;
		return {
			accountRetryAfter,
			accountReason: accountRetryAfter === null ? null : account.accountReason,
			models,
		};
	}

	const lastError =
		outcome.kind === "http"
			? { status: outcome.status, summary: outcome.bodySummary }
			: outcome.kind === "invalid_grant"
				? { status: null, summary: outcome.bodySummary ?? "invalid_grant" }
				: outcome.kind === "stream_truncated"
					? { status: null, summary: "stream_truncated" }
					: { status: null, summary: outcome.message };

	if (outcome.kind === "invalid_grant") {
		const until = accountBench(now + ACCOUNT_BENCH_MS, account.accountRetryAfter, now);
		return { accountRetryAfter: until, accountReason: "unauthorized", models };
	}

	if (outcome.kind === "http") {
		const { status, retryAfterMs } = outcome;
		if (status === 401) {
			const until = accountBench(now + ACCOUNT_BENCH_MS, account.accountRetryAfter, now);
			return { accountRetryAfter: until, accountReason: "unauthorized", models };
		}
		if (REQUEST_SCOPED.has(status)) return account;
		if (status === 403) {
			benchModel(models, model, prev, {
				retryAfter: neverShorter(now + ACCOUNT_BENCH_MS, prev, now),
				reason: "forbidden",
				lastError,
			});
			return { ...account, models };
		}
		if (status === 402) {
			const until = accountBench(now + ACCOUNT_BENCH_MS, account.accountRetryAfter, now);
			return { accountRetryAfter: until, accountReason: "payment_required", models };
		}
		if (status === 404) {
			const until = retryAfterMs !== null && retryAfterMs > 0
				? now + retryAfterMs
				: now + MODEL_NOT_FOUND_BENCH_MS;
			benchModel(models, model, prev, {
				retryAfter: neverShorter(until, prev, now),
				reason: "not_found",
				lastError,
			});
			return { ...account, models };
		}
		if (status === 429) {
			const { until, level } = quotaFailure(prev, now, retryAfterMs, outcome.resetsAt);
			benchModel(models, model, prev, {
				retryAfter: neverShorter(until, prev, now),
				backoffLevel: level,
				reason: "quota",
				lastError,
			});
			return { ...account, models };
		}
		// 408, 5xx and every other status take the upstream default branch:
		// a brief model-scoped transient bench so the next account is tried.
		benchModel(models, model, prev, {
			retryAfter: neverShorter(transientUntil(now, retryAfterMs), prev, now),
			reason: "transient",
			lastError,
		});
		return { ...account, models };
	}

	if (outcome.kind === "stream_truncated") {
		benchModel(models, model, prev, {
			retryAfter: neverShorter(now + TRANSIENT_BENCH_MS, prev, now),
			reason: "stream_truncated",
			lastError,
		});
		return { ...account, models };
	}

	benchModel(models, model, prev, {
		retryAfter: neverShorter(now + TRANSIENT_BENCH_MS, prev, now),
		reason: "transient",
		lastError,
	});
	return { ...account, models };
}
