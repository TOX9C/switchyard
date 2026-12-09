// Grain-level accumulation for usage reports. A Grain is one summed row of
// token/request/timing counters; the report tree merges grains per
// provider → model → account node.
import type { DatabaseSync } from "node:sqlite";
import { LIVE_CALL_ID_PREFIX, qualifiedModelName, upstreamModelFromCall } from "../domain/ids.ts";
import {
	estimateCost,
	resolvePrice,
	type CostBuckets,
	type PriceBook,
	type ResolvedPrice,
} from "../pricing/pricing.ts";
import type {
	UsageAggregate,
	UsageCost,
	UsageDir,
	UsageGroupNode,
	UsageSort,
	UsageSeriesPoint,
} from "./query.ts";
import { hourLabel, rollingHours } from "./series.ts";

export type Grain = {
	provider: string;
	accountId: string;
	model: string;
	clientProtocol: string;
	day: string | null;
	requests: number;
	failures: number;
	inUncached: number;
	cacheRead: number;
	cacheWrite: number;
	outNonReasoning: number;
	reasoning: number;
	unclassified: number;
	inconsistentRequests: number;
	unknownUsageRequests: number;
	latencyMsSum: number;
	latencyCount: number;
	ttftMsSum: number;
	ttftCount: number;
	genMsSum: number;
	genOutputTokens: number;
};

export function grain(provider = "", accountId = "", model = "", day: string | null = null): Grain {
	return {
		provider,
		accountId,
		model,
		clientProtocol: "",
		day,
		requests: 0,
		failures: 0,
		inUncached: 0,
		cacheRead: 0,
		cacheWrite: 0,
		outNonReasoning: 0,
		reasoning: 0,
		unclassified: 0,
		inconsistentRequests: 0,
		unknownUsageRequests: 0,
		latencyMsSum: 0,
		latencyCount: 0,
		ttftMsSum: 0,
		ttftCount: 0,
		genMsSum: 0,
		genOutputTokens: 0,
	};
}

type Row = Record<string, unknown>;

