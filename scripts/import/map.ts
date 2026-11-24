import {
	DEFAULT_KEY_POLICY,
	type ClientProtocol,
	type KeyPolicy,
	type KeyStrategy,
	type ProviderDefinition,
} from "../../src/domain/types.ts";

// OmniRoute provider ids that differ from the canonical source id used
// in provider_nodes and usage_history.
const SOURCE_PROVIDER_ALIASES: Record<string, string> = {
	agy: "antigravity",
};

// OmniRoute provider id -> Direct provider id. `claude` becomes the
// `claude-code` builtin. Anything not listed here and not an `amd` custom
// node is legacy: usage maps to `legacy/<old>` and no credentials move.
export const SOURCE_PROVIDER_MAP: Record<string, string> = {
	nvidia: "nvidia",
	claude: "claude-code",
	antigravity: "antigravity",
	"opencode-go": "opencode-go",
	"opencode-zen": "opencode-zen",
};

// Raw OmniRoute provider id (provider_connections.provider or
// usage_history.provider) -> Direct provider id, or null when the
// provider is an amd custom node or has no Direct builtin. Callers with
// the provider_nodes table resolve amd nodes separately.
export function resolveSourceProvider(id: string): string | null {
	return SOURCE_PROVIDER_MAP[SOURCE_PROVIDER_ALIASES[id] ?? id] ?? null;
}

// Direct providers whose connections carry sealed OAuth JSON instead of
// api-key credentials.
export const OAUTH_PROVIDER_IDS: ReadonlySet<string> = new Set([
	"claude-code",
	"antigravity",
]);

const STRATEGY_MAP: Record<string, KeyStrategy> = {
	priority: "priority",
	"fill-first": "fill-first",
	"round-robin": "round-robin",
	random: "random",
	"least-used": "least-used",
	// OmniRoute-only strategies with no Direct equivalent fall back to
	// fill-first per the task ruling.
};

export function mapFallbackStrategy(value: unknown): KeyStrategy {
	return typeof value === "string" && value in STRATEGY_MAP
		? STRATEGY_MAP[value]!
		: DEFAULT_KEY_POLICY.strategy;
}

function asRecord(v: unknown): Record<string, unknown> | null {
	return v !== null && typeof v === "object" && !Array.isArray(v)
		? (v as Record<string, unknown>)
		: null;
}

// keyPolicy for one imported connection. `providerKeys` are the source
// provider strings to look up in providerStrategies/providerQuotaOverrides
// (the raw connection provider id first, then the mapped Direct id).
export function keyPolicyFor(
	providerStrategies: unknown,
	providerQuotaOverrides: unknown,
	providerKeys: readonly string[],
): KeyPolicy {
	const strategies = asRecord(providerStrategies);
	const quotas = asRecord(providerQuotaOverrides);
	let strategy: KeyStrategy | null = null;
	let stickyLimit: number | null = null;
	let cooldownMs: number | null = null;
	for (const key of providerKeys) {
		const s = asRecord(strategies?.[key]);
		if (s !== null) {
			if (strategy === null && s.fallbackStrategy !== undefined) {
				strategy = mapFallbackStrategy(s.fallbackStrategy);
			}
			const limit = s.stickyRoundRobinLimit;
			if (stickyLimit === null && typeof limit === "number" && Number.isFinite(limit)) {
				stickyLimit = Math.min(1000, Math.max(1, Math.trunc(limit)));
			}
		}
		const override = asRecord(quotas?.[key]);
		const seconds = override?.rateLimitCooldownSeconds;
		if (
			cooldownMs === null &&
			typeof seconds === "number" &&
			Number.isFinite(seconds) &&
			seconds > 0
		) {
			cooldownMs = Math.min(21_600_000, Math.max(1000, Math.round(seconds * 1000)));
		}
	}
	return {
		...DEFAULT_KEY_POLICY,
		strategy: strategy ?? DEFAULT_KEY_POLICY.strategy,
		stickyLimit: stickyLimit ?? DEFAULT_KEY_POLICY.stickyLimit,
		cooldownMs: cooldownMs ?? DEFAULT_KEY_POLICY.cooldownMs,
	};
}

// Lowercase slug matching Direct's route id rules, max 63 chars.
export function slugify(name: string): string {
	const slug = name
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 63)
		.replace(/-+$/g, "");
	return slug === "" ? "" : slug;
}

// Unique connection id within one provider: base, then base-2, base-3, ...
export function uniqueSlug(base: string, used: ReadonlySet<string>): string {
	if (!used.has(base)) return base;
	for (let i = 2; ; i++) {
		const candidate = `${base}-${i}`.slice(0, 63);
		if (!used.has(candidate)) return candidate;
	}
}

export function connectionSlug(name: string | null | undefined, used: ReadonlySet<string>): string {
	const base = slugify(name ?? "") || "main";
	return uniqueSlug(base, used);
}

// Base id/label for the credentials one merged API-key source row
// contributes: the slugified connection name when it is usable (non-empty,
// no "@", unique within the connection), otherwise `key-<slot>` where slot
// is the credential's 1-based position in the merged connection.
export function credentialBase(
	name: string | null | undefined,
	slot: number,
	used: ReadonlySet<string>,
): string {
	const raw = name ?? "";
	if (raw.trim() !== "" && !raw.includes("@")) {
		const slug = slugify(raw);
		if (slug !== "" && !used.has(slug)) return slug;
	}
	for (let n = slot; ; n++) {
		const candidate = `key-${n}`;
		if (!used.has(candidate)) return candidate;
	}
}

export function clientProtocolFor(endpoint: string | null | undefined): ClientProtocol {
	if (endpoint !== null && endpoint !== undefined) {
		if (endpoint.includes("/v1/messages")) return "anthropic";
		if (endpoint.includes("/v1/responses")) return "openai-responses";
	}
	return "openai-chat";
}

// OmniRoute stores token expiry as TEXT: ISO date, epoch seconds, or epoch ms.
// Returns epoch ms, or 0 when absent/unparseable (forces an upstream refresh).
export function parseExpiresAt(...values: unknown[]): number {
	for (const v of values) {
		if (v === null || v === undefined || v === "") continue;
		let ms: number | null = null;
		if (typeof v === "number" && Number.isFinite(v)) {
			ms = v > 1e12 ? v : v > 1e9 ? v * 1000 : null;
		} else if (typeof v === "string") {
			const t = v.trim();
			if (/^\d+(\.\d+)?$/.test(t)) {
				const n = Number(t);
				ms = n > 1e12 ? n : n > 1e9 ? n * 1000 : null;
			} else {
				const parsed = Date.parse(t);
				ms = Number.isNaN(parsed) ? null : parsed;
			}
		}
		if (ms !== null && Number.isFinite(ms) && ms > 0) return Math.trunc(ms);
	}
	return 0;
}

export function normalizeBaseUrl(url: string | null | undefined): string {
	const trimmed = (url ?? "").trim().replace(/\/+$/, "");
	return trimmed;
}
