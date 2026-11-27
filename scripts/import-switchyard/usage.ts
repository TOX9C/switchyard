// One-time import of old Switchyard usage history (daily_usage, key_usage,
// hourly_usage) into the new daily_usage / hourly_usage tables.
//
// Grain mapping (documented choice): the old daily_usage is keyed by
// (day, provider, connection, model, client_protocol) — one row per model and
// client protocol per connection, with no credential dimension. It lands in
// daily_usage as "per-model rows" whose account_id is a connection-level pseudo
// id `<provider>--<connection>` (two segments; real account ids have three).
// The old key_usage is keyed by (day, provider, connection, credential) with no
// model or client protocol. It lands as "per-account rows" with the real
// account id `<provider>--<connection>--<credential>` and model = '',
// client_protocol = '' meaning "all models / all client protocols". Queries in
// src/usage/query.ts count request-grain rows (model <> '') for totals and
// provider/model breakdowns so history is not double counted.
//
// Token mapping: old rows have input_tokens, cached_input_tokens,
// output_tokens, reasoning_tokens and no cache-write split, so
// cached -> cache_read, input - cached -> input_uncached (impossible rows go to unclassified),
// output - reasoning -> output_non_reasoning, cache_write = 0.
import type { DatabaseSync } from "node:sqlite";

export type UsageImportCounts = {
	dailyUsageRows: number;
	accountUsageRows: number;
	hourlyUsageRows: number;
};

type OldDailyUsageRow = {
	day: string;
	provider_id: string;
	connection_id: string;
	model: string;
	client_protocol: string;
	requests: number;
	input_tokens: number;
	output_tokens: number;
	cached_input_tokens: number;
	reasoning_tokens: number;
	unknown_token_requests: number;
	latency_ms_sum: number;
	latency_count: number;
	ttft_ms_sum: number;
	ttft_count: number;
	gen_ms_sum: number;
	gen_output_tokens: number;
};

type OldKeyUsageRow = {
	day: string;
	provider_id: string;
	connection_id: string;
	credential_id: string;
	attempts: number;
	failures: number;
	input_tokens: number;
	output_tokens: number;
	gen_ms_sum: number;
	gen_output_tokens: number;
};

type OldHourlyUsageRow = {
	day: string;
	hour: number;
	requests: number;
	errors: number;
	input_tokens: number;
	output_tokens: number;
};

const clean = (value: string): string => value.replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "");

// Same id scheme as scripts/import-switchyard/main.ts accountIdFor.
export function importedAccountId(providerId: string, connectionId: string, credentialId: string): string {
	return `${clean(providerId)}--${clean(connectionId)}--${clean(credentialId)}`;
}

// Connection-level pseudo account id for old daily_usage rows.
export function importedConnectionId(providerId: string, connectionId: string): string {
	return `${clean(providerId)}--${clean(connectionId)}`;
}

const num = (value: unknown): number => (typeof value === "number" ? value : 0);

// A row whose cached count exceeds its input, or reasoning exceeds output,
// cannot be split honestly. Like CLIProxyAPI's inconsistent breakdown, keep
// its total as unclassified and count its requests as inconsistent.
function splitTokens(input: number, cached: number, output: number, reasoning: number, requests: number) {
	if (cached > input || reasoning > output || input < 0 || output < 0) {
		return {
			inputUncached: 0,
			cacheRead: 0,
			outputNonReasoning: 0,
			reasoning: 0,
			unclassified: Math.max(0, input) + Math.max(0, output),
			inconsistentRequests: requests,
		};
	}
	return {
		inputUncached: input - Math.max(0, cached),
		cacheRead: Math.max(0, cached),
		outputNonReasoning: output - Math.max(0, reasoning),
		reasoning: Math.max(0, reasoning),
		unclassified: 0,
		inconsistentRequests: 0,
	};
}

const DAILY_UPSERT = `
	INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol,
		requests, failures, input_uncached, cache_read, cache_write,
		output_non_reasoning, reasoning, unclassified,
		inconsistent_requests, unknown_usage_requests,
		latency_ms_sum, latency_count, ttft_ms_sum, ttft_count,
		gen_ms_sum, gen_output_tokens)
	VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(day, provider_id, account_id, model, client_protocol) DO UPDATE SET
		requests = excluded.requests,
		failures = excluded.failures,
		input_uncached = excluded.input_uncached,
		cache_read = excluded.cache_read,
		output_non_reasoning = excluded.output_non_reasoning,
		reasoning = excluded.reasoning,
		unclassified = excluded.unclassified,
		inconsistent_requests = excluded.inconsistent_requests,
		unknown_usage_requests = excluded.unknown_usage_requests,
		latency_ms_sum = excluded.latency_ms_sum,
		latency_count = excluded.latency_count,
		ttft_ms_sum = excluded.ttft_ms_sum,
		ttft_count = excluded.ttft_count,
		gen_ms_sum = excluded.gen_ms_sum,
		gen_output_tokens = excluded.gen_output_tokens
`;

