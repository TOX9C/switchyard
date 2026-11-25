import type { Connection } from "../domain/types.ts";

// Orders pool candidates: non-exhausted connections first (the affinity-bound
// connection leads only when it is not exhausted), then exhausted ones by
// least-recently-used as a last resort — quota data can be stale. Within each
// group never-used connections (null) come first and ties break by id.
export function orderPool(
	connections: readonly Connection[],
	opts: {
		boundId: string | null;
		lastUsedAt: (c: Connection) => number | null;
		exhausted?: (c: Connection) => boolean;
		// When given, live connections whose quota resets soonest go first
		// (left-over quota is lost at reset); unknown resets go after, by age.
		resetAt?: (c: Connection) => number | null;
	},
): Connection[] {
	const isExhausted = opts.exhausted ?? (() => false);
	const byAge = (a: Connection, b: Connection): number => {
		const la = opts.lastUsedAt(a);
		const lb = opts.lastUsedAt(b);
		if (la === null && lb === null) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
		if (la === null) return -1;
		if (lb === null) return 1;
		if (la !== lb) return la - lb;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	};
	const live = connections.filter((c) => !isExhausted(c));
	const spent = connections.filter(isExhausted).sort(byAge);
	const bound =
		opts.boundId === null
			? undefined
			: live.find((c) => c.id === opts.boundId);
	const resetOf = opts.resetAt;
	const bySoonestReset = (a: Connection, b: Connection): number => {
		if (resetOf === undefined) return byAge(a, b);
		const ra = resetOf(a);
		const rb = resetOf(b);
		if (ra !== null && rb !== null && ra !== rb) return ra - rb;
		if (ra !== null && rb === null) return -1;
		if (ra === null && rb !== null) return 1;
		return byAge(a, b);
	};
	const rest = live.filter((c) => c !== bound).sort(bySoonestReset);
	const ordered = bound === undefined ? rest : [bound, ...rest];
	return [...ordered, ...spent];
}
