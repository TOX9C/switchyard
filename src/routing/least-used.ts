// Ported from omniroute/src/sse/services/auth.ts @ d3f06ea6 (the
// "least-used" account fallback branch): prefer accounts without backoff,
// then never-used accounts, then the least recently used.
import type { ModelId, ProviderId } from "../domain/ids.ts";
import { byAccountId, pickAvailable, type Candidate, type PickResult, type Selector } from "./selector.ts";
import type { AccountUsageTracker } from "./usage.ts";

function backoffLevel(candidate: Candidate, model: ModelId): number {
	return candidate.state.models.get(model)?.backoffLevel ?? 0;
}

export class LeastUsedSelector implements Selector {
	private readonly usage: AccountUsageTracker;

	constructor(usage: AccountUsageTracker) {
		this.usage = usage;
	}

	pick(provider: ProviderId, model: ModelId, candidates: readonly Candidate[], now: number): PickResult {
		return pickAvailable(provider, model, candidates, now, (tier, _key, pickModel) => {
			const ordered = [...tier].sort((a, b) => {
				const backoffDelta = backoffLevel(a, pickModel) - backoffLevel(b, pickModel);
				if (backoffDelta !== 0) return backoffDelta;
				const usedA = this.usage.stats(a.account.id).lastUsedAt;
				const usedB = this.usage.stats(b.account.id).lastUsedAt;
				if (usedA === null && usedB === null) {
					const priorityDelta = a.account.priority - b.account.priority;
					return priorityDelta !== 0 ? priorityDelta : byAccountId(a.account, b.account);
				}
				if (usedA === null) return -1;
				if (usedB === null) return 1;
				if (usedA !== usedB) return usedA - usedB;
				return byAccountId(a.account, b.account);
			});
			return ordered[0]?.account;
		});
	}
}
