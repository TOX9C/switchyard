import { DEFAULT_KEY_POLICY, type KeyStrategy } from "../domain/types.ts";
import type { Repo } from "../storage/repo.ts";

// Operator settings edited on the Settings screen. Stored as one JSON value;
// every field is validated on read so a bad stored value falls back to its
// default instead of breaking routing.
export type AppSettings = {
	// Minutes a conversation stays on one account; 0 turns stickiness off.
	affinityMinutes: number;
	// Move accounts with an exhausted quota behind the others.
	quotaAwareRouting: boolean;
	// Key strategy for connections created from now on.
	defaultKeyStrategy: KeyStrategy;
	// Turn off OAuth accounts whose sign-in or model list is broken.
	autoDisableAccounts: boolean;
	// Check every OAuth account when Direct starts.
	startupChecks: boolean;
	// New conversations go to the account whose quota resets soonest, or to
	// the least recently used one.
	accountOrder: "soonest-reset" | "least-recent";
	// Minutes between background quota samples for the Quotas history
	// charts; 0 turns sampling off (quotas then refresh only on demand).
	quotaSampleMinutes: number;
};

export const DEFAULT_APP_SETTINGS: AppSettings = {
	affinityMinutes: 5,
	quotaAwareRouting: true,
	defaultKeyStrategy: DEFAULT_KEY_POLICY.strategy,
	autoDisableAccounts: true,
	startupChecks: true,
	accountOrder: "soonest-reset",
	quotaSampleMinutes: 30,
};

const KEY = "app.settings";
const MAX_AFFINITY_MINUTES = 240;
const STRATEGIES: readonly KeyStrategy[] = [
	"least-used",
	"priority",
	"fill-first",
	"round-robin",
	"random",
];

type Check = (v: unknown) => boolean;

const CHECKS: Record<keyof AppSettings, Check> = {
	affinityMinutes: (v) =>
		typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_AFFINITY_MINUTES,
	quotaAwareRouting: (v) => typeof v === "boolean",
	defaultKeyStrategy: (v) => typeof v === "string" && (STRATEGIES as readonly string[]).includes(v),
	autoDisableAccounts: (v) => typeof v === "boolean",
	startupChecks: (v) => typeof v === "boolean",
	accountOrder: (v) => v === "soonest-reset" || v === "least-recent",
	quotaSampleMinutes: (v) => typeof v === "number" && Number.isInteger(v) && (v === 0 || (v >= 5 && v <= 1440)),
};

const FIELDS = Object.keys(CHECKS) as Array<keyof AppSettings>;

export function readAppSettings(repo: Repo): AppSettings {
	const stored = repo.getSetting<Record<string, unknown>>(KEY);
	const raw = typeof stored === "object" && stored !== null ? stored : {};
	const out: Record<string, unknown> = { ...DEFAULT_APP_SETTINGS };
	for (const f of FIELDS) {
		if (CHECKS[f](raw[f])) out[f] = raw[f];
	}
	return out as AppSettings;
}

export function parseAppSettingsPatch(
	body: unknown,
): { ok: true; value: Partial<AppSettings> } | { ok: false; error: string } {
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		return { ok: false, error: "settings must be a JSON object" };
	}
	const value: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(body)) {
		if (!(FIELDS as string[]).includes(k)) return { ok: false, error: `unknown setting "${k}"` };
		if (!CHECKS[k as keyof AppSettings](v)) return { ok: false, error: `invalid value for "${k}"` };
		value[k] = v;
	}
	return { ok: true, value: value as Partial<AppSettings> };
}

export function writeAppSettings(repo: Repo, patch: Partial<AppSettings>): AppSettings {
	const next = { ...readAppSettings(repo), ...patch };
	repo.putSetting(KEY, next);
	return next;
}
