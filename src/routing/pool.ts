import type { Connection } from "../domain/types.ts";

// Orders pool candidates: the affinity-bound connection first (when present),
// the rest by least-recently-used. Never-used connections (null) come first;
// ties break by connection id ascending.
export function orderPool(
	connections: readonly Connection[],
	opts: { boundId: string | null; lastUsedAt: (c: Connection) => number | null },
): Connection[] {
	const byAge = (a: Connection, b: Connection): number => {
		const la = opts.lastUsedAt(a);
		const lb = opts.lastUsedAt(b);
		if (la === null && lb === null) return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
		if (la === null) return -1;
		if (lb === null) return 1;
		if (la !== lb) return la - lb;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	};
	const bound =
		opts.boundId === null ? undefined : connections.find((c) => c.id === opts.boundId);
	const rest = connections.filter((c) => c !== bound).sort(byAge);
	return bound === undefined ? rest : [bound, ...rest];
}
