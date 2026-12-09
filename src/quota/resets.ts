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

// Soonest upcoming reset among the account's latest samples that cover
// `model`; null when nothing reports a future reset. Backs the selector's
// soonest-reset strategy.
export function resetAt(db: DatabaseSync, accountId: string, model: string, now: number = Date.now()): number | null {
	let soonest: number | null = null;
	for (const sample of latestQuotaSamples(db, now, accountId)) {
		if (sample.resetAt === null || !isFreshQuotaWindow(sample, now)) continue;
		if (!windowCovers(sample, model)) continue;
		if (soonest === null || sample.resetAt < soonest) soonest = sample.resetAt;
	}
	return soonest;
}
