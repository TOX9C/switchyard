// Overview admin API: the first screen's health summary — broken and benched
// accounts, failed calls in the last hour, exhausted quota pools and today's
// request/token totals.
import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../domain/account.ts";
import { getAccount, loadAccountState } from "../storage/accounts.ts";
import { latestQuotaSamples } from "../quota/store.ts";
import { quotaStaleAt } from "../quota/types.ts";
import { queryUsage } from "../usage/query.ts";

export type OverviewRoutesDeps = {
	db: DatabaseSync;
	now?: () => number;
};

const FAILED_WINDOW_MS = 60 * 60_000;
const EXHAUSTED_REMAINING = 0.05;
const MAX_MODEL_BENCHES = 100;

type BenchEntry = {
	accountId: string;
	provider: string;
	label: string;
	reason: string | null;
	until: number;
};

type FailedCallEntry = {
	id: string;
	startedAt: number;
	provider: string;
	model: string;
	accountLabel: string | null;
	status: number | null;
	failure: string | null;
	errorSummary: string | null;
};

type ExhaustedPool = {
	providerId: string;
	accountId: string;
	accountLabel: string | null;
	pool: string;
	model: string | null;
	usedFraction: number | null;
	remaining: number | null;
	resetAt: number | null;
	at: number;
};

function allAccounts(db: DatabaseSync): Account[] {
	const ids = (db.prepare("SELECT id FROM accounts ORDER BY provider_id, priority, id").all() as Array<{ id: string }>).map(
		(row) => row.id,
	);
	return ids.map((id) => getAccount(db, id)).filter((account): account is Account => account !== null);
}

function isExhausted(usedFraction: number | null, remaining: number | null): boolean {
	if (usedFraction !== null) return usedFraction >= 1 - EXHAUSTED_REMAINING;
	return remaining !== null && remaining <= EXHAUSTED_REMAINING;
}

function overview(db: DatabaseSync, now: number) {
	const broken: BenchEntry[] = [];
	const benched: BenchEntry[] = [];
	const modelBenches: Array<BenchEntry & { model: string }> = [];
	for (const account of allAccounts(db)) {
		const state = loadAccountState(db, account.id);
		if (state.accountRetryAfter !== null && state.accountRetryAfter > now) {
			const entry: BenchEntry = {
				accountId: account.id,
				provider: account.provider,
				label: account.label,
				reason: state.accountReason,
				until: state.accountRetryAfter,
			};
			benched.push(entry);
			if (state.accountReason === "unauthorized" || state.accountReason === "payment_required") {
				broken.push(entry);
			}
		}
		for (const [model, modelState] of state.models) {
			if (modelState.retryAfter === null || modelState.retryAfter <= now) continue;
			modelBenches.push({
				accountId: account.id,
				provider: account.provider,
				label: account.label,
				model,
				reason: modelState.reason,
				until: modelState.retryAfter,
			});
		}
	}
	benched.sort((a, b) => a.until - b.until || a.accountId.localeCompare(b.accountId));
	broken.sort((a, b) => a.until - b.until || a.accountId.localeCompare(b.accountId));
	modelBenches.sort((a, b) => a.until - b.until || a.accountId.localeCompare(b.accountId));

	const failedSince = now - FAILED_WINDOW_MS;
	const failedCountRow = db
		.prepare("SELECT COUNT(*) AS total FROM calls WHERE state = 'failed' AND started_at >= ?")
		.get(failedSince) as { total: number };
	const failedRows = db
		.prepare(
			`SELECT id, started_at, provider, model, account_label, status, failure, error_summary
			 FROM calls WHERE state = 'failed' AND started_at >= ?
			 ORDER BY started_at DESC LIMIT 5`,
		)
		.all(failedSince) as Array<Record<string, unknown>>;
	const failedCalls: FailedCallEntry[] = failedRows.map((row) => ({
		id: String(row.id),
		startedAt: Number(row.started_at),
		provider: String(row.provider),
		model: String(row.model),
		accountLabel: row.account_label === null ? null : String(row.account_label),
		status: row.status === null ? null : Number(row.status),
		failure: row.failure === null ? null : String(row.failure),
		errorSummary: row.error_summary === null ? null : String(row.error_summary),
	}));

	const exhaustedPools: ExhaustedPool[] = [];
	for (const sample of latestQuotaSamples(db)) {
		if (now >= quotaStaleAt(sample.at, sample.resetAt)) continue;
		if (!isExhausted(sample.usedFraction, sample.remaining)) continue;
		exhaustedPools.push({
			providerId: sample.providerId,
			accountId: sample.accountId,
			accountLabel: getAccount(db, sample.accountId)?.label ?? null,
			pool: sample.pool,
			model: sample.model === "" ? null : sample.model,
			usedFraction: sample.usedFraction,
			remaining: sample.remaining,
			resetAt: sample.resetAt,
			at: sample.at,
		});
	}
	exhaustedPools.sort(
		(a, b) => a.providerId.localeCompare(b.providerId) || a.pool.localeCompare(b.pool) || a.accountId.localeCompare(b.accountId),
	);

	const usage = queryUsage(db, "today", { now });
	const t = usage.totals;
	return {
		generatedAt: now,
		accounts: {
			broken,
			benched,
			modelBenches: modelBenches.slice(0, MAX_MODEL_BENCHES),
		},
		failedCalls: {
			lastHour: Number(failedCountRow.total),
			latest: failedCalls,
		},
		exhaustedPools,
		today: {
			requests: t.requests,
			failures: t.failures,
			inputTokens: t.input.total,
			outputTokens: t.output.total,
			totalTokens: t.input.total + t.output.total + t.unclassified,
		},
	};
}

export function overviewRoutes(deps: OverviewRoutesDeps) {
	const now = deps.now ?? (() => Date.now());
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/overview", async () => overview(deps.db, now()));
	};
}
