// Providers admin API: list with aliases, endpoint config, account health
// counts and effective routing strategy; patch, create custom
// OpenAI-compatible providers, and delete custom providers.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { Protocol } from "../protocols/types.ts";
import { modelId } from "../domain/ids.ts";
import { credentialFor } from "../credentials/store.ts";
import { defaultStrategyFor, isConcurrencyLimit, MAX_CONCURRENT_PREFIX, maxConcurrent, routingStrategy, type PipelineDeps } from "../pipeline/deps.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { listAccountsByProvider, loadAccountState } from "../storage/accounts.ts";
import { deleteProvider, getProvider, listProviderModels, listProviders, setProviderModelEnabled, setProviderModelsEnabled, syncProviderModels, updateProviderConfig, upsertProvider, type ProviderRecord } from "../storage/providers.ts";
import { getSetting, putSetting } from "../storage/settings.ts";
import { KNOWN_PROTOCOLS, isRecord } from "../pipeline/prepare.ts";
import { STRATEGIES, STRATEGY_NAMES } from "../routing/strategies.ts";
import { CATALOG_PROVIDER_IDS } from "../providers/catalog-entries.ts";
import { mediaCapabilities } from "../providers/media.ts";

export type ProviderRoutesDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	executors: PipelineDeps["executors"];
	oauthFetch?: PipelineDeps["oauthFetch"];
	now?: () => number;
};

const BUILTIN_PROVIDER_IDS: ReadonlySet<string> = new Set([
	"nvidia",
	"opencode-go",
	"opencode-zen",
	"antigravity",
	"claude-code",
	...CATALOG_PROVIDER_IDS,
]);

const OAUTH_CAPABLE: ReadonlySet<string> = new Set(["antigravity", "claude-code"]);
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROVIDER_ALIAS_PREFIX = "provider_alias.";
const STRATEGY_PREFIX = "routing.strategy.";

type ProviderSetting = { baseUrl?: unknown; protocol?: unknown };

function sendError(reply: FastifyReply, status: number, message: string) {
	return reply.code(status).send({ error: { code: status === 404 ? "NOT_FOUND" : "INVALID_REQUEST", message } });
}

// Custom OpenAI-compatible providers imported from the old Switchyard keep
// their endpoint in the provider_config.<id> setting until the columns are
// written; mirror main.ts effectiveProviderConfigs.
function effectiveConfig(db: DatabaseSync, record: ProviderRecord): { baseUrl: string | null; defaultProtocol: string | null } {
	if (record.baseUrl !== null) {
		return { baseUrl: record.baseUrl, defaultProtocol: record.defaultProtocol };
	}
	const setting = getSetting<ProviderSetting>(db, `provider_config.${record.id}`);
	if (setting === null || typeof setting !== "object") {
		return { baseUrl: record.baseUrl, defaultProtocol: record.defaultProtocol };
	}
	const baseUrl =
		typeof setting.baseUrl === "string" && setting.baseUrl.trim() !== ""
			? setting.baseUrl
			: record.baseUrl;
	const protocol =
		typeof setting.protocol === "string" && KNOWN_PROTOCOLS.has(setting.protocol)
			? (setting.protocol as Protocol)
			: record.defaultProtocol;
	return { baseUrl, defaultProtocol: protocol };
}

function aliasesByProvider(db: DatabaseSync): Map<string, string[]> {
	const rows = db
		.prepare("SELECT key, value FROM settings WHERE key LIKE ?")
		.all(`${PROVIDER_ALIAS_PREFIX}%`) as Array<{ key: string; value: string }>;
	const map = new Map<string, string[]>();
	for (const row of rows) {
		let target: unknown;
		try {
			target = JSON.parse(row.value);
		} catch {
			continue;
		}
		if (typeof target !== "string" || target.trim() === "") continue;
		const alias = row.key.slice(PROVIDER_ALIAS_PREFIX.length);
		if (alias === "") continue;
		const list = map.get(target.trim()) ?? [];
		list.push(alias);
		map.set(target.trim(), list);
	}
	for (const list of map.values()) list.sort();
	return map;
}

