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
			(w.scope === model || w.scope === "*") &&
			w.fractionLeft <= 0 &&
			(w.resetAt === null || w.resetAt > now),
	);
}
