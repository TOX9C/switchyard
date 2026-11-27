// Usage rollup queries over daily_usage. Rollup semantics follow
// omniroute src/lib/usage (per-day provider/model/account totals with
// cache-read/cache-write/reasoning buckets) and the old Switchyard
// usageTotals/usageBreakdown shape.
//
// Imported history has two grains in daily_usage (see
// scripts/import-switchyard/usage.ts):
//   - per-model rows: real model and client_protocol, account_id is a
//     connection-level pseudo id `<provider>--<connection>`;
//   - per-account rows: real account_id, model = '' and client_protocol = ''
//     meaning "all models / all client protocols" (from old key_usage).
// Totals and the provider/model breakdowns count request-grain rows only
// (model <> '') so imported history is not double counted; the account
// breakdown groups every row by account_id, where each group stays single-grain.
import type { DatabaseSync } from "node:sqlite";
import { localDay } from "./day.ts";

export type UsageRange = "today" | "month" | "all";

export type UsageAggregate = {
	requests: number;
	failures: number;
	input: { total: number; uncached: number; cacheRead: number; cacheWrite: number };
	output: { total: number; nonReasoning: number; reasoning: number };
	unclassified: number;
	inconsistentRequests: number;
	unknownUsageRequests: number;
	tokensPerSecond: number | null;
	meanTtftMs: number | null;
	meanLatencyMs: number | null;
};

export type UsageGroup = UsageAggregate & { key: string };

export type UsageReport = {
	range: UsageRange;
	fromDay: string | null;
	toDay: string | null;
	totals: UsageAggregate;
	byProvider: UsageGroup[];
	byModel: UsageGroup[];
	byAccount: UsageGroup[];
};

export type UsageQueryOptions = {
	now?: number;
	timeZone?: string;
};

type Row = Record<string, unknown>;

const SUMS = `
	SUM(requests) AS requests,
	SUM(failures) AS failures,
	SUM(input_uncached) AS input_uncached,
	SUM(cache_read) AS cache_read,
	SUM(cache_write) AS cache_write,
	SUM(output_non_reasoning) AS output_non_reasoning,
	SUM(reasoning) AS reasoning,
	SUM(unclassified) AS unclassified,
	SUM(inconsistent_requests) AS inconsistent_requests,
	SUM(unknown_usage_requests) AS unknown_usage_requests,
	SUM(latency_ms_sum) AS latency_ms_sum,
	SUM(latency_count) AS latency_count,
	SUM(ttft_ms_sum) AS ttft_ms_sum,
	SUM(ttft_count) AS ttft_count,
	SUM(gen_ms_sum) AS gen_ms_sum,
	SUM(gen_output_tokens) AS gen_output_tokens
`;

const num = (value: unknown): number => (typeof value === "number" ? value : 0);

function aggregate(row: Row): UsageAggregate {
	const inputTotal = num(row.input_uncached) + num(row.cache_read) + num(row.cache_write);
	const outputTotal = num(row.output_non_reasoning) + num(row.reasoning);
	const genMs = num(row.gen_ms_sum);
	const genOutput = num(row.gen_output_tokens);
	const ttftCount = num(row.ttft_count);
	const latencyCount = num(row.latency_count);
	return {
		requests: num(row.requests),
		failures: num(row.failures),
		input: {
			total: inputTotal,
			uncached: num(row.input_uncached),
			cacheRead: num(row.cache_read),
			cacheWrite: num(row.cache_write),
		},
		output: {
			total: outputTotal,
			nonReasoning: num(row.output_non_reasoning),
			reasoning: num(row.reasoning),
		},
		unclassified: num(row.unclassified),
		inconsistentRequests: num(row.inconsistent_requests),
		unknownUsageRequests: num(row.unknown_usage_requests),
		tokensPerSecond: genMs > 0 && genOutput > 0 ? genOutput / (genMs / 1000) : null,
		meanTtftMs: ttftCount > 0 ? num(row.ttft_ms_sum) / ttftCount : null,
		meanLatencyMs: latencyCount > 0 ? num(row.latency_ms_sum) / latencyCount : null,
	};
}

function dayBounds(range: UsageRange, now: number, timeZone: string | undefined): { fromDay: string | null; toDay: string | null } {
	const today = localDay(now, timeZone);
	if (range === "all") return { fromDay: null, toDay: null };
	if (range === "today") return { fromDay: today, toDay: today };
	return { fromDay: `${today.slice(0, 7)}-01`, toDay: today };
}

function whereFor(fromDay: string | null, toDay: string | null, requestGrainOnly: boolean): { sql: string; params: string[] } {
	const parts: string[] = [];
	const params: string[] = [];
	if (fromDay !== null) {
		parts.push("day >= ?");
		params.push(fromDay);
	}
	if (toDay !== null) {
		parts.push("day <= ?");
		params.push(toDay);
	}
	if (requestGrainOnly) parts.push("model <> ''");
	return { sql: parts.length === 0 ? "" : `WHERE ${parts.join(" AND ")}`, params };
}

const EMPTY: UsageAggregate = {
	requests: 0,
	failures: 0,
	input: { total: 0, uncached: 0, cacheRead: 0, cacheWrite: 0 },
	output: { total: 0, nonReasoning: 0, reasoning: 0 },
	unclassified: 0,
	inconsistentRequests: 0,
	unknownUsageRequests: 0,
	tokensPerSecond: null,
	meanTtftMs: null,
	meanLatencyMs: null,
};

function groupBy(db: DatabaseSync, column: string, where: { sql: string; params: string[] }): UsageGroup[] {
	const rows = db
		.prepare(
			`SELECT ${column} AS key, ${SUMS} FROM daily_usage ${where.sql}
			 GROUP BY ${column}
			 ORDER BY (SUM(input_uncached) + SUM(cache_read) + SUM(cache_write)
				+ SUM(output_non_reasoning) + SUM(reasoning) + SUM(unclassified)) DESC, key`,
		)
		.all(...where.params) as Row[];
	return rows.map((row) => ({ key: String(row.key ?? ""), ...aggregate(row) }));
}

export function queryUsage(db: DatabaseSync, range: UsageRange, options: UsageQueryOptions = {}): UsageReport {
	const now = options.now ?? Date.now();
	const { fromDay, toDay } = dayBounds(range, now, options.timeZone);
	const requestGrain = whereFor(fromDay, toDay, true);
	const allRows = whereFor(fromDay, toDay, false);

	const totalsRow = db.prepare(`SELECT ${SUMS} FROM daily_usage ${requestGrain.sql}`).get(...requestGrain.params) as Row | undefined;
	return {
		range,
		fromDay,
		toDay,
		totals: totalsRow === undefined ? { ...EMPTY } : aggregate(totalsRow),
		byProvider: groupBy(db, "provider_id", requestGrain),
		byModel: groupBy(db, "model", requestGrain),
		byAccount: groupBy(db, "account_id", allRows),
	};
}
