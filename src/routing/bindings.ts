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
	// By default, a hit slides the TTL forward. Pass false for a read-only lookup.
	get(key: string, now: number, touch?: boolean): AccountId | null;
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
		get(key, now, touch = true) {
			const entry = entries.get(key);
			if (entry === undefined) return null;
			if (entry.expiresAt <= now) {
				if (touch) entries.delete(key);
				return null;
			}
			if (!touch) return entry.accountId;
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
	// "kept" may serve temporarily on a different account.
	tag: "new" | "kept" | "rebound" | null;
	// Account the session is bound to, or will be bound to after commitBinding.
	boundAccountId: AccountId | null;
} & (
	| { accountId: AccountId; retryAfterMs: null; commitBinding?: () => void }
	| { accountId: null; retryAfterMs: number | null; waitingForSlot: boolean; retryRound: boolean }
);

export type ResolveInput = {
	sessionId: string | null;
	provider: ProviderId;
	model: ModelId;
	candidates: readonly Candidate[];
	// These gate attempts, but do not change binding eligibility or health.
	attempted?: ReadonlySet<AccountId>;
	slotFull?: (accountId: AccountId) => boolean;
	// Do not write or refresh affinity unless the caller admits the pick.
	deferBinding?: boolean;
	now: number;
	rebindOn: RebindOn;
	selector: Selector;
	bindings: BindingCache;
};

function bindingKey(provider: ProviderId, sessionId: string, model: ModelId): string {
	return `${provider}::${sessionId}::${model.toLowerCase()}`;
}

// Reasons that count as transient for rebindOn "quota": upstream fails over
// for 408/5xx/empty-stream/buffer-limit without moving the binding, and
// rebinds on quota, auth and model-support failures.
function isTransientBlock(reason: string): boolean {
	return reason === "transient" || reason === "stream_truncated";
}

export function resolve(input: ResolveInput): ResolveResult {
	const { sessionId, provider, model, candidates, attempted, slotFull, deferBinding, now, rebindOn, selector, bindings } = input;
	const sid = sessionId?.trim() ?? "";
	const key = sid === "" ? null : bindingKey(provider, sid, model);
	const bound = key === null ? null : bindings.get(key, now, !deferBinding);
	const picked = (accountId: AccountId, boundAccountId: AccountId, tag: "new" | "kept" | "rebound"): ResolveResult => {
		if (key !== null) {
			if (deferBinding) {
				return { tag, accountId, boundAccountId, retryAfterMs: null, commitBinding: () => bindings.set(key, boundAccountId, now) };
			}
			if (tag !== "kept") bindings.set(key, boundAccountId, now);
		}
		return { tag, accountId, boundAccountId, retryAfterMs: null };
	};
	const boundCandidate = bound === null ? undefined : candidates.find(({ account }) => account.id === bound);
	const boundBlock = boundCandidate === undefined ? null : blockReason(boundCandidate.account, boundCandidate.state, model, now);
	if (bound !== null && boundCandidate !== undefined && boundBlock === null && !attempted?.has(bound) && !slotFull?.(bound)) {
		return picked(bound, bound, "kept");
	}

	const eligible = bound !== null && rebindOn === "never"
		? (boundCandidate === undefined ? [] : [boundCandidate])
		: candidates;
	const ready = (attempted?.size ?? 0) > 0 || slotFull !== undefined
		? eligible.filter(({ account }) => !attempted?.has(account.id) && !slotFull?.(account.id))
		: eligible;
	const result = selector.pick(provider, model, ready, now);
	if (result.kind === "picked") {
		const accountId = result.account.id;
		if (key === null) return { tag: null, accountId, boundAccountId: null, retryAfterMs: null };
		// A healthy but unavailable bound key is not grounds for rebinding.
		if (bound !== null && boundCandidate !== undefined && (boundBlock === null || (rebindOn === "quota" && isTransientBlock(boundBlock.reason)))) {
			return picked(accountId, bound, "kept");
		}
		return picked(accountId, accountId, bound === null ? "new" : "rebound");
	}

	// Resolve wait reasons from policy-eligible keys, including ones filtered out of the pick.
	let retryAfterMs: number | null = null;
	let waitingForSlot = false;
	let retryRound = false;
	for (const candidate of eligible) {
		const { account, state } = candidate;
		const tried = attempted?.has(account.id) ?? false;
		const block = candidate === boundCandidate ? boundBlock : blockReason(account, state, model, now);
		if (block !== null) {
			if (block.until !== null) retryAfterMs = Math.min(retryAfterMs ?? Infinity, block.until - now);
		} else if (slotFull?.(account.id)) {
			waitingForSlot = true;
		} else if (tried) {
			retryRound = true;
		}
	}
	return { tag: bound === null ? null : "kept", accountId: null, boundAccountId: bound, retryAfterMs, waitingForSlot, retryRound };
}
