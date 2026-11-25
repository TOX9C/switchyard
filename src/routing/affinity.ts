export type AffinityStore = {
	get(key: string): string | null;
	bind(key: string, connectionId: string): void;
};

export const AFFINITY_TTL_MS = 5 * 60_000;

// In-memory conversation -> connection binding. Entries expire after ttlMs;
// the map is capped at maxEntries by dropping expired entries first, then the
// oldest inserted.
export function createAffinityStore(opts: {
	// A function lets the Settings screen change the time without a restart.
	ttlMs: number | (() => number);
	maxEntries: number;
	now: () => number;
}): AffinityStore {
	const map = new Map<string, { connectionId: string; expiresAt: number }>();

	const evict = () => {
		if (map.size <= opts.maxEntries) return;
		const now = opts.now();
		for (const [k, v] of map) {
			if (v.expiresAt <= now) map.delete(k);
		}
		while (map.size > opts.maxEntries) {
			const oldest = map.keys().next();
			if (oldest.done) return;
			map.delete(oldest.value);
		}
	};

	return {
		get(key) {
			const e = map.get(key);
			if (e === undefined) return null;
			if (e.expiresAt <= opts.now()) {
				map.delete(key);
				return null;
			}
			return e.connectionId;
		},
		bind(key, connectionId) {
			map.delete(key);
			map.set(key, { connectionId, expiresAt: opts.now() + (typeof opts.ttlMs === "function" ? opts.ttlMs() : opts.ttlMs) });
			evict();
		},
	};
}
