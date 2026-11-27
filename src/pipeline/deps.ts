// Shared pipeline dependencies and per-provider selector resolution.
import type { DatabaseSync } from "node:sqlite";
import type { ProviderId } from "../domain/ids.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import type { Executor } from "../providers/types.ts";
import { resetAt } from "../quota/resets.ts";
import type { BindingCache } from "../routing/bindings.ts";
import {
	FillFirstSelector,
	RoundRobinSelector,
	SoonestResetSelector,
	type Selector,
} from "../routing/selector.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { getSetting } from "../storage/settings.ts";
import type { CallRecorder } from "../logs/recorder.ts";

export const DEFAULT_SESSION_TTL_MS = 5 * 60_000;
// NVIDIA queues some models (Kimi K3.1 Pro) for about 90 s before the first
// byte, so the limit must sit well above that. CLIProxyAPI sets none at all.
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 300_000;
export const MAX_ATTEMPTS = 8;

// Providers whose quota windows make soonest-reset the sensible default.
const SOONEST_RESET_PROVIDERS: ReadonlySet<string> = new Set(["antigravity", "claude-code"]);

export type PipelineDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	executors: ReadonlyMap<ProviderId, Executor>;
	recorder: CallRecorder;
	bindings: BindingCache;
	// Fetch used by credentialFor for OAuth token refreshes.
	oauthFetch?: OAuthFetch;
	now?: () => number;
	// Test overrides; unset reads routing.firstByteTimeoutMs / the 15s default.
	firstByteTimeoutMs?: number;
	keepAliveMs?: number;
};

export function sessionTtlMs(db: DatabaseSync): number {
	const value = getSetting<unknown>(db, "routing.sessionTtlMs");
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: DEFAULT_SESSION_TTL_MS;
}

export function firstByteTimeoutMs(db: DatabaseSync): number {
	const value = getSetting<unknown>(db, "routing.firstByteTimeoutMs");
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: DEFAULT_FIRST_BYTE_TIMEOUT_MS;
}

export function routingStrategy(db: DatabaseSync, provider: ProviderId): string {
	const value = getSetting<unknown>(db, `routing.strategy.${provider}`);
	return typeof value === "string" && value !== "" ? value : "";
}

export function defaultStrategyFor(provider: ProviderId): string {
	return SOONEST_RESET_PROVIDERS.has(provider) ? "soonest-reset" : "round-robin";
}

export type SelectorCache = {
	for(provider: ProviderId): Selector;
};

// Selectors hold rotation state, so one instance per provider+strategy pair.
export function createSelectorCache(db: DatabaseSync, now: () => number): SelectorCache {
	const cache = new Map<string, { strategy: string; selector: Selector }>();
	return {
		for(provider) {
			const strategy = routingStrategy(db, provider) || defaultStrategyFor(provider);
			const key = `${provider}`;
			const hit = cache.get(key);
			if (hit !== undefined && hit.strategy === strategy) return hit.selector;
			let selector: Selector;
			if (strategy === "soonest-reset") {
				selector = new SoonestResetSelector((accountId, model) =>
					resetAt(db, accountId, model, now()),
				);
			} else if (strategy === "fill-first") {
				selector = new FillFirstSelector();
			} else {
				selector = new RoundRobinSelector();
			}
			cache.set(key, { strategy, selector });
			return selector;
		},
	};
}
