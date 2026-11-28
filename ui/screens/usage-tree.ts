// Pure helpers for the usage breakdown tree: token totals, account-first
// regrouping of the provider -> model -> account report, and the client-side
// comparator mirroring src/usage/aggregate.ts compareNodes.
import type { UsageAggregate, UsageDir, UsageGroupNode, UsageSort } from "../api/types.ts";
import { formatTokens, UNKNOWN } from "../format.ts";

export function totalTokens(n: UsageAggregate): number {
	return n.input.total + n.output.total + n.unclassified;
}

export function formatCost(usd: number): string {
	const s = usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: usd < 1 ? 4 : 2 });
	return usd > 0 && Number(s) === 0 ? "<$0.0001" : `$${s}`;
}

export function inputTitle(n: UsageGroupNode): string {
	return `uncached ${formatTokens(n.input.uncached)} · cache read ${formatTokens(n.input.cacheRead)} · cache write ${formatTokens(n.input.cacheWrite)}`;
}

export function outputTitle(n: UsageGroupNode): string {
	return `non-reasoning ${formatTokens(n.output.nonReasoning)} · reasoning ${formatTokens(n.output.reasoning)}`;
}

// Group keys are "provider/model" at depth 1; split for display.
export function modelPart(key: string): string {
	const i = key.indexOf("/");
	return i < 0 ? key : key.slice(i + 1);
}

export function providerOf(key: string): string {
	const i = key.indexOf("/");
	return i < 0 ? key : key.slice(0, i);
}

export function costLabel(n: UsageGroupNode): { text: string; unpriced: number } {
	if (n.cost.usd === null) return { text: UNKNOWN, unpriced: n.cost.unpricedTokens };
	return { text: formatCost(n.cost.usd), unpriced: n.cost.unpricedTokens };
}

export function emptyUsageNode(key: string): UsageGroupNode {
	return {
		key,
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
		cost: { usd: null, unpricedTokens: 0 },
		children: [],
	};
}

export function addUsageNode(dst: UsageGroupNode, src: UsageGroupNode): void {
	dst.requests += src.requests;
	dst.failures += src.failures;
	dst.input.total += src.input.total;
	dst.input.uncached += src.input.uncached;
	dst.input.cacheRead += src.input.cacheRead;
	dst.input.cacheWrite += src.input.cacheWrite;
	dst.output.total += src.output.total;
	dst.output.nonReasoning += src.output.nonReasoning;
	dst.output.reasoning += src.output.reasoning;
	dst.unclassified += src.unclassified;
	dst.inconsistentRequests += src.inconsistentRequests;
	dst.unknownUsageRequests += src.unknownUsageRequests;
	dst.cost.unpricedTokens += src.cost.unpricedTokens;
	if (src.cost.usd !== null) dst.cost.usd = (dst.cost.usd ?? 0) + src.cost.usd;
}

// The API nests provider -> "provider/model" -> account. Account mode flips
// the tree: each account node becomes a top-level row whose children are the
// per-model account grains (key relabelled to "provider/model" for display).
// Means (tps/ttft/latency) cannot be merged honestly, so they stay null.
export function regroupByAccount(providers: UsageGroupNode[]): UsageGroupNode[] {
	const map = new Map<string, UsageGroupNode>();
	for (const p of providers) {
		for (const m of p.children) {
			for (const a of m.children) {
				let acc = map.get(a.key);
				if (acc === undefined) {
					acc = emptyUsageNode(a.key);
					map.set(a.key, acc);
				}
				addUsageNode(acc, a);
				acc.children.push({ ...a, key: m.key, children: [] });
			}
		}
	}
	return [...map.values()];
}

function sortValue(n: UsageGroupNode, sort: UsageSort): number | string | null {
	switch (sort) {
		case "requests": return n.requests;
		case "cost": return n.cost.usd;
		case "name": return n.key;
		default: return totalTokens(n);
	}
}

// Same ordering as the server's compareNodes, for the client-regrouped tree
// where the server-side sort cannot reach. Unknown cost sorts last either way.
export function compareUsageNodes(a: UsageGroupNode, b: UsageGroupNode, sort: UsageSort, dir: UsageDir): number {
	const av = sortValue(a, sort);
	const bv = sortValue(b, sort);
	if (av === null && bv !== null) return 1;
	if (bv === null && av !== null) return -1;
	let cmp: number;
	if (av === null || bv === null) cmp = 0;
	else if (typeof av === "string" || typeof bv === "string") cmp = String(av).localeCompare(String(bv));
	else cmp = av - bv;
	if (cmp === 0 && sort !== "name") cmp = a.key.localeCompare(b.key);
	return dir === "asc" ? cmp : -cmp;
}