function accountCounts(db: DatabaseSync, provider: string, now: number): { total: number; enabled: number; benched: number; broken: number } {
	const counts = { total: 0, enabled: 0, benched: 0, broken: 0 };
	for (const account of listAccountsByProvider(db, provider)) {
		counts.total += 1;
		if (account.enabled) counts.enabled += 1;
		const state = loadAccountState(db, account.id);
		const until = state.accountRetryAfter;
		if (until !== null && until > now) {
			counts.benched += 1;
			if (state.accountReason === "unauthorized" || state.accountReason === "payment_required") {
				counts.broken += 1;
			}
		}
	}
	return counts;
}

function providerView(db: DatabaseSync, record: ProviderRecord, aliases: Map<string, string[]>, now: number) {
	const config = effectiveConfig(db, record);
	return {
		id: record.id,
		label: record.label,
		enabled: record.enabled,
		custom: !BUILTIN_PROVIDER_IDS.has(record.id),
		oauthCapable: OAUTH_CAPABLE.has(record.id),
		aliases: aliases.get(record.id) ?? [],
		baseUrl: config.baseUrl,
		defaultProtocol: config.defaultProtocol,
		strategy: routingStrategy(db, record.id) || defaultStrategyFor(record.id),
		maxConcurrent: maxConcurrent(db, record.id),
		availableModels: listProviderModels(db, record.id).map((entry) => {
			const capabilities = mediaCapabilities(record.id, entry.model);
			return capabilities.length === 0 ? entry : { ...entry, capabilities };
		}),
		accounts: accountCounts(db, record.id, now),
	};
}

function parseBaseUrl(value: unknown): string | null | undefined {
	if (value === null) return null;
	if (typeof value !== "string" || value.trim() === "") return undefined;
	try {
		const url = new URL(value.trim());
		if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
		return url.toString().replace(/\/+$/, "");
	} catch {
		return undefined;
	}
}

function parseProtocol(value: unknown): Protocol | null | undefined {
	if (value === null) return null;
	if (typeof value !== "string" || !KNOWN_PROTOCOLS.has(value)) return undefined;
	return value as Protocol;
}

