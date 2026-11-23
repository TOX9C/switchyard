import type { Credential, KeyPolicy } from "../domain/types.ts";
import { credentialKey, type KeyState } from "../storage/repo.ts";

export type KeyCandidate = { credential: Credential; state: KeyState };

export type KeySelection =
	| { kind: "selected"; credentialId: string; next: KeyState }
	| {
			kind: "unavailable";
			retryAfterMs: number | null;
			reasons: Record<string, "disabled" | "invalid" | "cooling" | "attempted">;
	  };

type IneligibleReason = "disabled" | "invalid" | "cooling" | "attempted";

type Entry = { id: string; c: KeyCandidate };

// Pure in-connection key selection. Ports OmniRoute's strategy semantics to key
// level; `priority` and `fill-first` both take the first eligible key by
// ascending priority. All IDs are the stored composite credentialKey.
export function selectKey(
	cands: readonly KeyCandidate[],
	policy: KeyPolicy,
	ctx: { now: number; attempted: ReadonlySet<string>; random: () => number },
): KeySelection {
	const keyed: Entry[] = cands.map((c) => ({
		id: credentialKey(c.credential.connectionId, c.credential.id),
		c,
	}));

	const reason = (e: Entry): IneligibleReason | null => {
		const { credential, state } = e.c;
		if (!credential.enabled) return "disabled";
		if (state.status === "invalid") return "invalid";
		if (state.cooldownUntil !== null && state.cooldownUntil > ctx.now) return "cooling";
		if (ctx.attempted.has(e.id)) return "attempted";
		return null;
	};

	// Base order: priority ascending, then credential ID. `eligible` keeps this
	// order and sorts below are stable, so ties fall back to base order.
	const baseOrder = [...keyed].sort((a, b) => {
		const d = a.c.credential.priority - b.c.credential.priority;
		if (d !== 0) return d;
		return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
	});

	const eligible = baseOrder.filter((e) => reason(e) === null);

	if (eligible.length === 0) {
		const reasons: Record<string, IneligibleReason> = {};
		let retryAfterMs: number | null = null;
		for (const e of keyed) {
			reasons[e.id] = reason(e) ?? "attempted";
			const { credential, state } = e.c;
			if (
				credential.enabled &&
				state.status !== "invalid" &&
				state.cooldownUntil !== null &&
				state.cooldownUntil > ctx.now
			) {
				const d = state.cooldownUntil - ctx.now;
				if (retryAfterMs === null || d < retryAfterMs) retryAfterMs = d;
			}
		}
		return { kind: "unavailable", retryAfterMs, reasons };
	}

	const pick = (e: Entry, consecutiveUses: number): KeySelection => ({
		kind: "selected",
		credentialId: e.id,
		next: {
			...e.c.state,
			lastUsedAt: ctx.now,
			requests: e.c.state.requests + 1,
			consecutiveUses,
		},
	});

	// backoffLevel asc, then never-used keys first (base order), then
	// lastUsedAt ascending. Stable sort keeps base order on ties.
	const leastUsed = (): Entry =>
		[...eligible].sort((a, b) => {
			const d = a.c.state.backoffLevel - b.c.state.backoffLevel;
			if (d !== 0) return d;
			const al = a.c.state.lastUsedAt;
			const bl = b.c.state.lastUsedAt;
			if (al === null && bl === null) return 0;
			if (al === null) return -1;
			if (bl === null) return 1;
			return al - bl;
		})[0]!;

	if (policy.strategy === "random") {
		const n = eligible.length;
		return pick(eligible[Math.min(Math.floor(ctx.random() * n), n - 1)]!, 1);
	}

	if (policy.strategy === "round-robin") {
		if (ctx.attempted.size === 0) {
			let current: Entry | null = null;
			for (const e of eligible) {
				const l = e.c.state.lastUsedAt;
				if (l === null) continue;
				if (current === null || l > (current.c.state.lastUsedAt ?? -Infinity)) {
					current = e;
				}
			}
			if (current !== null && current.c.state.consecutiveUses < policy.stickyLimit) {
				return pick(current, current.c.state.consecutiveUses + 1);
			}
		}
		return pick(leastUsed(), 1);
	}

	if (policy.strategy === "least-used") {
		return pick(leastUsed(), 1);
	}

	// fill-first and priority: first eligible key in base order.
	return pick(eligible[0]!, 1);
}
