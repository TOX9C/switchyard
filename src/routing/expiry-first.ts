// Ported from omniroute/src/sse/services/expiryFirstAccountSelection.ts @
// d3f06ea6 (the "expiry-first" account fallback strategy), reduced to the
// credential expiry signal: OmniRoute ranks accounts by quota-burn urgency
// against its quota cache; Switchyard has no per-account quota deadline, so
// the ordering key is the OAuth credential's expiresAt. Accounts without an
// expiry sort last, and ties inside the same expiry rotate least-recently-
// used like upstream's tie band (pickLeastRecentlyUsed).
import type { Account } from "../domain/account.ts";
import type { ModelId, ProviderId } from "../domain/ids.ts";
import { byAccountId, pickAvailable, type Candidate, type PickResult, type Selector } from "./selector.ts";
import type { AccountUsageTracker } from "./usage.ts";

export type CredentialExpiry = (account: Account) => number | null;

function backoffLevel(candidate: Candidate, model: ModelId): number {
	return candidate.state.models.get(model)?.backoffLevel ?? 0;
}

// pickLeastRecentlyUsed port: lowest backoff, then never-used accounts,
// then oldest lastUsedAt, then priority, then account id.
function leastRecentlyUsed(a: Candidate, b: Candidate, model: ModelId, usage: AccountUsageTracker): number {
	const backoffDelta = backoffLevel(a, model) - backoffLevel(b, model);
	if (backoffDelta !== 0) return backoffDelta;
	const usedA = usage.stats(a.account.id).lastUsedAt;
	const usedB = usage.stats(b.account.id).lastUsedAt;
	if (usedA === null && usedB === null) {
		const priorityDelta = a.account.priority - b.account.priority;
		return priorityDelta !== 0 ? priorityDelta : byAccountId(a.account, b.account);
	}
	if (usedA === null) return -1;
	if (usedB === null) return 1;
	if (usedA !== usedB) return usedA - usedB;
	return byAccountId(a.account, b.account);
}

export class ExpiryFirstSelector implements Selector {
	private readonly usage: AccountUsageTracker;
	private readonly expiry: CredentialExpiry;

	constructor(usage: AccountUsageTracker, expiry: CredentialExpiry) {
		this.usage = usage;
		this.expiry = expiry;
	}

	pick(provider: ProviderId, model: ModelId, candidates: readonly Candidate[], now: number): PickResult {
		return pickAvailable(provider, model, candidates, now, (tier, _key, pickModel) => {
			const ordered = tier
				.map((candidate) => ({ candidate, expiry: this.expiry(candidate.account) }))
				.sort((a, b) => {
					const expiryA = a.expiry;
					const expiryB = b.expiry;
					if (expiryA === null && expiryB !== null) return 1;
					if (expiryA !== null && expiryB === null) return -1;
					if (expiryA !== null && expiryB !== null && expiryA !== expiryB) return expiryA - expiryB;
					return leastRecentlyUsed(a.candidate, b.candidate, pickModel, this.usage);
				});
			return ordered[0]?.candidate.account;
		});
	}
}
