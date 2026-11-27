// Ported from omniroute/src/sse/services/auth.ts @ d3f06ea6
// (compareP2CConnections / getP2CConnectionScore, the "p2c" account fallback
// strategy) and src/sse/services/p2cScoreTerms.ts @ d3f06ea6, reduced to the
// signals Switchyard tracks: model backoff and last error from AccountState,
// quota headroom from quota_samples, and pick/in-flight/recency from the
// usage tracker. The upstream latency-weight term is not ported (no latency
// signal exists here).
import type { AccountId, ModelId, ProviderId } from "../domain/ids.ts";
import { byAccountId, pickAvailable, type Candidate, type PickResult, type Selector } from "./selector.ts";
import type { AccountUsageTracker } from "./usage.ts";
import type { Rng } from "./random.ts";

export type QuotaHeadroom = (accountId: AccountId, model: ModelId) => number | null;

function recencyPenalty(lastUsedAt: number | null, now: number): number {
	if (lastUsedAt === null) return 0;
	const ageMs = now - lastUsedAt;
	if (ageMs < 15_000) return 3;
	if (ageMs < 60_000) return 2;
	if (ageMs < 5 * 60_000) return 1;
	return 0;
}

// getConnectionErrorPenalty port: lastError adds 6; quota/429 adds 24,
// auth failures 18, 5xx 10 (upstream also weights errorType/errorSource,
// which AccountState does not carry).
function errorPenalty(candidate: Candidate, model: ModelId): number {
	const state = candidate.state.models.get(model);
	const lastError = state?.lastError ?? null;
	if (lastError === null) return 0;
	let penalty = 6;
	const status = lastError.status;
	if (status === 429 || state?.reason === "quota") penalty += 24;
	else if (status === 401 || status === 403) penalty += 18;
	else if (status !== null && status >= 500) penalty += 10;
	return penalty;
}

function score(
	candidate: Candidate,
	model: ModelId,
	usage: AccountUsageTracker,
	headroom: QuotaHeadroom,
	now: number,
): { score: number; headroom: number | null } {
	const state = candidate.state.models.get(model);
	const backoff = state?.backoffLevel ?? 0;
	const stats = usage.stats(candidate.account.id);
	const headroomPercent = headroom(candidate.account.id, model);

	let quotaPenalty = 0;
	if (headroomPercent !== null) {
		quotaPenalty += Math.round((100 - headroomPercent) / 8);
		if (headroomPercent <= 10) quotaPenalty += 10;
		else if (headroomPercent <= 25) quotaPenalty += 4;
	} else {
		// No telemetry and not blocked (blocked accounts are filtered before
		// the strategy runs): same flat penalty upstream applies.
		quotaPenalty += 4;
	}

	return {
		score:
			errorPenalty(candidate, model) +
			Math.min(40, backoff * 8) +
			quotaPenalty +
			Math.min(12, stats.consecutive * 2) +
			recencyPenalty(stats.lastUsedAt, now) +
			Math.min(6, Math.max(0, candidate.account.priority) - 1),
		headroom: headroomPercent,
	};
}

// compareP2CConnections port: lower score wins; ties go to more quota
// headroom, then lower priority number, then account id.
function compare(
	a: Candidate,
	b: Candidate,
	model: ModelId,
	usage: AccountUsageTracker,
	headroom: QuotaHeadroom,
	now: number,
): number {
	const sa = score(a, model, usage, headroom, now);
	const sb = score(b, model, usage, headroom, now);
	if (sa.score !== sb.score) return sa.score - sb.score;
	const ha = sa.headroom ?? -1;
	const hb = sb.headroom ?? -1;
	if (ha !== hb) return hb - ha;
	if (a.account.priority !== b.account.priority) return a.account.priority - b.account.priority;
	return byAccountId(a.account, b.account);
}

export class P2CSelector implements Selector {
	private readonly usage: AccountUsageTracker;
	private readonly headroom: QuotaHeadroom;
	private readonly rng: Rng;

	constructor(usage: AccountUsageTracker, headroom: QuotaHeadroom, rng: Rng = Math.random) {
		this.usage = usage;
		this.headroom = headroom;
		this.rng = rng;
	}

	pick(provider: ProviderId, model: ModelId, candidates: readonly Candidate[], now: number): PickResult {
		return pickAvailable(provider, model, candidates, now, (tier, _key, pickModel, at) => {
			if (tier.length <= 2) {
				return [...tier].sort((a, b) => compare(a, b, pickModel, this.usage, this.headroom, at))[0]?.account;
			}
			const i = Math.floor(this.rng() * tier.length);
			let j = Math.floor(this.rng() * (tier.length - 1));
			if (j >= i) j += 1;
			const a = tier[i]!;
			const b = tier[j]!;
			return (compare(a, b, pickModel, this.usage, this.headroom, at) <= 0 ? a : b).account;
		});
	}
}