function hasTable(db: DatabaseSync, name: string): boolean {
	return (
		db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
	);
}

export function importUsage(oldDb: DatabaseSync, newDb: DatabaseSync): UsageImportCounts {
	const counts: UsageImportCounts = { dailyUsageRows: 0, accountUsageRows: 0, hourlyUsageRows: 0 };
	const hasDaily = hasTable(oldDb, "daily_usage");
	const hasKey = hasTable(oldDb, "key_usage");
	const hasHourly = hasTable(oldDb, "hourly_usage");

	const dailyStmt = newDb.prepare(DAILY_UPSERT);
	if (hasDaily) {
		const dailyRows = oldDb
			.prepare(
				`SELECT day, provider_id, connection_id, model, client_protocol,
					requests, input_tokens, output_tokens, cached_input_tokens, reasoning_tokens,
					unknown_token_requests, latency_ms_sum, latency_count,
					ttft_ms_sum, ttft_count, gen_ms_sum, gen_output_tokens
				 FROM daily_usage ORDER BY day, provider_id, connection_id, model, client_protocol`,
			)
			.all() as unknown as OldDailyUsageRow[];
		for (const row of dailyRows) {
			const tokens = splitTokens(num(row.input_tokens), num(row.cached_input_tokens), num(row.output_tokens), num(row.reasoning_tokens), num(row.requests));
			dailyStmt.run(
				row.day,
				row.provider_id,
				importedConnectionId(row.provider_id, row.connection_id),
				row.model,
				row.client_protocol,
				num(row.requests),
				0,
				tokens.inputUncached,
				tokens.cacheRead,
				tokens.outputNonReasoning,
				tokens.reasoning,
				tokens.unclassified,
				tokens.inconsistentRequests,
				num(row.unknown_token_requests),
				num(row.latency_ms_sum),
				num(row.latency_count),
				num(row.ttft_ms_sum),
				num(row.ttft_count),
				num(row.gen_ms_sum),
				num(row.gen_output_tokens),
			);
			counts.dailyUsageRows += 1;
		}
	}

	if (hasKey) {
		const keyRows = oldDb
			.prepare(
				`SELECT day, provider_id, connection_id, credential_id,
					attempts, failures, input_tokens, output_tokens, gen_ms_sum, gen_output_tokens
				 FROM key_usage ORDER BY day, provider_id, connection_id, credential_id`,
			)
			.all() as unknown as OldKeyUsageRow[];
		for (const row of keyRows) {
			// Per-account rollup: no model or client protocol in the old table, so
			// both stay '' ("all"). Failed attempts had no usage, so they count as
			// unknown-usage requests. Old key_usage has no cache/reasoning split.
			dailyStmt.run(
				row.day,
				row.provider_id,
				importedAccountId(row.provider_id, row.connection_id, row.credential_id),
				"",
				"",
				num(row.attempts),
				num(row.failures),
				num(row.input_tokens),
				0,
				num(row.output_tokens),
				0,
				0,
				0,
				num(row.failures),
				0,
				0,
				0,
				0,
				num(row.gen_ms_sum),
				num(row.gen_output_tokens),
			);
			counts.accountUsageRows += 1;
		}
	}

	if (hasHourly) {
		const hourlyRows = oldDb
			.prepare("SELECT day, hour, requests, errors, input_tokens, output_tokens FROM hourly_usage ORDER BY day, hour")
			.all() as unknown as OldHourlyUsageRow[];
		const hourlyStmt = newDb.prepare(`
			INSERT INTO hourly_usage(day, hour, requests, failures, input_total, output_total)
			VALUES(?, ?, ?, ?, ?, ?)
			ON CONFLICT(day, hour) DO UPDATE SET
				requests = excluded.requests,
				failures = excluded.failures,
				input_total = excluded.input_total,
				output_total = excluded.output_total
		`);
		for (const row of hourlyRows) {
			hourlyStmt.run(row.day, num(row.hour), num(row.requests), num(row.errors), num(row.input_tokens), num(row.output_tokens));
			counts.hourlyUsageRows += 1;
		}
	}

	return counts;
}
