// Usage tree for the Usage screen: provider > model > account, every level
// ranked by requests. Speed figures are exact (sums divided by counts) and
// stay null when nothing in the group was measured.

export type UsageDetailRow = {
	providerId: string;
	providerLabel: string;
	connectionId: string;
	connectionLabel: string;
	model: string;
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningTokens: number;
	unknownTokenRequests: number;
	latencyMsSum: number;
	latencyCount: number;
	ttftMsSum: number;
	ttftCount: number;
	genMsSum: number;
	genOutputTokens: number;
};

type Sums = Omit<UsageDetailRow, "providerId" | "providerLabel" | "connectionId" | "connectionLabel" | "model">;

export type UsageStats = {
	requests: number;
	inputTokens: number;
	outputTokens: number;
	cachedInputTokens: number;
	reasoningTokens: number;
	unknownTokenRequests: number;
	avgLatencyMs: number | null;
	avgTtftMs: number | null;
	tps: number | null;
};

export type UsageTree = {
	total: UsageStats;
	providers: Array<{
		id: string;
		label: string;
		stats: UsageStats;
		models: Array<{
			model: string;
			stats: UsageStats;
			accounts: Array<{ connectionId: string; label: string; stats: UsageStats }>;
		}>;
	}>;
};

const SUM_KEYS: Array<keyof Sums> = [
	"requests",
	"inputTokens",
	"outputTokens",
	"cachedInputTokens",
	"reasoningTokens",
	"unknownTokenRequests",
	"latencyMsSum",
	"latencyCount",
	"ttftMsSum",
	"ttftCount",
	"genMsSum",
	"genOutputTokens",
];

const zero = (): Sums => Object.fromEntries(SUM_KEYS.map((k) => [k, 0])) as Sums;

const add = (a: Sums, b: Sums): Sums =>
	Object.fromEntries(SUM_KEYS.map((k) => [k, a[k] + b[k]])) as Sums;

function stats(s: Sums): UsageStats {
	return {
		requests: s.requests,
		inputTokens: s.inputTokens,
		outputTokens: s.outputTokens,
		cachedInputTokens: s.cachedInputTokens,
		reasoningTokens: s.reasoningTokens,
		unknownTokenRequests: s.unknownTokenRequests,
		avgLatencyMs: s.latencyCount > 0 ? s.latencyMsSum / s.latencyCount : null,
		avgTtftMs: s.ttftCount > 0 ? s.ttftMsSum / s.ttftCount : null,
		tps: s.genMsSum > 0 && s.genOutputTokens > 0 ? s.genOutputTokens / (s.genMsSum / 1000) : null,
	};
}

const byRequests = <T extends { sums: Sums; name: string }>(a: T, b: T) =>
	b.sums.requests - a.sums.requests || a.name.localeCompare(b.name);

export function buildUsageTree(rows: readonly UsageDetailRow[]): UsageTree {
	type Acc = { name: string; label: string; sums: Sums };
	type Model = { name: string; sums: Sums; accounts: Map<string, Acc> };
	type Prov = { name: string; label: string; sums: Sums; models: Map<string, Model> };
	const provs = new Map<string, Prov>();
	let total = zero();
	for (const r of rows) {
		const p = provs.get(r.providerId) ?? { name: r.providerId, label: r.providerLabel, sums: zero(), models: new Map() };
		const m = p.models.get(r.model) ?? { name: r.model, sums: zero(), accounts: new Map() };
		const a = m.accounts.get(r.connectionId) ?? { name: r.connectionId, label: r.connectionLabel, sums: zero() };
		const s = r as Sums;
		a.sums = add(a.sums, s);
		m.sums = add(m.sums, s);
		p.sums = add(p.sums, s);
		total = add(total, s);
		m.accounts.set(r.connectionId, a);
		p.models.set(r.model, m);
		provs.set(r.providerId, p);
	}
	return {
		total: stats(total),
		providers: [...provs.values()].sort(byRequests).map((p) => ({
			id: p.name,
			label: p.label,
			stats: stats(p.sums),
			models: [...p.models.values()].sort(byRequests).map((m) => ({
				model: m.name,
				stats: stats(m.sums),
				accounts: [...m.accounts.values()].sort(byRequests).map((a) => ({
					connectionId: a.name,
					label: a.label,
					stats: stats(a.sums),
				})),
			})),
		})),
	};
}
