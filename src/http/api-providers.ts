// Providers admin API: list with aliases, endpoint config, account health
// counts and effective routing strategy; patch, create custom
// OpenAI-compatible providers, and delete custom providers.
import { parseProviderBaseUrl } from "../net/trusted-url.ts";
import { withTransaction } from "../storage/db.ts";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { Protocol } from "../protocols/types.ts";
import { modelId } from "../domain/ids.ts";
import { signInFlow } from "../oauth/flows.ts";
import { OAuthTokenError } from "../oauth/http.ts";
import { ModelListingHttpError } from "../providers/types.ts";
import { credentialFor } from "../credentials/store.ts";
import { defaultStrategyFor, isConcurrencyLimit, MAX_CONCURRENT_PREFIX, maxConcurrent, routingStrategy, type PipelineDeps } from "../pipeline/deps.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { firstEnabledAccount } from "../storage/accounts.ts";
import { deleteProvider, getProvider, listProviderModels, listProviders, setProviderModelEnabled, setProviderModelsEnabled, syncProviderModels, updateProviderConfig, upsertProvider, type ProviderRecord } from "../storage/providers.ts";
import { deleteProviderEgress, getProviderEgressRoute, getProviderEgressView, parseProviderEgressPatch, saveProviderEgress, type ProviderEgressPatch, type ProviderEgressView } from "../storage/egress.ts";
import { getSetting, putSetting } from "../storage/settings.ts";
import { isRecord } from "../pipeline/prepare.ts";
import { effectiveProviderConfig, KNOWN_PROTOCOLS } from "../providers/config.ts";
import { STRATEGIES, STRATEGY_NAMES } from "../routing/strategies.ts";
import { CATALOG_PROVIDER_IDS } from "../providers/catalog-entries.ts";
import { mediaCapabilities } from "../providers/media.ts";
import type { EgressSettings } from "./api-egress.ts";
import { clientDisconnectSignal } from "./server.ts";

export type ProviderRoutesDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	executors: PipelineDeps["executors"];
	oauthFetch?: PipelineDeps["oauthFetch"];
	oauthFetchFor?: PipelineDeps["oauthFetchFor"];
	egress?: Pick<EgressSettings, "providerView" | "setProvider" | "deleteProvider">;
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

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PROVIDER_ALIAS_PREFIX = "provider_alias.";
const STRATEGY_PREFIX = "routing.strategy.";

function modelListingError(error: unknown): string {
	const status = error instanceof ModelListingHttpError || error instanceof OAuthTokenError ? error.status :
		error instanceof Error ? /\bHTTP ([45]\d\d)\b/.exec(error.message)?.[1] : undefined;
	return status === undefined ? "Couldn't fetch models" : `Model discovery failed (HTTP ${status})`;
}

