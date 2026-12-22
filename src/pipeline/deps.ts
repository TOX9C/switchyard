// Shared pipeline dependencies and per-provider selector resolution.
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../domain/account.ts";
import type { AccountId, ModelId, ProviderId } from "../domain/ids.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import type { ExecutorRegistry } from "../providers/registry.ts";
import { latestQuotaSamples } from "../quota/store.ts";
import { windowCovers } from "../quota/resets.ts";
import { isFreshQuotaWindow } from "../quota/types.ts";
import type { BindingCache } from "../routing/bindings.ts";
import { createSelectorFor } from "../routing/strategies.ts";
import type { Rng } from "../routing/random.ts";
import { RoundRobinSelector, type Selector } from "../routing/selector.ts";
import type { AccountUsageTracker } from "../routing/usage.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { getSetting } from "../storage/settings.ts";
import type { CallRecorder } from "../logs/recorder.ts";

export const DEFAULT_SESSION_TTL_MS = 30 * 60_000;
// NVIDIA queues some models (Kimi K3.1 Pro) for about 90 s before the first
// byte, so the limit must sit well above that. CLIProxyAPI sets none at all.
export const DEFAULT_FIRST_BYTE_TIMEOUT_MS = 300_000;
// NVIDIA streams open sooner or not at all: 10 of 2,128 good ones took over
// 180 s, while 90 attempts sat out the full 300 s (2026-12-15..22). JSON calls
// keep the longer limit because their headers arrive with the finished answer.
const DEFAULT_STREAM_FIRST_BYTE_TIMEOUT_MS: Readonly<Record<string, number>> = { nvidia: 180_000 };
export const MAX_ATTEMPTS = 8;
// Silence mid-stream is normal: NVIDIA buffers a whole tool call and sends
// it in one chunk, so a large write is minutes of silence (measured 2026-11-29:
// 207 s, then 14 k chars of arguments) and NVIDIA itself closes after ~300 s
// of silence. This guard only catches sockets that hang past that, and must
// stay above NVIDIA's cut or it kills tool calls that would have succeeded.
export const DEFAULT_STREAM_IDLE_TIMEOUT_MS = 600_000;
// How many times one request may replay a reasoning-only stream on another
// account after the client has already seen part of it. Each failed attempt
// can cost ~5 min of silence, so one replay bounds the wait.
export const MAX_STREAM_REPLAYS = 1;
// How many times one request may continue on another account after the
// client saw answer text and the stream dropped (see continuation.ts).
export const MAX_STREAM_CONTINUATIONS = 1;

// Per-key in-flight ceilings; 0 means unlimited. NVIDIA's rate rises with
// open requests on one key (prod calls 2026-11-26..30: 1 open 0.5%, 3 open
// 8%, 5 open 35%, 8 open 53% 429s), independent of other keys' load.
const DEFAULT_MAX_CONCURRENT: Readonly<Record<string, number>> = { nvidia: 3 };
export const MAX_CONCURRENT_PREFIX = "routing.maxConcurrent.";

// How long an NVIDIA stream may stay silent before the same request also goes to
// a second key. The prompt cache is shared between keys: Kimi calls that moved to
// a key the session had never used still hit it 97% of the time (209 calls,
// 2026-12-08..22). Replaying 2,913 Kimi attempts put the wait for an answer at
// 39-43 s with a second key after 3-8 s, against 51 s with one.
const DEFAULT_RACE_AFTER_MS: Readonly<Record<string, number>> = { nvidia: 5_000 };

export function raceAfterMs(provider: ProviderId): number | null {
	return DEFAULT_RACE_AFTER_MS[provider] ?? null;
}

// Providers whose quota windows make soonest-reset the sensible default.
const SOONEST_RESET_PROVIDERS: ReadonlySet<string> = new Set(["antigravity", "claude-code"]);

export type PipelineDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	executors: ExecutorRegistry;
	recorder: CallRecorder;
	bindings: BindingCache;
	// In-memory pick/finish signals for usage-aware strategies; the pipeline
	// creates one when unset.
	usage?: AccountUsageTracker;
	// Fetch used by credentialFor for OAuth token refreshes.
	oauthFetch?: OAuthFetch;
	// Per-provider OAuth fetch from the egress router (src/net/egress.ts).
	oauthFetchFor?: (provider: string) => OAuthFetch;
	now?: () => number;
	// Test override; unset reads routing.firstByteTimeoutMs / the 5 min default.
	firstByteTimeoutMs?: number;
	// Idle budget for SSE reads and non-stream response bodies; defaults to 10 min.
	streamIdleTimeoutMs?: number;
	keepAliveMs?: number;
	// Test overrides for the retry budget and pauses (see retry-wait.ts).
	retryBudgetMs?: number;
	retryDelayMs?: (retry: number) => number;
	// Test override; unset races NVIDIA streams only (see raceAfterMs).
	raceAfterMs?: number;
	// Test override; unset bounds media responses to 64 MiB.
	mediaBodyLimit?: number;
	astraAudioGuard?: boolean;
};

