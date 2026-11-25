import type { UsageStats, UsageTree } from "./types.ts";

export type SortKey = "requests" | "tokens" | "tps" | "ttft" | "latency";
export type SortDir = "asc" | "desc";

const value = (s: UsageStats, k: SortKey): number | null =>
	k === "requests"
		? s.requests
		: k === "tokens"
			? s.inputTokens + s.outputTokens
			: k === "tps"
				? s.tps
				: k === "ttft"
					? s.avgTtftMs
					: s.avgLatencyMs;

// Orders by one column; an unmeasured value sorts last in either direction,
// ties fall back to requests.
function compare(a: UsageStats, b: UsageStats, k: SortKey, dir: SortDir): number {
	const x = value(a, k);
	const y = value(b, k);
	if (x === null && y === null) return b.requests - a.requests;
	if (x === null) return 1;
	if (y === null) return -1;
	return (dir === "asc" ? x - y : y - x) || b.requests - a.requests;
}

export function sortTree(t: UsageTree, k: SortKey, dir: SortDir): UsageTree {
	const by = <T extends { stats: UsageStats }>(list: T[]) => [...list].sort((a, b) => compare(a.stats, b.stats, k, dir));
	return {
		total: t.total,
		providers: by(t.providers).map((p) => ({
			...p,
			models: by(p.models).map((m) => ({ ...m, accounts: by(m.accounts) })),
		})),
	};
}

// Search matches provider, model, or account; a provider match keeps all of
// its models, a model or account match keeps just that branch.
export function filterTree(t: UsageTree, f: { query: string; provider: string }): UsageTree {
	const q = f.query.trim().toLowerCase();
	const hit = (s: string) => q === "" || s.toLowerCase().includes(q);
	const providers = t.providers
		.filter((p) => f.provider === "all" || p.id === f.provider)
		.map((p) => {
			if (hit(p.id) || hit(p.label)) return p;
			const models = p.models
				.map((m) => {
					if (hit(m.model)) return m;
					const accounts = m.accounts.filter((a) => hit(a.label) || hit(a.connectionId));
					return accounts.length === 0 ? null : { ...m, accounts };
				})
				.filter((m): m is NonNullable<typeof m> => m !== null);
			return models.length === 0 ? null : { ...p, models };
		})
		.filter((p): p is NonNullable<typeof p> => p !== null);
	return { total: t.total, providers };
}
