import type { QuotaSnapshot } from "./types.ts";

export type QuotaStore = {
	get(connKey: string): QuotaSnapshot | null;
	put(s: QuotaSnapshot): void;
	all(): QuotaSnapshot[];
};

export function createQuotaStore(): QuotaStore {
	const snapshots = new Map<string, QuotaSnapshot>();
	return {
		get(connKey) {
			return snapshots.get(connKey) ?? null;
		},
		put(s) {
			snapshots.set(s.connectionKey, s);
		},
		all() {
			return [...snapshots.values()];
		},
	};
}

// A snapshot exhausts `model` when some window covering it (its own scope or
// "*") is fully used and has not yet reset. Missing snapshots and windows
// without quota data never exhaust.
export function isExhausted(
	s: QuotaSnapshot | null,
	model: string,
	now: number,
): boolean {
	if (s === null) return false;
	return s.windows.some(
		(w) =>
			scopeCovers(w.scope, model) &&
			w.fractionLeft <= 0 &&
			(w.resetAt === null || w.resetAt > now),
	);
}

// Model families used by Antigravity's group limits ("family:<name>").
export function modelFamily(model: string): string {
	const m = model.toLowerCase();
	if (m.startsWith("gemini")) return "gemini";
	if (m.startsWith("claude") || m.startsWith("gpt")) return "claude-gpt";
	return "other";
}

function scopeCovers(scope: string, model: string): boolean {
	if (scope === "*" || scope === model) return true;
	if (scope.startsWith("family:")) return scope.slice(7) === modelFamily(model);
	return false;
}

// Earliest upcoming reset of the quota that governs `model` on one account:
// covering limits (weekly, session, 5-hour) first, else the model's own
// window. Null when nothing covering it reports a future reset.
export function nextResetFor(s: QuotaSnapshot | null, model: string, now: number): number | null {
	if (s === null) return null;
	const covering = s.windows.filter((w) => scopeCovers(w.scope, model) && w.resetAt !== null && w.resetAt > now);
	const limits = covering.filter((w) => w.kind === "limit" || (w.kind === undefined && w.scope === "*"));
	const pick = limits.length > 0 ? limits : covering;
	let soonest: number | null = null;
	for (const w of pick) if (soonest === null || (w.resetAt as number) < soonest) soonest = w.resetAt;
	return soonest;
}
