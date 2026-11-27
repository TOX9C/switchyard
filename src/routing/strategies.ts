// Ported from omniroute/src/shared/constants/routingStrategies.ts @ d3f06ea6
// (ACCOUNT_FALLBACK_STRATEGY_VALUES) — the account fallback strategy list —
// plus Switchyard's own "soonest-reset". This module is the single source of
// truth for strategy names, descriptions and selector construction; the HTTP
// API and the pipeline selector cache both read it.
import type { DatabaseSync } from "node:sqlite";
import type { AccountId, ModelId } from "../domain/ids.ts";
import { resetAt } from "../quota/resets.ts";
import { ExpiryFirstSelector, type CredentialExpiry } from "./expiry-first.ts";
import { LeastUsedSelector } from "./least-used.ts";
import { P2CSelector, type QuotaHeadroom } from "./p2c.ts";
import { RandomSelector, StrictRandomSelector, type Rng } from "./random.ts";
import {
	FillFirstSelector,
	RoundRobinSelector,
	SoonestResetSelector,
	type Selector,
} from "./selector.ts";
import type { AccountUsageTracker } from "./usage.ts";

export type StrategyName =
	| "priority"
	| "fill-first"
	| "round-robin"
	| "p2c"
	| "random"
	| "least-used"
	| "cost-optimized"
	| "expiry-first"
	| "strict-random"
	| "soonest-reset";

export type StrategyInfo = {
	name: StrategyName;
	description: string;
};

// Order follows OmniRoute's ACCOUNT_FALLBACK_STRATEGY_VALUES, with
// soonest-reset appended. OmniRoute resolves "priority", "fill-first" and
// "cost-optimized" to the same first-in-pool pick, which is what the shared
// lowest-priority tier plus ID order already produces here.
export const STRATEGIES: readonly StrategyInfo[] = [
	{ name: "priority", description: "Lowest priority number first; equal priorities by account id." },
	{ name: "fill-first", description: "Always the first account in the lowest priority tier." },
	{ name: "round-robin", description: "Rotate through the tier, resuming after the last pick." },
	{ name: "p2c", description: "Power of two choices: sample two accounts, serve the healthier." },
	{ name: "random", description: "Uniform random pick from the tier on every request." },
	{ name: "least-used", description: "Prefer no backoff, then never-used, then least recently used." },
	{ name: "cost-optimized", description: "Lowest priority number first (cheapest/preferred order)." },
	{ name: "expiry-first", description: "Spend the credential closest to expiry; ties least-recently-used." },
	{ name: "strict-random", description: "Shuffled deck: each account once per cycle before reshuffling." },
	{ name: "soonest-reset", description: "The account whose quota window resets soonest." },
];

export const STRATEGY_NAMES: ReadonlySet<string> = new Set(STRATEGIES.map((strategy) => strategy.name));

export function isStrategyName(value: string): value is StrategyName {
	return STRATEGY_NAMES.has(value);
}

export type SelectorContext = {
	db: DatabaseSync;
	now: () => number;
	usage: AccountUsageTracker;
	credentialExpiry: CredentialExpiry;
	quotaHeadroom: QuotaHeadroom;
	rng?: Rng;
};

// createSelectorFor builds the Selector for a strategy name; unknown names
// return null so callers can apply their own default.
export function createSelectorFor(name: string, ctx: SelectorContext): Selector | null {
	const rng = ctx.rng ?? Math.random;
	switch (name) {
		case "priority":
		case "fill-first":
		case "cost-optimized":
			return new FillFirstSelector();
		case "round-robin":
			return new RoundRobinSelector();
		case "p2c":
			return new P2CSelector(ctx.usage, ctx.quotaHeadroom, rng);
		case "random":
			return new RandomSelector(rng);
		case "least-used":
			return new LeastUsedSelector(ctx.usage);
		case "expiry-first":
			return new ExpiryFirstSelector(ctx.usage, ctx.credentialExpiry);
		case "strict-random":
			return new StrictRandomSelector(rng);
		case "soonest-reset":
			return new SoonestResetSelector((accountId: AccountId, model: ModelId) =>
				resetAt(ctx.db, accountId, model, ctx.now()),
			);
		default:
			return null;
	}
}
