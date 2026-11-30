// In-memory per-account usage signals for the routing strategies: last-used
// time, in-flight count, total picks and the consecutive-pick streak. The
// pipeline feeds it on pick and on finish; selectors only read stats().
// Requests waiting for a free key slot park on waitForFinish().
import type { AccountId } from "../domain/ids.ts";

export type AccountUsageStats = {
	lastUsedAt: number | null;
	inFlight: number;
	requests: number;
	consecutive: number;
};

export type AccountUsageTracker = {
	notePick(accountId: AccountId, now: number): void;
	noteFinish(accountId: AccountId): void;
	stats(accountId: AccountId): AccountUsageStats;
	// Resolves on the next noteFinish for any account, or when signal aborts.
	waitForFinish(signal: AbortSignal): Promise<void>;
};

const EMPTY_STATS: AccountUsageStats = { lastUsedAt: null, inFlight: 0, requests: 0, consecutive: 0 };
const TRACKER_LIMIT = 4096;

type Entry = {
	lastUsedAt: number | null;
	inFlight: number;
	requests: number;
	consecutive: number;
};

export function createUsageTracker(): AccountUsageTracker {
	const entries = new Map<AccountId, Entry>();
	let lastPick: AccountId | null = null;
	const waiters = new Set<() => void>();

	function entry(id: AccountId): Entry {
		let found = entries.get(id);
		if (found === undefined) {
			if (entries.size >= TRACKER_LIMIT) entries.clear();
			found = { lastUsedAt: null, inFlight: 0, requests: 0, consecutive: 0 };
			entries.set(id, found);
		}
		return found;
	}

	return {
		notePick(id, now) {
			const e = entry(id);
			e.lastUsedAt = now;
			e.inFlight += 1;
			e.requests += 1;
			e.consecutive = id === lastPick ? e.consecutive + 1 : 1;
			lastPick = id;
		},
		noteFinish(id) {
			const e = entries.get(id);
			if (e !== undefined) e.inFlight = Math.max(0, e.inFlight - 1);
			const woken = [...waiters];
			waiters.clear();
			for (const wake of woken) wake();
		},
		waitForFinish(signal) {
			if (signal.aborted) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const done = () => {
					waiters.delete(done);
					signal.removeEventListener("abort", done);
					resolve();
				};
				waiters.add(done);
				signal.addEventListener("abort", done, { once: true });
			});
		},
		stats(id) {
			const e = entries.get(id);
			if (e === undefined) return EMPTY_STATS;
			return { ...e };
		},
	};
}
