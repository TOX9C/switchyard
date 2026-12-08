// Day-grain ranges read daily_usage; the rolling 24h report reads calls.
//
// Imported history has two grains in daily_usage (see
// scripts/import-switchyard/usage.ts):
//   - per-model rows: real model and client_protocol, account_id is a
//     connection-level pseudo id `<provider>--<connection>`;
//   - per-account rows: real account_id, model = '' and client_protocol = ''
//     meaning "all models / all client protocols" (from old key_usage).
// Totals and the series count request-grain rows only (model <> '') so imported
// history is not double counted. Account-grain rows surface only under the
// provider's "(all models)" node, so provider nodes add up to the totals.
import type { DatabaseSync } from "node:sqlite";
import { loadPriceBook, type PriceBook, type ResolvedPrice } from "../pricing/pricing.ts";
import {
	callRows,
	childNode,
	compareNodes,
	dailyRows,
	emptyNode,
	finalize,
	grain,
	grainAggregate,
	grainCost,
	mergeGrain,
	modelNodeKey,
	addGrain,
	type Node,
} from "./aggregate.ts";
import { dailySeries, dayBounds, hourlySeries } from "./series.ts";

export type UsageRange = "today" | "24h" | "7d" | "30d" | "all";
export type UsageSort = "tokens" | "requests" | "cost" | "name";
export type UsageDir = "asc" | "desc";
export type UsageBucket = "hour" | "day";

export const ALL_MODELS_KEY = "(all models)";

export type UsageCost = {
	// Estimated USD; null when no priced model contributed tokens.
	usd: number | null;
	// Tokens left out of the estimate: unclassified always, plus every token
	// bucket of models with no known price.
	unpricedTokens: number;
};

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

export type UsageGroupNode = UsageAggregate & {
	// provider id at level 1, "provider/model" at level 2, account id at level 3.
	key: string;
	cost: UsageCost;
	children: UsageGroupNode[];
};

export type UsageSeriesPoint = {
	// Local bucket start: "YYYY-MM-DD" for day, "YYYY-MM-DDTHH:00" for hour.
	at: string;
	requests: number;
	failures: number;
	inputTokens: number;
	outputTokens: number;
};

export type UsageReport = {
	range: UsageRange;
	bucket: UsageBucket;
	fromDay: string | null;
	toDay: string | null;
	totals: UsageAggregate & { cost: UsageCost };
	// Failed calls that never reached an account; measured only for 24h.
	routingRejections: number | null;
	series: UsageSeriesPoint[];
	groups: UsageGroupNode[];
};

export type UsageQueryOptions = {
	now?: number;
	timeZone?: string;
	sort?: UsageSort;
	dir?: UsageDir;
	priceBook?: PriceBook;
};

const DAY_MS = 24 * 60 * 60 * 1000;

export function queryUsage(db: DatabaseSync, range: UsageRange, options: UsageQueryOptions = {}): UsageReport {
	const now = options.now ?? Date.now();
	const timeZone = options.timeZone;
	const sort = options.sort ?? "tokens";
	const dir = options.dir ?? "desc";
	const book = options.priceBook ?? loadPriceBook();
	const { fromDay, toDay } = dayBounds(range, now, timeZone);
	const bucket: UsageBucket = range === "today" || range === "24h" ? "hour" : "day";

	const rolling = range === "24h" ? callRows(db, now - DAY_MS, now, timeZone) : null;
	const grains = rolling?.grains ?? dailyRows(db, fromDay, toDay);

	const totalsNode: Node = emptyNode();
	const root: Node = emptyNode();
	const dayMap = new Map<string, ReturnType<typeof grain>>();
	const prices = new Map<string, ResolvedPrice | null>();
	for (const g of grains) {
		const cost = grainCost(g, prices, db, book);
		// Totals, the day series and provider nodes count request-grain rows
		// only. Imported account-grain rows (model = '') repeat those same
		// requests split by account, so they appear only under the provider's
		// "(all models)" node and never add to the provider's own numbers.
		const providerNode = childNode(root, g.provider);
		if (g.model !== "") addGrain(providerNode, g, cost);
		const modelNode = childNode(providerNode, modelNodeKey(g.provider, g.model));
		addGrain(modelNode, g, cost);
		addGrain(childNode(modelNode, g.accountId === "" ? "(unknown)" : g.accountId), g, cost);
		if (g.model !== "") {
			addGrain(totalsNode, g, cost);
			if (g.day !== null) {
				let d = dayMap.get(g.day);
				if (d === undefined) {
					d = grain("", "", "", g.day);
					dayMap.set(g.day, d);
				}
				mergeGrain(d, g);
			}
		}
	}

	const totalsAgg = grainAggregate(totalsNode.grain);
	return {
		range,
		bucket,
		fromDay,
		toDay,
		totals: {
			...totalsAgg,
			cost: {
				usd: totalsNode.priced ? totalsNode.costUsd : null,
				unpricedTokens: totalsNode.unpricedTokens,
			},
		},
		routingRejections: rolling?.routingRejections ?? null,
		series: rolling?.series ?? (bucket === "hour"
			? hourlySeries(db, now, timeZone)
			: dailySeries([...dayMap.values()], fromDay, toDay)),
		groups: [...root.children.entries()]
			.map(([key, node]) => finalize(node, key, sort, dir))
			.sort((a, b) => compareNodes(a, b, sort, dir)),
	};
}
