// Ported from omniroute src/lib/usage (daily/hourly rollup semantics) and
// switchyard main:src/storage/repo.ts addUsage timing rules.
import type { DatabaseSync } from "node:sqlite";
import type { TokenBreakdown } from "../domain/usage.ts";
import { localDay, localHour } from "./day.ts";

export type UsageCall = {
	now: number;
	provider: string;
	accountId: string;
	model: string;
	clientProtocol: string;
	ok: boolean;
	tokens: TokenBreakdown | null;
	latencyMs: number | null;
	ttftMs: number | null;
	genMs: number | null;
};

export type UsageOptions = {
	timeZone?: string;
};

function measured(value: number | null): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function tokenColumns(tokens: TokenBreakdown | null): {
	inputUncached: number;
	cacheRead: number;
	cacheWrite: number;
	outputNonReasoning: number;
	reasoning: number;
	unclassified: number;
	inconsistent: number;
	unknown: number;
	inputTotal: number;
	outputTotal: number;
	genOutputTokens: number;
} {
	if (tokens === null) {
		return {
			inputUncached: 0,
			cacheRead: 0,
			cacheWrite: 0,
			outputNonReasoning: 0,
			reasoning: 0,
			unclassified: 0,
			inconsistent: 0,
			unknown: 1,
			inputTotal: 0,
			outputTotal: 0,
			genOutputTokens: 0,
		};
	}
	return {
		inputUncached: tokens.input.uncached,
		cacheRead: tokens.input.cacheRead,
		cacheWrite: tokens.input.cacheWrite,
		outputNonReasoning: tokens.output.nonReasoning,
		reasoning: tokens.output.reasoning,
		unclassified: tokens.unclassified,
		inconsistent: tokens.quality === "inconsistent" ? 1 : 0,
		unknown: 0,
		inputTotal: tokens.input.total,
		outputTotal: tokens.output.total,
		genOutputTokens: tokens.output.total,
	};
}

// One UPSERT per table; the recorder wraps both writes in its terminal transaction.
// Unknown usage bumps unknown_usage_requests without adding tokens.
export function recordCall(db: DatabaseSync, call: UsageCall, options: UsageOptions = {}): void {
	const tz = options.timeZone;
	const day = localDay(call.now, tz);
	const tokens = tokenColumns(call.tokens);
	const latency = measured(call.latencyMs) ? Math.round(call.latencyMs) : null;
	const ttft = measured(call.ttftMs) ? Math.round(call.ttftMs) : null;
	const genOutput = tokens.genOutputTokens;
	const gen =
		call.ok && measured(call.genMs) && call.genMs > 0 && Number.isSafeInteger(genOutput) && genOutput > 0
			? Math.round(call.genMs)
			: null;

	db.prepare(`
		INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol,
			requests, failures, input_uncached, cache_read, cache_write,
			output_non_reasoning, reasoning, unclassified,
			inconsistent_requests, unknown_usage_requests,
			latency_ms_sum, latency_count, ttft_ms_sum, ttft_count,
			gen_ms_sum, gen_output_tokens)
		VALUES(?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(day, provider_id, account_id, model, client_protocol) DO UPDATE SET
			requests = requests + 1,
			failures = failures + excluded.failures,
			input_uncached = input_uncached + excluded.input_uncached,
			cache_read = cache_read + excluded.cache_read,
			cache_write = cache_write + excluded.cache_write,
			output_non_reasoning = output_non_reasoning + excluded.output_non_reasoning,
			reasoning = reasoning + excluded.reasoning,
			unclassified = unclassified + excluded.unclassified,
			inconsistent_requests = inconsistent_requests + excluded.inconsistent_requests,
			unknown_usage_requests = unknown_usage_requests + excluded.unknown_usage_requests,
			latency_ms_sum = latency_ms_sum + excluded.latency_ms_sum,
			latency_count = latency_count + excluded.latency_count,
			ttft_ms_sum = ttft_ms_sum + excluded.ttft_ms_sum,
			ttft_count = ttft_count + excluded.ttft_count,
			gen_ms_sum = gen_ms_sum + excluded.gen_ms_sum,
			gen_output_tokens = gen_output_tokens + excluded.gen_output_tokens
	`).run(
		day,
		call.provider,
		call.accountId,
		call.model,
		call.clientProtocol,
		call.ok ? 0 : 1,
		tokens.inputUncached,
		tokens.cacheRead,
		tokens.cacheWrite,
		tokens.outputNonReasoning,
		tokens.reasoning,
		tokens.unclassified,
		tokens.inconsistent,
		tokens.unknown,
		latency ?? 0,
		latency === null ? 0 : 1,
		ttft ?? 0,
		ttft === null ? 0 : 1,
		gen ?? 0,
		gen === null ? 0 : genOutput,
	);

	db.prepare(`
		INSERT INTO hourly_usage(day, hour, requests, failures, input_total, output_total)
		VALUES(?, ?, 1, ?, ?, ?)
		ON CONFLICT(day, hour) DO UPDATE SET
			requests = requests + 1,
			failures = failures + excluded.failures,
			input_total = input_total + excluded.input_total,
			output_total = output_total + excluded.output_total
	`).run(day, localHour(call.now, tz), call.ok ? 0 : 1, tokens.inputTotal, tokens.outputTotal);
}
