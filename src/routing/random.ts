// Ported from omniroute/src/sse/services/auth.ts @ d3f06ea6 (the "random"
// and "strict-random" account fallback branches) and
// omniroute/src/shared/utils/shuffleDeck.ts @ d3f06ea6 (Fisher-Yates deck
// with anti-repeat), with Math.random replaceable by an injected rng.
import type { AccountId, ModelId, ProviderId } from "../domain/ids.ts";
import { pickAvailable, type Candidate, type PickResult, type Selector } from "./selector.ts";

export type Rng = () => number;

// RandomSelector ports the "random" branch: a uniform pick per request.
export class RandomSelector implements Selector {
	private readonly rng: Rng;

	constructor(rng: Rng = Math.random) {
		this.rng = rng;
	}

	pick(provider: ProviderId, model: ModelId, candidates: readonly Candidate[], now: number): PickResult {
		return pickAvailable(provider, model, candidates, now, (tier) => {
			if (tier.length === 0) return undefined;
			return tier[Math.floor(this.rng() * tier.length)]?.account;
		});
	}
}

type Deck = {
	order: AccountId[];
	index: number;
	idsKey: string;
};

function fisherYates(ids: readonly AccountId[], rng: Rng): AccountId[] {
	const order = [...ids];
	for (let i = order.length - 1; i > 0; i--) {
		const j = Math.floor(rng() * (i + 1));
		const tmp = order[i]!;
		order[i] = order[j]!;
		order[j] = tmp;
	}
	return order;
}

// StrictRandomSelector ports getNextFromDeckSync under the "strict-random"
// strategy: each account is served exactly once per shuffled cycle, and the
// reshuffle never repeats the previous cycle's last account as its first.
export class StrictRandomSelector implements Selector {
	private readonly rng: Rng;
	private deck: Deck | null = null;

	constructor(rng: Rng = Math.random) {
		this.rng = rng;
	}

	pick(provider: ProviderId, model: ModelId, candidates: readonly Candidate[], now: number): PickResult {
		return pickAvailable(provider, model, candidates, now, (tier) => {
			const ids = tier.map((candidate) => candidate.account.id);
			if (ids.length === 0) return undefined;
			const selected = this.next(ids);
			return tier.find((candidate) => candidate.account.id === selected)?.account;
		});
	}

	private next(ids: readonly AccountId[]): AccountId {
		if (ids.length === 1) return ids[0]!;
		const idsKey = [...ids].sort().join(",");
		const existing = this.deck;
		if (existing !== null && existing.idsKey === idsKey && existing.index < existing.order.length) {
			const id = existing.order[existing.index]!;
			this.deck = { ...existing, index: existing.index + 1 };
			return id;
		}
		const lastUsedId =
			existing !== null && existing.idsKey === idsKey && existing.order.length > 0
				? existing.order[existing.order.length - 1]!
				: undefined;
		const order = fisherYates(ids, this.rng);
		if (lastUsedId !== undefined && order[0] === lastUsedId && order.length > 1) {
			const swapIdx = 1 + Math.floor(this.rng() * (order.length - 1));
			const tmp = order[0]!;
			order[0] = order[swapIdx]!;
			order[swapIdx] = tmp;
		}
		this.deck = { order, index: 1, idsKey };
		return order[0]!;
	}
}
