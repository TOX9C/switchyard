import type { DatabaseSync } from "node:sqlite";
import { latestQuotaSamples, type QuotaSample } from "./store.ts";
import { isFreshQuotaWindow, modelFamily } from "./types.ts";

function isAntigravity(providerId: string): boolean {
	return providerId === "antigravity" || providerId === "agy";
}

// Family segment of an antigravity pool id ("antigravity:gemini:weekly" ->
// "gemini"); null for non-antigravity pools.
function poolFamily(pool: string): string | null {
	const parts = pool.split(":");
	return parts.length >= 2 && parts[0] === "antigravity" ? parts[1]! : null;
}

// Whether a stored window governs `model`: per-model rows match exactly,
// pool-level rows cover everything except Antigravity family limits, which
// only cover models in their own family.
export function windowCovers(sample: QuotaSample, model: string): boolean {
	if (sample.model !== "") return sample.model === model;
	if (!isAntigravity(sample.providerId)) return true;
	const family = poolFamily(sample.pool);
	return family !== null && family === modelFamily(model);
}

export type QuotaRank = { resetAt: number | null; exhausted: boolean };

function rankWindows(samples: QuotaSample[], model: string, now: number): Map<string, QuotaRank> {
	const ranks = new Map<string, QuotaRank>();
	for (const sample of samples) {
		if (!isFreshQuotaWindow(sample, now) || !windowCovers(sample, model)) continue;
		const rank = ranks.get(sample.accountId) ?? { resetAt: null, exhausted: false };
		if (sample.resetAt !== null && (rank.resetAt === null || sample.resetAt < rank.resetAt)) {
			rank.resetAt = sample.resetAt;
		}
		// A single exhausted covering window is enough to prevent use,
		// even if a more generous overlapping window resets sooner.
		if ((sample.remaining ?? 1) <= 0 || (sample.usedFraction ?? 0) >= 1) rank.exhausted = true;
		ranks.set(sample.accountId, rank);
	}
	return ranks;
}

export function quotaRanks(db: DatabaseSync, provider: string, model: string, now: number): Map<string, QuotaRank> {
	return rankWindows(latestQuotaSamples(db, now, undefined, { liveOnly: true, provider }), model, now);
}

export function resetAt(db: DatabaseSync, accountId: string, model: string, now: number = Date.now()): number | null {
	const samples = latestQuotaSamples(db, now, accountId, { liveOnly: true });
	return rankWindows(samples, model, now).get(accountId)?.resetAt ?? null;
}
