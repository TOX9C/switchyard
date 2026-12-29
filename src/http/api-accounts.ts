// Accounts admin API: list with masked credentials and bench state, create
// API-key accounts, patch/delete, and clear account- or model-level benches.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { accountChecks, type AccountCheck, type CheckDeps } from "./account-checks.ts";
import { clientDisconnectSignal } from "./server.ts";
import { createAccount } from "../domain/account.ts";
import type { Account } from "../domain/account.ts";
import { accountId, modelId } from "../domain/ids.ts";
import { createAccountState } from "../domain/state.ts";
import type { AccountState, ModelState } from "../domain/state.ts";
import { clearAllAccountStates, deleteAccount, getAccount, listAccountsWithState, loadAccountState, saveAccountState, updateAccountMetadata, upsertAccount } from "../storage/accounts.ts";
import { getProvider, upsertProvider } from "../storage/providers.ts";
import type { SecretBox } from "../storage/secrets.ts";
import { CODEX_REFRESH_OWNER_KEY, SWITCHYARD_REFRESH_OWNER } from "../credentials/ownership.ts";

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
	| { kind: "oauth"; email: string | null; expiresAt: number | null; requiresReauth?: boolean }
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
			const requiresReauth = account.provider === "codex" &&
				typeof data.refreshToken === "string" && data.refreshToken !== "" &&
				meta[CODEX_REFRESH_OWNER_KEY] !== SWITCHYARD_REFRESH_OWNER;
			return {
				kind: "oauth",
				email,
				expiresAt: typeof data.expiresAt === "number" ? data.expiresAt : null,
				...(requiresReauth ? { requiresReauth: true } : {}),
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
	check?: AccountCheck;
	id: string;
	provider: string;
	label: string;
	priority: number;
	enabled: boolean;
	credential: CredentialView;
	bench: AccountBenchView | null;
	models: ModelBenchView[];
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

export function accountRoutes(deps: CheckDeps) {
	const checks = accountChecks(deps);
	const now = deps.now ?? (() => Date.now());
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/accounts", async (request: FastifyRequest, reply: FastifyReply) => {
			const query = request.query;
			const provider = isRecord(query) ? single(query.provider) : undefined;
			if (provider !== undefined && provider.trim() === "") {
				return sendError(reply, 400, "provider must be a non-empty string");
			}
			const resolved = listAccountsWithState(deps.db, provider);
			const lastUsed = lastUsedMap(deps.db);
			const at = now();
			return {
				accounts: resolved.map(({ account, state }) => ({
					...accountView({ db: deps.db, secrets: deps.secrets, now: at }, account, state, lastUsed.get(account.id) ?? null),
					check: checks.latest(account),
				})),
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
			const updated = updateAccountMetadata(deps.db, account.id, { label, priority, enabled }, now());
			if (updated === null) return sendError(reply, 404, "account not found");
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
			checks.forget(request.params.id);
			return { deleted: true };
		});

		app.post<{ Params: { id: string } }>("/api/accounts/:id/test", async (request, reply) => {
			const account = getAccount(deps.db, accountId(request.params.id));
			if (!account) return sendError(reply, 404, "Account not found");
			const provider = getProvider(deps.db, account.provider);
			if (!account.enabled || !provider?.enabled) return sendError(reply, 409, "Enable this provider and account to test it.");
			const check = await checks.test(account, provider.configRevision, clientDisconnectSignal(reply));
			if (!check) return sendError(reply, 409, "Account changed during the test. Try again.");
			return { check };
		});

		app.post("/api/accounts/clear", async () => {
			clearAllAccountStates(deps.db);
			return { cleared: true };
		});

		app.post<{ Params: { id: string } }>("/api/accounts/:id/clear", async (request, reply) => {
			const account = getAccount(deps.db, accountId(request.params.id));
			if (account === null) return sendError(reply, 404, "account not found");
			saveAccountState(deps.db, account.id, createAccountState(), now());
			return { cleared: true };
		});

		app.post<{ Params: { id: string } }>("/api/accounts/:id/models/clear", async (request, reply) => {
			const account = getAccount(deps.db, accountId(request.params.id));
			if (account === null) return sendError(reply, 404, "account not found");
			const query = request.query;
			const model = isRecord(query) ? single(query.model) : undefined;
			if (model === undefined || model.trim() === "") {
				return sendError(reply, 400, "model query parameter is required");
			}
			const cleared = deps.db.prepare("DELETE FROM account_model_state WHERE account_id = ? AND model = ?")
				.run(account.id, modelId(model)).changes > 0;
			return { cleared };
		});
	};
}

export { OAUTH_PROVIDERS, BUILTIN_API_KEY_PROVIDERS, PROVIDER_ID_PATTERN };