export function sessionTtlMs(db: DatabaseSync): number {
	const value = getSetting<unknown>(db, "routing.sessionTtlMs");
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: DEFAULT_SESSION_TTL_MS;
}

// Pass the provider for a stream; the setting overrides every default.
export function firstByteTimeoutMs(db: DatabaseSync, streamProvider?: ProviderId): number {
	const value = getSetting<unknown>(db, "routing.firstByteTimeoutMs");
	if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
	return (streamProvider === undefined ? undefined : DEFAULT_STREAM_FIRST_BYTE_TIMEOUT_MS[streamProvider])
		?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
}

export function streamIdleTimeoutMs(db: DatabaseSync): number {
	const value = getSetting<unknown>(db, "routing.streamIdleTimeoutMs");
	return typeof value === "number" && Number.isFinite(value) && value > 0
		? value
		: DEFAULT_STREAM_IDLE_TIMEOUT_MS;
}

export function routingStrategy(db: DatabaseSync, provider: ProviderId): string {
	const value = getSetting<unknown>(db, `routing.strategy.${provider}`);
	return typeof value === "string" && value !== "" ? value : "";
}

export function isConcurrencyLimit(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

// maxConcurrent is the provider-wide cap on in-flight requests per account.
export function maxConcurrent(db: DatabaseSync, provider: ProviderId): number {
	const value = getSetting<unknown>(db, `${MAX_CONCURRENT_PREFIX}${provider}`);
	return isConcurrencyLimit(value) ? value : (DEFAULT_MAX_CONCURRENT[provider] ?? 0);
}

export function defaultStrategyFor(provider: ProviderId): string {
	return SOONEST_RESET_PROVIDERS.has(provider) ? "soonest-reset" : "round-robin";
}

export type SelectorCache = {
	for(provider: ProviderId): Selector;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// credentialExpiry reads the OAuth expiresAt out of the sealed credential;
// api-key accounts and unreadable secrets report null.
function credentialExpiry(secrets: SecretBox | undefined, account: Account): number | null {
	if (secrets === undefined) return null;
	try {
		const data: unknown = JSON.parse(secrets.open(account.secret));
		if (isRecord(data) && data.kind === "oauth" && typeof data.expiresAt === "number") {
			return data.expiresAt;
		}
	} catch {
		// fall through to null
	}
	return null;
}

// quotaHeadroom is the smallest remaining fraction (0..100) across the
// account's latest fresh quota samples covering `model`.
function quotaHeadroom(db: DatabaseSync, accountId: AccountId, model: ModelId, now: number): number | null {
	let min: number | null = null;
	for (const sample of latestQuotaSamples(db, now, accountId, { liveOnly: true })) {
		if (!isFreshQuotaWindow(sample, now)) continue;
		if (!windowCovers(sample, model)) continue;
		const remaining = sample.remaining ?? (sample.usedFraction === null ? null : 1 - sample.usedFraction);
		if (remaining === null) continue;
		const percent = Math.min(100, Math.max(0, remaining * 100));
		if (min === null || percent < min) min = percent;
	}
	return min;
}

export type SelectorCacheOptions = {
	usage: AccountUsageTracker;
	secrets?: SecretBox;
	rng?: Rng;
};

// Selectors hold rotation state, so one instance per provider+strategy pair.
export function createSelectorCache(db: DatabaseSync, now: () => number, options: SelectorCacheOptions): SelectorCache {
	const cache = new Map<string, { strategy: string; selector: Selector }>();
	const { usage } = options;
	return {
		for(provider) {
			const strategy = routingStrategy(db, provider) || defaultStrategyFor(provider);
			const key = `${provider}`;
			const hit = cache.get(key);
			if (hit !== undefined && hit.strategy === strategy) return hit.selector;
			const selector =
				createSelectorFor(strategy, {
					db,
					now,
					usage,
					credentialExpiry: (account) => credentialExpiry(options.secrets, account),
					quotaHeadroom: (accountId, model) => quotaHeadroom(db, accountId, model, now()),
					...(options.rng === undefined ? {} : { rng: options.rng }),
				}) ?? new RoundRobinSelector();
			cache.set(key, { strategy, selector });
			return selector;
		},
	};
}