export function providerRoutes(deps: ProviderRoutesDeps) {
	const now = deps.now ?? (() => Date.now());
	return async function routes(app: FastifyInstance): Promise<void> {
		// The Providers page lists only providers that already have at least
		// one account; everything else lives in /api/providers/catalog.
		app.get<{ Querystring: { countOnly?: string } }>("/api/providers", async (request) => {
			if (request.query.countOnly === "true") {
				const row = deps.db.prepare("SELECT COUNT(DISTINCT provider_id) AS total FROM accounts").get() as { total: number };
				return { total: row.total };
			}
			const at = now();
			const aliases = aliasesByProvider(deps.db);
			const connected = new Set(
				(deps.db.prepare("SELECT DISTINCT provider_id AS id FROM accounts").all() as Array<{ id: string }>).map(
					(row) => row.id,
				),
			);
			return {
				providers: listProviders(deps.db)
					.filter((record) => connected.has(record.id))
					.map((record) => providerView(deps.db, record, aliases, at)),
			};
		});

		// The selectable account-fallback strategies, straight from
		// src/routing/strategies.ts so the UI never hard-codes the list.
		app.get("/api/providers/strategies", async () => ({
			strategies: STRATEGIES.map(({ name, description }) => ({ name, description })),
		}));

		app.post("/api/providers", async (request: FastifyRequest, reply: FastifyReply) => {
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const allowed = new Set(["id", "label", "base_url", "baseUrl", "default_protocol", "defaultProtocol", "enabled"]);
			for (const key of Object.keys(body)) {
				if (!allowed.has(key)) return sendError(reply, 400, `unknown field "${key}"`);
			}
			const id = typeof body.id === "string" ? body.id.trim() : "";
			if (!PROVIDER_ID_PATTERN.test(id)) return sendError(reply, 400, "id must be a lowercase slug (a-z, 0-9, -)");
			if (BUILTIN_PROVIDER_IDS.has(id)) return sendError(reply, 400, `"${id}" is a built-in provider`);
			if (getProvider(deps.db, id) !== null) return sendError(reply, 400, `provider "${id}" already exists`);
			const baseUrl = parseBaseUrl(body.base_url ?? body.baseUrl);
			if (baseUrl === undefined) return sendError(reply, 400, "base_url must be an http(s) URL");
			if (baseUrl === null) return sendError(reply, 400, "base_url is required");
			const protocol = parseProtocol(body.default_protocol ?? body.defaultProtocol ?? "openai-chat");
			if (protocol === undefined) return sendError(reply, 400, "default_protocol must be one of openai-chat, openai-responses, anthropic, gemini");
			const label = body.label;
			if (label !== undefined && (typeof label !== "string" || label.length > 200)) {
				return sendError(reply, 400, "label must be a string of at most 200 characters");
			}
			const enabled = body.enabled ?? true;
			if (typeof enabled !== "boolean") return sendError(reply, 400, "enabled must be a boolean");
			upsertProvider(deps.db, { id, label: label ?? "", enabled }, now());
			updateProviderConfig(deps.db, id, { baseUrl, defaultProtocol: protocol }, now());
			const created = getProvider(deps.db, id);
			if (created === null) return sendError(reply, 500, "provider create failed");
			const at = now();
			return reply.code(201).send({ provider: providerView(deps.db, created, aliasesByProvider(deps.db), at) });
		});

		app.post<{ Params: { id: string } }>("/api/providers/:id/models/sync", async (request, reply) => {
			const record = getProvider(deps.db, request.params.id);
			if (record === null) return sendError(reply, 404, "provider not found");
			const account = listAccountsByProvider(deps.db, record.id).find((candidate) => candidate.enabled);
			if (account === undefined) return sendError(reply, 400, "enable an account before syncing models");
			const executor = deps.executors.get(record.id);
			if (executor === undefined) return sendError(reply, 404, `provider not configured: ${record.id}`);
			let discovered;
			try {
				const signal = AbortSignal.timeout(30_000);
				discovered = await executor.listModels({
					account,
					credential: credentialFor({ db: deps.db, secrets: deps.secrets, fetch: deps.oauthFetch, now }, account, signal),
					signal,
				});
			} catch (error) {
				return reply.code(502).send({
					error: {
						code: "UPSTREAM_ERROR",
						message: error instanceof Error ? error.message : "Couldn't fetch models",
					},
				});
			}
			syncProviderModels(deps.db, record.id, discovered, now());
			return { provider: providerView(deps.db, record, aliasesByProvider(deps.db), now()) };
		});

		app.patch<{ Params: { id: string } }>("/api/providers/:id/models", async (request, reply) => {
			const record = getProvider(deps.db, request.params.id);
			if (record === null) return sendError(reply, 404, "provider not found");
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const allowed = new Set(["model", "models", "enabled"]);
			for (const key of Object.keys(body)) {
				if (!allowed.has(key)) return sendError(reply, 400, `unknown field "${key}"`);
			}
			if (typeof body.enabled !== "boolean") return sendError(reply, 400, "enabled must be a boolean");
			if ((body.model === undefined) === (body.models === undefined)) {
				return sendError(reply, 400, "send either model or models");
			}
			if (body.models !== undefined) {
				const list = body.models;
				if (!Array.isArray(list) || list.length === 0 || !list.every((m) => typeof m === "string" && m.trim() !== "")) {
					return sendError(reply, 400, "models must be a non-empty array of model ids");
				}
				const ids = (list as string[]).map((m) => modelId(m));
				if (setProviderModelsEnabled(deps.db, record.id, ids, body.enabled, now()) === 0) {
					return sendError(reply, 404, "no matching models; sync models first");
				}
			} else {
				if (typeof body.model !== "string" || body.model.trim() === "") return sendError(reply, 400, "model is required");
				if (!setProviderModelEnabled(deps.db, record.id, modelId(body.model), body.enabled, now())) {
					return sendError(reply, 404, "model not found; sync models first");
				}
			}
			return { provider: providerView(deps.db, record, aliasesByProvider(deps.db), now()) };
		});

		app.patch<{ Params: { id: string } }>("/api/providers/:id", async (request, reply) => {
			const record = getProvider(deps.db, request.params.id);
			if (record === null) return sendError(reply, 404, "provider not found");
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const allowed = new Set(["enabled", "label", "base_url", "baseUrl", "default_protocol", "defaultProtocol", "strategy", "maxConcurrent"]);
			for (const key of Object.keys(body)) {
				if (!allowed.has(key)) return sendError(reply, 400, `unknown field "${key}"`);
			}
			if (body.maxConcurrent !== undefined && !isConcurrencyLimit(body.maxConcurrent)) {
				return sendError(reply, 400, "maxConcurrent must be a whole number of requests per key, 0 for unlimited");
			}
			let label = record.label;
			if (body.label !== undefined) {
				if (typeof body.label !== "string" || body.label.length > 200) {
					return sendError(reply, 400, "label must be a string of at most 200 characters");
				}
				label = body.label;
			}
			let enabled = record.enabled;
			if (body.enabled !== undefined) {
				if (typeof body.enabled !== "boolean") return sendError(reply, 400, "enabled must be a boolean");
				enabled = body.enabled;
			}
			if (body.enabled !== undefined || body.label !== undefined) {
				upsertProvider(deps.db, { id: record.id, label, enabled }, now());
			}
			const configPatch: { baseUrl?: string | null; defaultProtocol?: Protocol | null } = {};
			if (body.base_url !== undefined || body.baseUrl !== undefined) {
				const baseUrl = parseBaseUrl(body.base_url ?? body.baseUrl);
				if (baseUrl === undefined) return sendError(reply, 400, "base_url must be an http(s) URL or null");
				configPatch.baseUrl = baseUrl;
			}
			if (body.default_protocol !== undefined || body.defaultProtocol !== undefined) {
				const protocol = parseProtocol(body.default_protocol ?? body.defaultProtocol);
				if (protocol === undefined) {
					return sendError(reply, 400, "default_protocol must be one of openai-chat, openai-responses, anthropic, gemini, or null");
				}
				configPatch.defaultProtocol = protocol;
			}
			if (Object.keys(configPatch).length > 0) {
				updateProviderConfig(deps.db, record.id, configPatch, now());
			}
			if (body.strategy !== undefined) {
				if (body.strategy === null) {
					deps.db.prepare("DELETE FROM settings WHERE key = ?").run(`${STRATEGY_PREFIX}${record.id}`);
				} else if (typeof body.strategy === "string" && STRATEGY_NAMES.has(body.strategy)) {
					putSetting(deps.db, `${STRATEGY_PREFIX}${record.id}`, body.strategy, now());
				} else {
					return sendError(reply, 400, `strategy must be one of ${STRATEGIES.map((s) => s.name).join(", ")}, or null`);
				}
			}
			if (body.maxConcurrent !== undefined) {
				putSetting(deps.db, `${MAX_CONCURRENT_PREFIX}${record.id}`, body.maxConcurrent, now());
			}
			const at = now();
			const updated = getProvider(deps.db, record.id);
			if (updated === null) return sendError(reply, 404, "provider not found");
			return { provider: providerView(deps.db, updated, aliasesByProvider(deps.db), at) };
		});

		app.delete<{ Params: { id: string } }>("/api/providers/:id", async (request, reply) => {
			const record = getProvider(deps.db, request.params.id);
			if (record === null) return sendError(reply, 404, "provider not found");
			if (BUILTIN_PROVIDER_IDS.has(record.id)) {
				return sendError(reply, 400, `"${record.id}" is a built-in provider and cannot be deleted`);
			}
			deleteProvider(deps.db, record.id);
			deps.db.prepare("DELETE FROM settings WHERE key = ?").run(`provider_config.${record.id}`);
			deps.db.prepare("DELETE FROM settings WHERE key = ?").run(`${STRATEGY_PREFIX}${record.id}`);
			deps.db.prepare("DELETE FROM settings WHERE key = ?").run(`${MAX_CONCURRENT_PREFIX}${record.id}`);
			const aliasRows = deps.db
				.prepare("SELECT key FROM settings WHERE key LIKE ?")
				.all(`${PROVIDER_ALIAS_PREFIX}%`) as Array<{ key: string }>;
			for (const row of aliasRows) {
				const value = getSetting<unknown>(deps.db, row.key);
				if (value === record.id) deps.db.prepare("DELETE FROM settings WHERE key = ?").run(row.key);
			}
			return { deleted: true };
		});
	};
}
