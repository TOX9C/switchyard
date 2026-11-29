// Accounts admin API: list with masked credentials and bench state, create
// API-key accounts, patch/delete, and clear account- or model-level benches.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { createAccount } from "../domain/account.ts";
import type { Account } from "../domain/account.ts";
import { accountId, modelId } from "../domain/ids.ts";
import { createAccountState } from "../domain/state.ts";
import type { AccountState, ModelState } from "../domain/state.ts";
import { deleteAccount, getAccount, listAccountModels, listAccountsByProvider, loadAccountState, saveAccountState, setAccountModelEnabled, syncAccountModels, upsertAccount } from "../storage/accounts.ts";
import { getProvider, upsertProvider } from "../storage/providers.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { credentialFor } from "../credentials/store.ts";
import type { PipelineDeps } from "../pipeline/deps.ts";

export type AccountRoutesDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	executors: PipelineDeps["executors"];
	oauthFetch?: PipelineDeps["oauthFetch"];
	now?: () => number;
};

const OAUTH_PROVIDERS: ReadonlySet<string> = new Set(["antigravity", "claude-code"]);
const BUILTIN_API_KEY_PROVIDERS: ReadonlySet<string> = new Set(["nvidia", "opencode-go", "opencode-zen"]);
const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

function sendError(reply: FastifyReply, status: number, message: string) {
	return reply.code(status).send({ error: { code: status === 404 ? "NOT_FOUND" : "INVALID_REQUEST", message } });
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function maskSecretTail(value: string): string {
	return value.length <= 4 ? "…" : `…${value.slice(-4)}`;
}

// Display-only view of the sealed credential. Never returns key material or
// tokens — API keys collapse to a masked tail, OAuth to profile metadata.
export type CredentialView =
	| { kind: "api-key"; keyTail: string }
	| { kind: "oauth"; email: string | null; expiresAt: number | null }
	| { kind: "unknown" };

export function credentialView(secrets: SecretBox, account: Account): CredentialView {
	try {
		const data: unknown = JSON.parse(secrets.open(account.secret));
		if (!isRecord(data)) return { kind: "unknown" };
		if (data.kind === "api-key" && typeof data.key === "string" && data.key !== "") {
			return { kind: "api-key", keyTail: maskSecretTail(data.key) };
		}
		if (data.kind === "oauth" && typeof data.accessToken === "string" && data.accessToken !== "") {
			const meta = isRecord(data.meta) ? data.meta : {};
			const email = typeof meta.email === "string" && meta.email !== "" ? meta.email : null;
			return {
				kind: "oauth",
				email,
				expiresAt: typeof data.expiresAt === "number" ? data.expiresAt : null,
			};
		}
		return { kind: "unknown" };
	} catch {
		return { kind: "unknown" };
	}
}

// OAuth meta.email for matching re-logins; null for api-key or unreadable
// credentials.
export function oauthEmail(secrets: SecretBox, account: Account): string | null {
	try {
		const data: unknown = JSON.parse(secrets.open(account.secret));
		if (!isRecord(data) || data.kind !== "oauth" || !isRecord(data.meta)) return null;
		const email = data.meta.email;
		return typeof email === "string" && email !== "" ? email.toLowerCase() : null;
	} catch {
		return null;
	}
}

export type ModelBenchView = {
	model: string;
	reason: string | null;
	until: number | null;
	active: boolean;
	lastError: { status: number | null; summary: string } | null;
};

export type AccountBenchView = {
	reason: string | null;
	until: number;
	active: boolean;
};

export type AccountView = {
	id: string;
	provider: string;
	label: string;
	priority: number;
	enabled: boolean;
	credential: CredentialView;
	bench: AccountBenchView | null;
	models: ModelBenchView[];
	availableModels: Array<{ model: string; enabled: boolean }>;
	lastUsedAt: number | null;
};

function modelBenchView(model: string, state: ModelState, now: number): ModelBenchView {
	return {
		model,
		reason: state.reason,
		until: state.retryAfter,
		active: state.retryAfter !== null && state.retryAfter > now,
		lastError: state.lastError,
	};
}

export function accountView(
	deps: { db: DatabaseSync; secrets: SecretBox; now: number },
	account: Account,
	state: AccountState,
	lastUsedAt: number | null,
): AccountView {
	const bench =
		state.accountRetryAfter === null
			? null
			: {
					reason: state.accountReason ?? "account",
					until: state.accountRetryAfter,
					active: state.accountRetryAfter > deps.now,
				};
	const models = [...state.models.entries()]
		.map(([model, modelState]) => modelBenchView(model, modelState, deps.now))
		.sort((a, b) => a.model.localeCompare(b.model));
	return {
		id: account.id,
		provider: account.provider,
		label: account.label,
		priority: account.priority,
		enabled: account.enabled,
		credential: credentialView(deps.secrets, account),
		bench,
		models,
		availableModels: listAccountModels(deps.db, account.id),
		lastUsedAt,
	};
}

function lastUsedMap(db: DatabaseSync): Map<string, number> {
	const rows = db
		.prepare("SELECT account_id, MAX(started_at) AS last_used_at FROM call_attempts GROUP BY account_id")
		.all() as Array<{ account_id: string; last_used_at: number | null }>;
	const map = new Map<string, number>();
	for (const row of rows) {
		if (row.last_used_at !== null) map.set(row.account_id, Number(row.last_used_at));
	}
	return map;
}

function single(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function bodyObject(body: unknown): Record<string, unknown> | null {
	return isRecord(body) ? body : null;
}

function slugify(value: string): string {
	const slug = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);
	return slug === "" ? "account" : slug;
}

function uniqueAccountId(db: DatabaseSync, provider: string, label: string): string {
	const base = `${provider}--${slugify(label)}--key`;
	for (let i = 0; i < 100; i++) {
		const id = i === 0 ? base : `${base}-${i + 1}`;
		if (getAccount(db, id) === null) return id;
	}
	throw new Error("could not allocate an account id");
}

export function accountRoutes(deps: AccountRoutesDeps) {
	const now = deps.now ?? (() => Date.now());
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/accounts", async (request: FastifyRequest, reply: FastifyReply) => {
			const query = request.query;
			const provider = isRecord(query) ? single(query.provider) : undefined;
			if (provider !== undefined && provider.trim() === "") {
				return sendError(reply, 400, "provider must be a non-empty string");
			}
			const ids =
				provider === undefined
					? (deps.db
							.prepare("SELECT id FROM accounts ORDER BY provider_id, priority, id")
							.all() as Array<{ id: string }>)
							.map((row) => row.id)
					: listAccountsByProvider(deps.db, provider).map((account) => account.id);
			const resolved = ids
				.map((id) => getAccount(deps.db, id))
				.filter((account): account is Account => account !== null);
			const lastUsed = lastUsedMap(deps.db);
			const at = now();
			return {
				accounts: resolved.map((account) =>
					accountView({ db: deps.db, secrets: deps.secrets, now: at }, account, loadAccountState(deps.db, account.id), lastUsed.get(account.id) ?? null),
				),
			};
		});

		app.post("/api/accounts", async (request: FastifyRequest, reply: FastifyReply) => {
			const body = bodyObject(request.body);
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const allowed = new Set(["provider", "apiKey", "api_key", "label", "priority", "enabled"]);
			for (const key of Object.keys(body)) {
				if (!allowed.has(key)) return sendError(reply, 400, `unknown field "${key}"`);
			}
			const provider = single(body.provider);
			const apiKey = single(body.apiKey) ?? single(body.api_key);
			const label = single(body.label);
			if (provider === undefined || provider.trim() === "") return sendError(reply, 400, "provider is required");
			if (apiKey === undefined || apiKey.trim() === "") return sendError(reply, 400, "apiKey is required");
			if (apiKey.length > 4096) return sendError(reply, 400, "apiKey is too long");
			if (OAUTH_PROVIDERS.has(provider)) {
				return sendError(reply, 400, `${provider} uses OAuth sign-in; use /api/oauth/${provider}/start`);
			}
			if (!PROVIDER_ID_PATTERN.test(provider)) return sendError(reply, 400, "provider id is invalid");
			// Flat priority default (migration 006): new accounts join the
			// shared tier unless the caller overrides.
			let priority = 1;
			if (body.priority !== undefined) {
				if (typeof body.priority !== "number" || !Number.isFinite(body.priority)) {
					return sendError(reply, 400, "priority must be a finite number");
				}
				priority = body.priority;
			}
			let enabled = true;
			if (body.enabled !== undefined) {
				if (typeof body.enabled !== "boolean") return sendError(reply, 400, "enabled must be a boolean");
				enabled = body.enabled;
			}
			if (label !== undefined && label.trim() === "") return sendError(reply, 400, "label must be a non-empty string");
			if (getProvider(deps.db, provider) === null) {
				if (!BUILTIN_API_KEY_PROVIDERS.has(provider)) {
					return sendError(reply, 404, `unknown provider: ${provider}`);
				}
				upsertProvider(deps.db, { id: provider });
			}
			const name = label ?? `key …${apiKey.slice(-4)}`;
			const id = uniqueAccountId(deps.db, provider, name);
			const credential = JSON.stringify({ kind: "api-key", key: apiKey });
			const account = upsertAccount(
				deps.db,
				createAccount({ id, provider, label: name, priority, enabled, secret: deps.secrets.seal(credential) }),
				now(),
			);
			const at = now();
			return reply.code(201).send({
				account: accountView(
					{ db: deps.db, secrets: deps.secrets, now: at },
					account,
					loadAccountState(deps.db, account.id),
					null,
				),
			});
		});

		app.patch<{ Params: { id: string } }>("/api/accounts/:id", async (request, reply) => {
			const account = getAccount(deps.db, accountId(request.params.id));
			if (account === null) return sendError(reply, 404, "account not found");
			const body = bodyObject(request.body);
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const allowed = new Set(["label", "priority", "enabled"]);
			for (const key of Object.keys(body)) {
				if (!allowed.has(key)) return sendError(reply, 400, `unknown field "${key}"`);
			}
			let label = account.label;
			if (body.label !== undefined) {
				if (typeof body.label !== "string" || body.label.trim() === "") {
					return sendError(reply, 400, "label must be a non-empty string");
				}
				label = body.label;
			}
			let priority = account.priority;
			if (body.priority !== undefined) {
				if (typeof body.priority !== "number" || !Number.isFinite(body.priority)) {
					return sendError(reply, 400, "priority must be a finite number");
				}
				priority = body.priority;
			}
			let enabled = account.enabled;
			if (body.enabled !== undefined) {
				if (typeof body.enabled !== "boolean") return sendError(reply, 400, "enabled must be a boolean");
				enabled = body.enabled;
			}
			const updated = upsertAccount(
				deps.db,
				createAccount({ ...account, label, priority, enabled }),
				now(),
			);
			const at = now();
			return {
				account: accountView(
					{ db: deps.db, secrets: deps.secrets, now: at },
					updated,
					loadAccountState(deps.db, updated.id),
					lastUsedMap(deps.db).get(updated.id) ?? null,
				),
			};
		});

		app.delete<{ Params: { id: string } }>("/api/accounts/:id", async (request, reply) => {
			if (getAccount(deps.db, accountId(request.params.id)) === null) {
				return sendError(reply, 404, "account not found");
			}
			deleteAccount(deps.db, request.params.id);
			return { deleted: true };
		});

		app.post<{ Params: { id: string } }>("/api/accounts/:id/clear", async (request, reply) => {
			const account = getAccount(deps.db, accountId(request.params.id));
			if (account === null) return sendError(reply, 404, "account not found");
			saveAccountState(deps.db, account.id, createAccountState(), now());
			return { cleared: true };
		});

		app.post<{ Params: { id: string } }>("/api/accounts/:id/models/sync", async (request, reply) => {
			const account = getAccount(deps.db, accountId(request.params.id));
			if (account === null) return sendError(reply, 404, "account not found");
			const executor = deps.executors.get(account.provider);
			if (executor === undefined) return sendError(reply, 404, `provider not configured: ${account.provider}`);
			let discovered;
			try {
				discovered = await executor.listModels({
					account,
					credential: credentialFor({ db: deps.db, secrets: deps.secrets, fetch: deps.oauthFetch, now }, account),
					signal: AbortSignal.timeout(30_000),
				});
			} catch (error) {
				return reply.code(502).send({
					error: {
						code: "UPSTREAM_ERROR",
						message: error instanceof Error ? error.message : "Couldn't fetch models",
					},
				});
			}
			syncAccountModels(deps.db, account.id, discovered, now());
			return {
				account: accountView(
					{ db: deps.db, secrets: deps.secrets, now: now() },
					account,
					loadAccountState(deps.db, account.id),
					lastUsedMap(deps.db).get(account.id) ?? null,
				),
			};
		});

		app.patch<{ Params: { id: string } }>("/api/accounts/:id/models", async (request, reply) => {
			const account = getAccount(deps.db, accountId(request.params.id));
			if (account === null) return sendError(reply, 404, "account not found");
			const body = bodyObject(request.body);
			if (body === null) return sendError(reply, 400, "body must be a JSON object");
			const allowed = new Set(["model", "enabled"]);
			for (const key of Object.keys(body)) {
				if (!allowed.has(key)) return sendError(reply, 400, `unknown field "${key}"`);
			}
			const model = single(body.model);
			if (model === undefined || model.trim() === "") return sendError(reply, 400, "model is required");
			if (typeof body.enabled !== "boolean") return sendError(reply, 400, "enabled must be a boolean");
			if (!setAccountModelEnabled(deps.db, account.id, modelId(model), body.enabled, now())) {
				return sendError(reply, 404, "model not found; sync models first");
			}
			return {
				account: accountView(
					{ db: deps.db, secrets: deps.secrets, now: now() },
					account,
					loadAccountState(deps.db, account.id),
					lastUsedMap(deps.db).get(account.id) ?? null,
				),
			};
		});

		app.post<{ Params: { id: string } }>("/api/accounts/:id/models/clear", async (request, reply) => {
			const account = getAccount(deps.db, accountId(request.params.id));
			if (account === null) return sendError(reply, 404, "account not found");
			const query = request.query;
			const model = isRecord(query) ? single(query.model) : undefined;
			if (model === undefined || model.trim() === "") {
				return sendError(reply, 400, "model query parameter is required");
			}
			const state = loadAccountState(deps.db, account.id);
			const target = modelId(model);
			const cleared = state.models.has(target);
			if (cleared) {
				const models = new Map(state.models);
				models.delete(target);
				saveAccountState(
					deps.db,
					account.id,
					createAccountState({
						accountRetryAfter: state.accountRetryAfter,
						accountReason: state.accountReason,
						models,
					}),
					now(),
				);
			}
			return { cleared };
		});
	};
}

export { OAUTH_PROVIDERS, BUILTIN_API_KEY_PROVIDERS, PROVIDER_ID_PATTERN };
