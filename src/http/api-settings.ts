// Settings admin API: the known dashboard settings keys with defaults and
// validation. Stored as individual settings rows; GET always returns the
// effective values, PATCH applies a validated subset.
import { DEFAULT_FIRST_BYTE_TIMEOUT_MS, DEFAULT_SESSION_TTL_MS } from "../pipeline/deps.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "../storage/db.ts";
import { listProviders } from "../storage/providers.ts";
import { getSetting, putSetting } from "../storage/settings.ts";
import { defaultStrategyFor } from "../pipeline/deps.ts";
import { isRecord } from "../pipeline/prepare.ts";
import { STRATEGIES, STRATEGY_NAMES } from "../routing/strategies.ts";

export type SettingsRoutesDeps = {
	db: DatabaseSync;
	reconcileRetention: () => void;
	now?: () => number;
};

const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
	"nvidia",
	"opencode-go",
	"opencode-zen",
	"antigravity",
	"claude-code",
]);

const REBIND_ON: ReadonlySet<string> = new Set(["any", "quota", "never"]);
const STRATEGY_PREFIX = "routing.strategy.";

export const DEFAULTS = {
	"routing.sessionTtlMs": DEFAULT_SESSION_TTL_MS,
	"routing.rebindOn": "any",
	"routing.firstByteTimeoutMs": DEFAULT_FIRST_BYTE_TIMEOUT_MS,
	"logs.retentionDays": 7,
	"logs.retentionBytes": 2 * 1024 * 1024 * 1024,
	"logs.retentionFailedDays": 30,
} as const;

type ScalarKey = keyof typeof DEFAULTS;

const SCALAR_KEYS = new Set<string>(Object.keys(DEFAULTS));

function sendError(reply: FastifyReply, message: string) {
	return reply.code(400).send({ error: { code: "INVALID_REQUEST", message } });
}

function isScalarKey(key: string): key is ScalarKey {
	return SCALAR_KEYS.has(key);
}

function intInRange(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

function validateScalar(key: ScalarKey, value: unknown): string | null {
	switch (key) {
		case "routing.sessionTtlMs":
			return intInRange(value, 1_000, 86_400_000) ? null : "routing.sessionTtlMs must be an integer between 1000 and 86400000";
		case "routing.firstByteTimeoutMs":
			return intInRange(value, 1_000, 600_000) ? null : "routing.firstByteTimeoutMs must be an integer between 1000 and 600000";
		case "logs.retentionDays":
			return intInRange(value, 1, 3_650) ? null : "logs.retentionDays must be an integer between 1 and 3650";
		case "logs.retentionFailedDays":
			return intInRange(value, 1, 3_650) ? null : "logs.retentionFailedDays must be an integer between 1 and 3650";
		case "logs.retentionBytes":
			return intInRange(value, 0, 1024 * 1024 * 1024 * 1024) ? null : "logs.retentionBytes must be an integer between 0 and 1099511627776";
		case "routing.rebindOn":
			return typeof value === "string" && REBIND_ON.has(value) ? null : "routing.rebindOn must be one of any, quota, never";
		default:
			return "unknown setting";
	}
}

function strategyKeyProvider(key: string): string | null {
	if (!key.startsWith(STRATEGY_PREFIX)) return null;
	const provider = key.slice(STRATEGY_PREFIX.length);
	return provider === "" ? null : provider;
}

function knownStrategyProviders(db: DatabaseSync): Set<string> {
	const ids = new Set<string>(BUILTIN_PROVIDER_IDS);
	for (const provider of listProviders(db)) ids.add(provider.id);
	return ids;
}

function effectiveSettings(db: DatabaseSync): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const key of SCALAR_KEYS) {
		const stored = getSetting<unknown>(db, key);
		out[key] = stored ?? DEFAULTS[key as ScalarKey];
	}
	for (const provider of listProviders(db)) {
		const stored = getSetting<unknown>(db, `${STRATEGY_PREFIX}${provider.id}`);
		out[`${STRATEGY_PREFIX}${provider.id}`] =
			typeof stored === "string" && stored !== "" ? stored : defaultStrategyFor(provider.id);
	}
	return out;
}

export function settingsRoutes(deps: SettingsRoutesDeps) {
	const now = deps.now ?? (() => Date.now());
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/settings", async () => effectiveSettings(deps.db));

		app.patch("/api/settings", async (request: FastifyRequest, reply: FastifyReply) => {
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, "body must be a JSON object");
			const providers = knownStrategyProviders(deps.db);
			const entries = Object.entries(body);
			for (const [key, value] of entries) {
				if (isScalarKey(key)) {
					const problem = validateScalar(key, value);
					if (problem !== null) return sendError(reply, problem);
					continue;
				}
				const provider = strategyKeyProvider(key);
				if (provider === null || !providers.has(provider)) return sendError(reply, `unknown setting "${key}"`);
				if (value !== null && !(typeof value === "string" && STRATEGY_NAMES.has(value))) {
					return sendError(reply, `${key} must be one of ${STRATEGIES.map((s) => s.name).join(", ")}, or null`);
				}
			}
			const retentionChanged = withTransaction(deps.db, () => {
				let changed = false;
				for (const [key, value] of entries) {
					if (value === null) {
						deps.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
					} else {
						if (!changed && isScalarKey(key) && key.startsWith("logs.retention")) {
							changed = (getSetting(deps.db, key) ?? DEFAULTS[key]) !== value;
						}
						putSetting(deps.db, key, value, now());
					}
				}
				return changed;
			});
			if (retentionChanged) deps.reconcileRetention();
			return effectiveSettings(deps.db);
		});
	};
}