function sendError(reply: FastifyReply, status: number, message: string) {
	return reply.code(status).send({ error: { code: status === 404 ? "NOT_FOUND" : "INVALID_REQUEST", message } });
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

type AccountCounts = { total: number; enabled: number; benched: number; broken: number };

function accountCounts(db: DatabaseSync, now: number): Map<string, AccountCounts> {
	const rows = db.prepare(`
		SELECT a.provider_id, COUNT(*) AS total, SUM(a.enabled) AS enabled,
			COUNT(*) FILTER (WHERE s.account_retry_after > ?) AS benched,
			COUNT(*) FILTER (WHERE s.account_retry_after > ? AND s.account_reason IN ('unauthorized','payment_required')) AS broken
		FROM accounts a LEFT JOIN account_state s ON s.account_id = a.id GROUP BY a.provider_id
	`).all(now, now) as (AccountCounts & { provider_id: string })[];
	return new Map(rows.map(({ provider_id, ...counts }) => [provider_id, counts]));
}

function providerView(
	deps: Pick<ProviderRoutesDeps, "db" | "secrets" | "egress">,
	record: ProviderRecord,
	aliases: Map<string, string[]>,
	now: number,
	counts = accountCounts(deps.db, now),
) {
	const config = effectiveProviderConfig(deps.db, record);
	const egress: ProviderEgressView = deps.egress !== undefined
		? deps.egress.providerView(record.id)
		: getProviderEgressView(deps.db, deps.secrets, record.id);
	return {
		id: record.id,
		label: record.label,
		enabled: record.enabled,
		custom: !BUILTIN_PROVIDER_IDS.has(record.id),
		oauthCapable: signInFlow(record.id) !== null,
		aliases: aliases.get(record.id) ?? [],
		baseUrl: config.baseUrl,
		defaultProtocol: config.defaultProtocol,
		strategy: routingStrategy(deps.db, record.id) || defaultStrategyFor(record.id),
		maxConcurrent: maxConcurrent(deps.db, record.id),
		egress,
		availableModels: listProviderModels(deps.db, record.id).map((entry) => {
			const capabilities = mediaCapabilities(record.id, entry.model);
			return capabilities.length === 0 ? entry : { ...entry, capabilities };
		}),
		accounts: counts.get(record.id) ?? { total: 0, enabled: 0, benched: 0, broken: 0 },
	};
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
			const connected = accountCounts(deps.db, at);
			return {
				providers: listProviders(deps.db)
					.filter((record) => connected.has(record.id))
					.map((record) => providerView(deps, record, aliases, at, connected)),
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
			const baseUrl = parseProviderBaseUrl(body.base_url ?? body.baseUrl);
			if (baseUrl === undefined) return sendError(reply, 400, "base_url must be an HTTPS URL or local HTTP URL without credentials, query or fragment");
			const protocol = parseProtocol(body.default_protocol ?? body.defaultProtocol ?? "openai-chat");
			if (protocol === undefined) return sendError(reply, 400, "default_protocol must be one of openai-chat, openai-responses, anthropic, gemini");
			const label = body.label;
			if (label !== undefined && (typeof label !== "string" || label.length > 200)) {
				return sendError(reply, 400, "label must be a string of at most 200 characters");
			}
			const enabled = body.enabled ?? true;
			if (typeof enabled !== "boolean") return sendError(reply, 400, "enabled must be a boolean");
			withTransaction(deps.db, () => {
				const at = now();
				upsertProvider(deps.db, { id, label: label ?? "", enabled }, at);
				updateProviderConfig(deps.db, id, { baseUrl, defaultProtocol: protocol }, at);
			});
			const created = getProvider(deps.db, id);
			if (created === null) return sendError(reply, 500, "provider create failed");
			const at = now();
			return reply.code(201).send({ provider: providerView(deps, created, aliasesByProvider(deps.db), at) });
		});

		app.post<{ Params: { id: string } }>("/api/providers/:id/models/sync", async (request, reply) => {
			const record = getProvider(deps.db, request.params.id);
			if (record === null) return sendError(reply, 404, "provider not found");
			const account = firstEnabledAccount(deps.db, record.id);
			if (account === null) return sendError(reply, 400, "enable an account before syncing models");
			const executor = deps.executors.get(record.id);
			if (executor === undefined) return sendError(reply, 404, `provider not configured: ${record.id}`);
			const clientSignal = clientDisconnectSignal(reply);
			let secret = account.secret;
			let discovered;
			try {
				const signal = AbortSignal.any([clientSignal, AbortSignal.timeout(30_000)]);
				signal.throwIfAborted();
				const load = credentialFor({
					db: deps.db, secrets: deps.secrets, fetch: deps.oauthFetch ?? deps.oauthFetchFor?.(record.id), now,
					onVersion: (version) => { secret = version; },
				}, account, signal);
				const checkSource = () => {
					const current = firstEnabledAccount(deps.db, record.id);
					if (current?.id !== account.id || current.secret !== secret ||
						getProvider(deps.db, record.id)?.configRevision !== record.configRevision) {
						throw new Error("Model discovery source changed");
					}
				};
				const credential = async (reason?: "unauthorized") => {
					checkSource();
					const value = await load(reason);
					signal.throwIfAborted();
					checkSource();
					return value;
				};
				const models = await executor.listModels({ account, credential, signal });
				discovered = models.map(model => typeof model === "string" ? model : model.id);
				signal.throwIfAborted();
			} catch (error) {
				if (clientSignal.aborted) return;
				return reply.code(502).send({
					error: {
						code: "UPSTREAM_ERROR",
						message: modelListingError(error),
					},
				});
			}
			const synced = syncProviderModels(deps.db, record.id, discovered, now(), record.configRevision, { id: account.id, secret });
			const current = getProvider(deps.db, record.id);
			if (current === null) return sendError(reply, 404, "provider not found");
			if (synced === null || current.configRevision !== record.configRevision) {
				return reply.code(409).send({ error: { code: "CONFIG_CHANGED", message: "Provider configuration or account changed during Sync. Try again." } });
			}
			return { provider: providerView(deps, current, aliasesByProvider(deps.db), now()) };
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
			return { provider: providerView(deps, record, aliasesByProvider(deps.db), now()) };
		});

		app.patch<{ Params: { id: string } }>("/api/providers/:id", async (request, reply) => {
			const record = getProvider(deps.db, request.params.id);
			if (record === null) return sendError(reply, 404, "provider not found");
			const body = isRecord(request.body) ? request.body : null;
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const allowed = new Set(["enabled", "label", "base_url", "baseUrl", "default_protocol", "defaultProtocol", "strategy", "maxConcurrent", "egress"]);
			for (const key of Object.keys(body)) {
				if (!allowed.has(key)) return sendError(reply, 400, `unknown field "${key}"`);
			}
			let egressPatch: ProviderEgressPatch | undefined;
			if (body.egress !== undefined) {
				const parsed = parseProviderEgressPatch(body.egress);
				if (typeof parsed === "string") return sendError(reply, 400, parsed);
				if (parsed.mode === "proxy" && parsed.proxyUrl === undefined) {
					const currentEgress = deps.egress !== undefined
						? deps.egress.providerView(record.id).mode
						: getProviderEgressRoute(deps.db, deps.secrets, record.id).kind;
					if (currentEgress !== "proxy") return sendError(reply, 400, "Proxy URL is required.");
				}
				egressPatch = parsed;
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
			const configPatch: { baseUrl?: string | null; defaultProtocol?: Protocol | null } = {};
			if (body.base_url !== undefined || body.baseUrl !== undefined) {
				const raw = body.base_url !== undefined ? body.base_url : body.baseUrl;
				const baseUrl = raw === null ? null : parseProviderBaseUrl(raw);
				if (baseUrl === undefined) return sendError(reply, 400, "base_url must be an HTTPS URL or local HTTP URL without credentials, query or fragment or null");
				configPatch.baseUrl = baseUrl;
			}
			if (body.default_protocol !== undefined || body.defaultProtocol !== undefined) {
				const protocol = parseProtocol(body.default_protocol !== undefined ? body.default_protocol : body.defaultProtocol);
				if (protocol === undefined) {
					return sendError(reply, 400, "default_protocol must be one of openai-chat, openai-responses, anthropic, gemini, or null");
				}
				configPatch.defaultProtocol = protocol;
			}
			const { strategy, maxConcurrent } = body;
			if (strategy !== undefined && strategy !== null && (typeof strategy !== "string" || !STRATEGY_NAMES.has(strategy))) {
				return sendError(reply, 400, `strategy must be one of ${STRATEGIES.map((s) => s.name).join(", ")}, or null`);
			}
			const at = now();
			withTransaction(deps.db, () => {
				if (body.enabled !== undefined || body.label !== undefined) {
					upsertProvider(deps.db, { id: record.id, label, enabled }, at);
				}
				if (Object.keys(configPatch).length > 0) updateProviderConfig(deps.db, record.id, configPatch, at);
				const key = STRATEGY_PREFIX + record.id;
				if (strategy === null) deps.db.prepare("DELETE FROM settings WHERE key = ?").run(key);
				else if (strategy !== undefined) putSetting(deps.db, key, strategy, at);
				if (maxConcurrent !== undefined) putSetting(deps.db, MAX_CONCURRENT_PREFIX + record.id, maxConcurrent, at);
			});
			if (egressPatch !== undefined) {
				const saved = deps.egress !== undefined
					? deps.egress.setProvider(record.id, egressPatch, at)
					: saveProviderEgress(deps.db, deps.secrets, record.id, egressPatch, at);
				if (typeof saved === "string") return sendError(reply, 400, saved);
			}
			const updated = getProvider(deps.db, record.id);
			if (updated === null) return sendError(reply, 404, "provider not found");
			return { provider: providerView(deps, updated, aliasesByProvider(deps.db), at) };
		});

		app.delete<{ Params: { id: string } }>("/api/providers/:id", async (request, reply) => {
			const record = getProvider(deps.db, request.params.id);
			if (record === null) return sendError(reply, 404, "provider not found");
			if (BUILTIN_PROVIDER_IDS.has(record.id)) {
				return sendError(reply, 400, `"${record.id}" is a built-in provider and cannot be deleted`);
			}
			deleteProvider(deps.db, record.id);
			if (deps.egress !== undefined) deps.egress.deleteProvider(record.id);
			else deleteProviderEgress(deps.db, record.id);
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
