// Ported from cliproxy/sdk/cliproxy/auth/session_cache.go @ 47f18e4
// (TTL binding cache with capacity eviction) and the rebind semantics of
// cliproxy/sdk/cliproxy/auth/selector.go @ 47f18e4
// (SessionAffinitySelector.Pick with session-affinity-rebind-on), reduced to
// session -> account bindings.
import type { AccountId, ModelId, ProviderId } from "../domain/ids.ts";
import { blockReason } from "../accounts/blocked.ts";
import type { Candidate, Selector } from "./selector.ts";

export type RebindOn = "any" | "quota" | "never";

export const DEFAULT_MAX_BINDINGS = 65_536;

// normalizeSessionAffinityRebindOn port.
export function normalizeRebindOn(value: string | null | undefined): RebindOn {
	switch ((value ?? "").trim().toLowerCase()) {
		case "quota":
			return "quota";
		case "never":
			return "never";
		default:
			return "any";
	}
}

export type BindingCache = {
	// get returns the bound account and slides the TTL forward on a hit.
	get(key: string, now: number): AccountId | null;
	set(key: string, accountId: AccountId, now: number): void;
	delete(key: string): void;
	readonly size: number;
};

// createBindingCache ports SessionCache: per-key TTL read through a function
// so Settings can change it, lazy expiry on access, and oldest-first eviction
// past maxEntries.
export function createBindingCache(options: {
	ttlMs: () => number;
	maxEntries?: number;
}): BindingCache {
	const maxEntries = options.maxEntries ?? DEFAULT_MAX_BINDINGS;
	const entries = new Map<string, { accountId: AccountId; expiresAt: number }>();

	function ttl(): number {
		const value = options.ttlMs();
		return Number.isFinite(value) && value > 0 ? value : 0;
	}

	function evict(): void {
		while (entries.size > maxEntries) {
			const oldest = entries.keys().next();
			if (oldest.done === true) return;
			entries.delete(oldest.value);
		}
	}

	return {
		get(key, now) {
			const entry = entries.get(key);
			if (entry === undefined) return null;
			if (entry.expiresAt <= now) {
				entries.delete(key);
				return null;
			}
			entries.delete(key);
			entries.set(key, { accountId: entry.accountId, expiresAt: now + ttl() });
			return entry.accountId;
		},
		set(key, accountId, now) {
			entries.delete(key);
			entries.set(key, { accountId, expiresAt: now + ttl() });
			evict();
		},
		delete(key) {
			entries.delete(key);
		},
		get size() {
			return entries.size;
		},
	};
}

export type ResolveResult = {
	// Binding disposition: "new" bound this request, "kept" kept the existing
	// binding (the serving account may differ under rebindOn "quota"),
	// "rebound" moved the binding, null when there is no session.
	tag: "new" | "kept" | "rebound" | null;
	// Account to dispatch to; null means nothing can serve right now.
	accountId: AccountId | null;
	// Account the session is bound to after resolve.
	boundAccountId: AccountId | null;
	// Earliest retry delay when accountId is null.
	retryAfterMs: number | null;
};

export type ResolveInput = {
	sessionId: string | null;
	provider: ProviderId;
	model: ModelId;
	candidates: readonly Candidate[];
	now: number;
	rebindOn: RebindOn;
	selector: Selector;
	bindings: BindingCache;
};

function bindingKey(provider: ProviderId, sessionId: string, model: ModelId): string {
	return `${provider}::${sessionId}::${model.toLowerCase()}`;
}

function untilMs(until: number | null, now: number): number {
	return until === null ? 0 : Math.max(0, until - now);
}

// Reasons that count as transient for rebindOn "quota": upstream fails over
// for 408/5xx/empty-stream/buffer-limit without moving the binding, and
// rebinds on quota, auth and model-support failures.
function isTransientBlock(reason: string): boolean {
	return reason === "transient" || reason === "stream_truncated";
}

export function resolve(input: ResolveInput): ResolveResult {
	const { sessionId, provider, model, candidates, now, rebindOn, selector, bindings } = input;
	const sid = sessionId?.trim() ?? "";

	if (sid === "") {
		const result = selector.pick(provider, model, candidates, now);
		if (result.kind === "blocked") {
			return { tag: null, accountId: null, boundAccountId: null, retryAfterMs: result.retryAfterMs };
		}
		return { tag: null, accountId: result.account.id, boundAccountId: null, retryAfterMs: null };
	}

	const key = bindingKey(provider, sid, model);
	const bound = bindings.get(key, now);

	const boundCandidate = bound === null
		? undefined
		: candidates.find((candidate) => candidate.account.id === bound);
	const boundBlock = boundCandidate === undefined
		? null
		: blockReason(boundCandidate.account, boundCandidate.state, model, now);
	const boundUnavailable = bound !== null && (boundCandidate === undefined || boundBlock !== null);

	if (bound !== null && !boundUnavailable) {
		return { tag: "kept", accountId: bound, boundAccountId: bound, retryAfterMs: null };
	}

	if (boundUnavailable) {
		if (rebindOn === "never") {
			return {
				tag: "kept",
				accountId: null,
				boundAccountId: bound,
				retryAfterMs: boundBlock === null ? null : untilMs(boundBlock.until, now),
			};
		}
		const transientFailover =
			rebindOn === "quota" && boundBlock !== null && isTransientBlock(boundBlock.reason);
		const result = selector.pick(provider, model, candidates, now);
		if (result.kind === "blocked") {
			return {
				tag: "kept",
				accountId: null,
				boundAccountId: bound,
				retryAfterMs: result.retryAfterMs,
			};
		}
		if (transientFailover) {
			// Fail over for this request only; the binding stays put.
			return {
				tag: "kept",
				accountId: result.account.id,
				boundAccountId: bound,
				retryAfterMs: null,
			};
		}
		bindings.set(key, result.account.id, now);
		return {
			tag: "rebound",
			accountId: result.account.id,
			boundAccountId: result.account.id,
			retryAfterMs: null,
		};
	}

	const result = selector.pick(provider, model, candidates, now);
	if (result.kind === "blocked") {
		return { tag: null, accountId: null, boundAccountId: null, retryAfterMs: result.retryAfterMs };
	}
	bindings.set(key, result.account.id, now);
	return {
		tag: "new",
		accountId: result.account.id,
		boundAccountId: result.account.id,
		retryAfterMs: null,
	};
}
