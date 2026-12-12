// Ported from cliproxy/sdk/cliproxy/auth/selector.go @ 47f18e4
// (collectAvailableByPriority, availableAuthsFromPriorityBuckets,
// RoundRobinSelector.successorIndex, FillFirstSelector), reduced to the
// Switchyard Account/AccountState shape. Priority tiers keep Switchyard's
// "lower number wins" contract; soonest-reset is Switchyard's own strategy.
import type { QuotaRank } from "../quota/resets.ts";
import type { Account } from "../domain/account.ts";
import type { AccountId, ModelId, ProviderId } from "../domain/ids.ts";
import type { AccountState } from "../domain/state.ts";
import { blockReason, type Block } from "../accounts/blocked.ts";

export type Candidate = {
	account: Account;
	state: AccountState;
};

export type BlockedAccount = {
	accountId: AccountId;
	block: Block;
};

export type PickResult =
	| { kind: "picked"; account: Account }
	| { kind: "blocked"; retryAfterMs: number; byAccount: BlockedAccount[] };

export interface Selector {
	pick(
		provider: ProviderId,
		model: ModelId,
		candidates: readonly Candidate[],
		now: number,
	): PickResult;
}

export function byAccountId(a: Account, b: Account): number {
	return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function lowestPriorityTier(available: readonly Candidate[]): Candidate[] {
	let best = Number.POSITIVE_INFINITY;
	for (const { account } of available) {
		if (account.priority < best) best = account.priority;
	}
	return available
		.filter(({ account }) => account.priority === best)
		.sort((a, b) => byAccountId(a.account, b.account));
}

function blockedResult(candidates: readonly Candidate[], blocks: Map<AccountId, Block>, now: number): PickResult {
	let earliest: number | null = null;
	const byAccount: BlockedAccount[] = [];
	for (const { account } of candidates) {
		const block = blocks.get(account.id);
		if (block === undefined) continue;
		byAccount.push({ accountId: account.id, block });
		if (block.until !== null && block.until > now && (earliest === null || block.until < earliest)) {
			earliest = block.until;
		}
	}
	return {
		kind: "blocked",
		retryAfterMs: earliest === null ? 0 : Math.max(0, earliest - now),
		byAccount,
	};
}

export type Choose = (
	tier: readonly Candidate[],
	key: string,
	model: ModelId,
	now: number,
) => Account | undefined;

// pickAvailable runs the shared availability pass: blocked accounts are
// filtered out, the lowest priority tier wins, and the strategy chooses
// inside that tier.
export function pickAvailable(
	provider: ProviderId,
	model: ModelId,
	candidates: readonly Candidate[],
	now: number,
	choose: Choose,
): PickResult {
	const blocks = new Map<AccountId, Block>();
	const available: Candidate[] = [];
	for (const candidate of candidates) {
		const block = blockReason(candidate.account, candidate.state, model, now);
		if (block === null) {
			available.push(candidate);
		} else {
			blocks.set(candidate.account.id, block);
		}
	}
	if (available.length === 0) {
		return blockedResult(candidates, blocks, now);
	}
	const tier = lowestPriorityTier(available);
	const key = `${provider}:${model.toLowerCase()}`;
	const picked = choose(tier, key, model, now);
	if (picked === undefined) {
		return { kind: "blocked", retryAfterMs: 0, byAccount: [] };
	}
	return { kind: "picked", account: picked };
}

const ROUND_ROBIN_KEY_LIMIT = 4096;

// RoundRobinSelector ports RoundRobinSelector: a successor ring per
// provider:model over ID-sorted candidates, so filtering accounts between
// picks does not disturb the rotation order.
export class RoundRobinSelector implements Selector {
	private readonly lastPicked = new Map<string, AccountId>();

	pick(provider: ProviderId, model: ModelId, candidates: readonly Candidate[], now: number): PickResult {
		return pickAvailable(provider, model, candidates, now, (tier, key) => {
			if (!this.lastPicked.has(key) && this.lastPicked.size >= ROUND_ROBIN_KEY_LIMIT) {
				this.lastPicked.clear();
			}
			const lastID = this.lastPicked.get(key) ?? "";
			const index = successorIndex(tier, lastID);
			const picked = tier[index]!;
			this.lastPicked.set(key, picked.account.id);
			return picked.account;
		});
	}
}

// successorIndex returns the index of the first candidate ordered after
// lastID, wrapping to the head of the ring.
function successorIndex(available: readonly Candidate[], lastID: AccountId | ""): number {
	if (lastID === "") return 0;
	let lo = 0;
	let hi = available.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (available[mid]!.account.id > lastID) hi = mid;
		else lo = mid + 1;
	}
	return lo >= available.length ? 0 : lo;
}

// FillFirstSelector ports FillFirstSelector: always the first account in
// ID order inside the winning priority tier.
export class FillFirstSelector implements Selector {
	pick(provider: ProviderId, model: ModelId, candidates: readonly Candidate[], now: number): PickResult {
		return pickAvailable(provider, model, candidates, now, (tier) => tier[0]?.account);
	}
}

type RankLookup = { forModel(provider: ProviderId, model: ModelId, now: number): ReadonlyMap<string, QuotaRank> };
export type ResetAt = (accountId: AccountId, model: ModelId) => number | null;

// SoonestResetSelector is Switchyard's own strategy: pick the account whose
// quota window resets soonest; ties go to the least recently used account,
// unknown reset times follow known ones and exhausted accounts go last.
export class SoonestResetSelector implements Selector {
	private readonly lastUsed = new Map<AccountId, number>();
	private readonly lookup: ResetAt | RankLookup;

	constructor(lookup: ResetAt | RankLookup) {
		this.lookup = lookup;
	}

	pick(provider: ProviderId, model: ModelId, candidates: readonly Candidate[], now: number): PickResult {
		return pickAvailable(provider, model, candidates, now, (tier, _key, model) => {
			const lookup = this.lookup;
			const ranks = typeof lookup === "function" ? null : lookup.forModel(provider, model, now);
			const ordered = tier
				.map((candidate) => {
					const id = candidate.account.id;
					const rank = ranks?.get(id);
					const resetAt = typeof lookup === "function" ? lookup(id, model) : rank?.resetAt ?? null;
					return { candidate, resetAt, exhausted: rank?.exhausted ?? false };
				})
				.sort((a, b) => {
					if (a.exhausted !== b.exhausted) return a.exhausted ? 1 : -1;
					const resetA = a.resetAt;
					const resetB = b.resetAt;
					if (resetA === null && resetB !== null) return 1;
					if (resetA !== null && resetB === null) return -1;
					if (resetA !== null && resetB !== null && resetA !== resetB) return resetA - resetB;
					const usedA = this.lastUsed.get(a.candidate.account.id) ?? Number.NEGATIVE_INFINITY;
					const usedB = this.lastUsed.get(b.candidate.account.id) ?? Number.NEGATIVE_INFINITY;
					if (usedA !== usedB) return usedA - usedB;
					return byAccountId(a.candidate.account, b.candidate.account);
				});
			const picked = ordered[0]!.candidate.account;
			this.lastUsed.set(picked.id, now);
			return picked;
		});
	}
}
