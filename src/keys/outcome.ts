import type { KeyPolicy } from "../domain/types.ts";
import type { KeyState } from "../storage/repo.ts";

export const MAX_RETRY_AFTER_MS = 21_600_000;

export type KeyOutcome =
	| { kind: "success"; inputTokens: number | null; outputTokens: number | null }
	| { kind: "rate-limited"; retryAfterMs: number | null }
	| { kind: "auth-failed" }
	| { kind: "forbidden" }
	| { kind: "payment-required" }
	| { kind: "server-error" }
	| { kind: "network-error" }
	| { kind: "client-error" };

// Delta-seconds or HTTP-date (RFC 9110), clamped to 0..21_600_000 ms.
// `now` is injected so HTTP dates are pure.
export function parseRetryAfterMs(v: string | null, now: number): number | null {
	if (v === null) return null;
	const t = v.trim();
	if (t === "") return null;
	let ms: number;
	if (/^\d+$/.test(t)) {
		ms = Number(t) * 1000;
	} else {
		const dateMs = Date.parse(t);
		if (Number.isNaN(dateMs)) return null;
		ms = Math.max(dateMs - now, 0);
	}
	return Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS);
}

export function classifyStatus(
	status: number,
	retryAfterHeader: string | null,
	now: number,
): KeyOutcome {
	if (status === 401) return { kind: "auth-failed" };
	// 403 can mean "this key may not use this model"; never let it disable a key.
	if (status === 403) return { kind: "forbidden" };
	if (status === 402) return { kind: "payment-required" };
	if (status === 429) {
		return { kind: "rate-limited", retryAfterMs: parseRetryAfterMs(retryAfterHeader, now) };
	}
	if (status === 408 || status >= 500) return { kind: "server-error" };
	return { kind: "client-error" };
}

export function isRetryable(o: KeyOutcome): boolean {
	return o.kind !== "success" && o.kind !== "client-error";
}

// Returns a new KeyState; never mutates the input.
export function applyOutcome(
	s: KeyState,
	o: KeyOutcome,
	policy: KeyPolicy,
	now: number,
): KeyState {
	switch (o.kind) {
		case "success":
			return {
				...s,
				status: "active",
				consecutiveFailures: 0,
				cooldownUntil: null,
				backoffLevel: 0,
				inputTokens: s.inputTokens + (o.inputTokens ?? 0),
				outputTokens: s.outputTokens + (o.outputTokens ?? 0),
			};
		case "rate-limited":
			return {
				...s,
				cooldownUntil: now + (o.retryAfterMs ?? policy.cooldownMs),
				backoffLevel: s.backoffLevel + 1,
			};
		case "auth-failed": {
			const consecutiveFailures = s.consecutiveFailures + 1;
			return {
				...s,
				consecutiveFailures,
				failures: s.failures + 1,
				status:
					s.status === "invalid" || consecutiveFailures >= 2 ? "invalid" : "warning",
			};
		}
		case "payment-required":
			return { ...s, status: "invalid", failures: s.failures + 1 };
		case "forbidden":
		case "server-error":
		case "network-error":
			return { ...s, failures: s.failures + 1 };
		case "client-error":
			return { ...s };
	}
}