function num(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function grainFromDaily(row: Row): Grain {
	const g = grain(
		String(row.provider_id),
		String(row.account_id),
		String(row.model),
		String(row.day),
	);
	g.clientProtocol = String(row.client_protocol);
	g.requests = num(row.requests);
	g.failures = num(row.failures);
	g.inUncached = num(row.input_uncached);
	g.cacheRead = num(row.cache_read);
	g.cacheWrite = num(row.cache_write);
	g.outNonReasoning = num(row.output_non_reasoning);
	g.reasoning = num(row.reasoning);
	g.unclassified = num(row.unclassified);
	g.inconsistentRequests = num(row.inconsistent_requests);
	g.unknownUsageRequests = num(row.unknown_usage_requests);
	g.latencyMsSum = num(row.latency_ms_sum);
	g.latencyCount = num(row.latency_count);
	g.ttftMsSum = num(row.ttft_ms_sum);
	g.ttftCount = num(row.ttft_count);
	g.genMsSum = num(row.gen_ms_sum);
	g.genOutputTokens = num(row.gen_output_tokens);
	return g;
}

const CALL_COLUMNS = `id, provider, account_id, model, client_protocol, started_at, state,
	tokens_input_uncached, tokens_input_cache_read, tokens_input_cache_write,
	tokens_output_non_reasoning, tokens_output_reasoning, tokens_unclassified,
	tokens_quality`;

// calls rows carry no latency/timing columns, so call-derived grains report
// null means/TPS — daily_usage keeps those for day-grain ranges.
function addCall(g: Grain, p: UsageSeriesPoint, row: Row): void {
	const failed = row.state === "failed" ? 1 : 0;
	const uncached = num(row.tokens_input_uncached);
	const cacheRead = num(row.tokens_input_cache_read);
	const cacheWrite = num(row.tokens_input_cache_write);
	const nonReasoning = num(row.tokens_output_non_reasoning);
	const reasoning = num(row.tokens_output_reasoning);
	g.requests += 1;
	g.failures += failed;
	p.requests += 1;
	p.failures += failed;
	p.inputTokens += uncached + cacheRead + cacheWrite;
	p.outputTokens += nonReasoning + reasoning;
	if (row.tokens_quality === "inconsistent") g.inconsistentRequests += 1;
	// NULL tokens_quality means the call carried no usage breakdown.
	if (row.tokens_quality === null || row.tokens_quality === undefined) g.unknownUsageRequests += 1;
	g.inUncached += uncached;
	g.cacheRead += cacheRead;
	g.cacheWrite += cacheWrite;
	g.outNonReasoning += nonReasoning;
	g.reasoning += reasoning;
	g.unclassified += num(row.tokens_unclassified);
}

export function dailyRows(db: DatabaseSync, fromDay: string | null, toDay: string | null): Grain[] {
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
	const where = parts.length === 0 ? "" : `WHERE ${parts.join(" AND ")}`;
	const rows = db
		.prepare(
			`SELECT day, provider_id, account_id, model, client_protocol, requests, failures,
				input_uncached, cache_read, cache_write, output_non_reasoning, reasoning, unclassified,
				inconsistent_requests, unknown_usage_requests,
				latency_ms_sum, latency_count, ttft_ms_sum, ttft_count, gen_ms_sum, gen_output_tokens
			FROM daily_usage ${where}`,
		)
		.all(...params) as Row[];
	return rows.map(grainFromDaily);
}

// Read both consumers from the same window and snapshot. Accountless failures
// never contribute to account usage, even when they carry a model name.
export function callRows(db: DatabaseSync, fromMs: number, toMs: number, timeZone: string | undefined) {
	const hours = rollingHours(fromMs, toMs, timeZone);
	const rows = db.prepare(`
		SELECT ${CALL_COLUMNS} FROM calls
		WHERE started_at >= ? AND started_at < ? AND ended_at IS NOT NULL
		  AND (state = 'failed' OR (state = 'done' AND account_id IS NOT NULL))
		ORDER BY started_at
	`).iterate(fromMs, toMs);
	const grains = new Map<string, Grain>();
	let routingRejections = 0;
	let lastMinute = -Infinity;
	let hour: UsageSeriesPoint | undefined;
	for (const row of rows) {
		if (row.account_id === null) {
			routingRejections += 1;
			continue;
		}
		const provider = String(row.provider);
		const model = upstreamModelFromCall(provider, String(row.model), String(row.id).startsWith(LIVE_CALL_ID_PREFIX));
		const key = JSON.stringify([provider, row.account_id, model, row.client_protocol]);
		let g = grains.get(key);
		if (g === undefined) {
			g = grain(provider, String(row.account_id), model, null);
			g.clientProtocol = String(row.client_protocol);
			grains.set(key, g);
		}
		const at = num(row.started_at);
		const minute = Math.floor(at / 60_000);
		if (hour === undefined || minute !== lastMinute) {
			lastMinute = minute;
			// Also ensures a bucket for local offset changes inside an hour.
			hour = hours.ensure(hourLabel(at, timeZone));
		}
		addCall(g, hour, row);
	}
	return { grains: [...grains.values()], series: hours.series(), routingRejections };
}

export function mergeGrain(target: Grain, source: Grain): void {
	target.requests += source.requests;
	target.failures += source.failures;
	target.inUncached += source.inUncached;
	target.cacheRead += source.cacheRead;
	target.cacheWrite += source.cacheWrite;
	target.outNonReasoning += source.outNonReasoning;
	target.reasoning += source.reasoning;
	target.unclassified += source.unclassified;
	target.inconsistentRequests += source.inconsistentRequests;
	target.unknownUsageRequests += source.unknownUsageRequests;
	target.latencyMsSum += source.latencyMsSum;
	target.latencyCount += source.latencyCount;
	target.ttftMsSum += source.ttftMsSum;
	target.ttftCount += source.ttftCount;
	target.genMsSum += source.genMsSum;
	target.genOutputTokens += source.genOutputTokens;
}

export function grainBuckets(g: Grain): CostBuckets {
	return {
		uncached: g.inUncached,
		cacheRead: g.cacheRead,
		cacheWrite: g.cacheWrite,
		nonReasoning: g.outNonReasoning,
		reasoning: g.reasoning,
		unclassified: g.unclassified,
	};
}

// Account-grain rows (model = '') duplicate tokens already counted under real
// model nodes, so they contribute no cost and no unpriced-token count — only
// requests/failures surface through the "(all models)" node.
export function grainCost(
	g: Grain,
	prices: Map<string, ResolvedPrice | null>,
	db: DatabaseSync,
	book: PriceBook,
): UsageCost {
	if (g.model === "") return { usd: null, unpricedTokens: 0 };
	const key = modelNodeKey(g.provider, g.model);
	let resolved = prices.get(key);
	if (resolved === undefined) {
		resolved = resolvePrice(db, key, book, g.model);
		prices.set(key, resolved);
	}
	const estimate = estimateCost(resolved === null ? null : resolved.price, grainBuckets(g));
	return { usd: estimate.usd, unpricedTokens: estimate.unpricedTokens };
}

export function grainAggregate(g: Grain): UsageAggregate {
	const inputTotal = g.inUncached + g.cacheRead + g.cacheWrite;
	const outputTotal = g.outNonReasoning + g.reasoning;
	return {
		requests: g.requests,
		failures: g.failures,
		input: { total: inputTotal, uncached: g.inUncached, cacheRead: g.cacheRead, cacheWrite: g.cacheWrite },
		output: { total: outputTotal, nonReasoning: g.outNonReasoning, reasoning: g.reasoning },
		unclassified: g.unclassified,
		inconsistentRequests: g.inconsistentRequests,
		unknownUsageRequests: g.unknownUsageRequests,
		tokensPerSecond:
			g.genMsSum > 0 && g.genOutputTokens > 0 ? g.genOutputTokens / (g.genMsSum / 1000) : null,
		meanTtftMs: g.ttftCount > 0 ? g.ttftMsSum / g.ttftCount : null,
		meanLatencyMs: g.latencyCount > 0 ? g.latencyMsSum / g.latencyCount : null,
	};
}

// Tree accumulator: summed grain plus cost rollup. Cost is accumulated per
// source grain because a node's models may be priced differently.
export type Node = {
	grain: Grain;
	costUsd: number;
	priced: boolean;
	unpricedTokens: number;
	children: Map<string, Node>;
};

export function emptyNode(): Node {
	return { grain: grain(), costUsd: 0, priced: false, unpricedTokens: 0, children: new Map() };
}

export function childNode(node: Node, key: string): Node {
	let child = node.children.get(key);
	if (child === undefined) {
		child = emptyNode();
		node.children.set(key, child);
	}
	return child;
}

export function addGrain(node: Node, g: Grain, cost: UsageCost): void {
	mergeGrain(node.grain, g);
	node.unpricedTokens += cost.unpricedTokens;
	if (cost.usd !== null) {
		node.priced = true;
		node.costUsd += cost.usd;
	}
}

export function modelNodeKey(provider: string, model: string): string {
	return qualifiedModelName(provider, model === "" ? "(all models)" : model);
}

function sortValue(node: UsageGroupNode, sort: UsageSort): number | string | null {
	switch (sort) {
		case "requests":
			return node.requests;
		case "cost":
			return node.cost.usd;
		case "name":
			return node.key;
		default:
			return node.input.total + node.output.total + node.unclassified;
	}
}

export function compareNodes(a: UsageGroupNode, b: UsageGroupNode, sort: UsageSort, dir: UsageDir): number {
	const av = sortValue(a, sort);
	const bv = sortValue(b, sort);
	// Unknown cost sorts last in both directions, so it stays outside the flip.
	if (av === null && bv !== null) return 1;
	if (bv === null && av !== null) return -1;
	let cmp: number;
	if (av === null || bv === null) cmp = 0;
	else if (typeof av === "string" || typeof bv === "string") cmp = String(av).localeCompare(String(bv));
	else cmp = av - bv;
	if (cmp === 0 && sort !== "name") cmp = a.key.localeCompare(b.key);
	return dir === "asc" ? cmp : -cmp;
}

export function finalize(node: Node, key: string, sort: UsageSort, dir: UsageDir): UsageGroupNode {
	return {
		...grainAggregate(node.grain),
		key,
		cost: { usd: node.priced ? node.costUsd : null, unpricedTokens: node.unpricedTokens },
		children: [...node.children.entries()]
			.map(([childKey, child]) => finalize(child, childKey, sort, dir))
			.sort((a, b) => compareNodes(a, b, sort, dir)),
	};
}
