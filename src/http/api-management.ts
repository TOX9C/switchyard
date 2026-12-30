// Read-only CLIProxyAPI-compatible management endpoints for external quota
// consumers such as T3 Code's pooled Usage Limit Sources.
//
// Two mount prefixes are exposed so T3 Code can switch views purely by Hub URL:
//   - /v0/management/*          -> per-account Codex view (default)
//   - /combined/v0/management/* -> one pooled account view
//   - /accounts/v0/management/* -> per-account alias with distinct short labels
//
// Only Codex OAuth subscription accounts and allowlisted ChatGPT usage reads
// are exposed; no credentials are returned and no arbitrary URLs are proxied.
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { Account } from "../domain/account.ts";
import { parseCredential } from "../credentials/store.ts";
import { parseCodexIdToken } from "../oauth/codex.ts";
import type { OAuthCredential } from "../oauth/flow.ts";
import type { QuotaSampler } from "../quota/sampler.ts";
import { latestQuotaSamples, type QuotaSample } from "../quota/store.ts";
import { clamp01, isFreshQuotaWindow, isRecord } from "../quota/types.ts";
import { getAccount, listAccountsByProvider, loadAccountState } from "../storage/accounts.ts";
import { getProvider, listProviderModels } from "../storage/providers.ts";
import type { SecretBox } from "../storage/secrets.ts";

const CODEX_PROVIDER = "codex";
const CODEX_POOL_PREFIX = "codex:codex:";
const CODEX_COMBINED_AUTH_INDEX = "codex--combined";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const CODEX_RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
// Reuse recent quota samples within a minute so repeated hub refreshes stay
// instant without double-polling OpenAI, and refresh on demand when older.
const SAMPLE_REFRESH_AGE_MS = 60_000;

const HOUR_S = 3_600;
const DAY_S = 24 * HOUR_S;
const WEEK_S = 7 * DAY_S;

export type ManagementApiDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	sampler?: Pick<QuotaSampler, "checkAccount">;
	managementKey?: string;
	now?: () => number;
};

type CodexOAuthAccount = {
	account: Account;
	credential: OAuthCredential;
	email: string | undefined;
	chatgptAccountId: string | undefined;
	planType: string | undefined;
	displayId: string;
};

type CodexUsageWindowPayload = {
	used_percent: number;
	reset_at: number | null;
	limit_window_seconds?: number;
};

function nonEmpty(value: string | null | undefined): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed === "" ? undefined : trimmed;
}

function bearerToken(request: FastifyRequest): string | null {
	const raw = Array.isArray(request.headers.authorization)
		? request.headers.authorization[0]
		: request.headers.authorization;
	if (typeof raw !== "string") return null;
	const match = /^bearer\s+(.+)$/i.exec(raw.trim());
	if (!match) return null;
	const token = match[1]!.trim();
	return token === "" ? null : token;
}

function tokensMatch(provided: string, expected: string): boolean {
	const a = Buffer.from(provided, "utf8");
	const b = Buffer.from(expected, "utf8");
	return a.length === b.length && timingSafeEqual(a, b);
}

function authorize(request: FastifyRequest, reply: FastifyReply, expectedKey: string | undefined): boolean {
	const token = bearerToken(request);
	if (token === null) {
		void reply.code(401).send({ error: "unauthorized" });
		return false;
	}
	const configured = nonEmpty(expectedKey);
	if (configured === undefined || !tokensMatch(token, configured)) {
		void reply.code(401).send({ error: "unauthorized" });
		return false;
	}
	return true;
}

function shortLabelFor(account: Account, email: string | undefined): string {
	const raw = nonEmpty(account.label) ?? email ?? account.id;
	const at = raw.indexOf("@");
	const base = at > 0 ? raw.slice(0, at).trim() : raw;
	return base === "" ? account.id : base;
}

function unsealCodexOAuth(account: Account, secrets: SecretBox): Omit<CodexOAuthAccount, "displayId"> | null {
	if (account.provider !== CODEX_PROVIDER) return null;
	let credential;
	try {
		credential = parseCredential(secrets.open(account.secret), account.id);
	} catch {
		return null;
	}
	if (credential.kind !== "oauth") return null;
	const claims = parseCodexIdToken(credential.meta.id_token ?? null);
	const email =
		nonEmpty(credential.meta.email) ??
		nonEmpty(claims?.email) ??
		(account.label.includes("@") ? nonEmpty(account.label) : undefined);
	const chatgptAccountId = nonEmpty(credential.meta.account_id) ?? nonEmpty(claims?.accountId);
	const planType = nonEmpty(credential.meta.plan_type) ?? nonEmpty(claims?.planType);
	return { account, credential, email, chatgptAccountId, planType };
}

function listCodexOAuthAccounts(db: DatabaseSync, secrets: SecretBox): CodexOAuthAccount[] {
	if (!getProvider(db, CODEX_PROVIDER)?.enabled) return [];
	const raw: Array<Omit<CodexOAuthAccount, "displayId">> = [];
	for (const account of listAccountsByProvider(db, CODEX_PROVIDER)) {
		const entry = unsealCodexOAuth(account, secrets);
		if (entry !== null) raw.push(entry);
	}
	const seen = new Map<string, number>();
	return raw.map((entry) => {
		const base = shortLabelFor(entry.account, entry.email);
		const key = base.toLowerCase();
		const count = (seen.get(key) ?? 0) + 1;
		seen.set(key, count);
		const displayId = count === 1 ? base : `${base} #${count}`;
		return { ...entry, displayId };
	});
}

function windowSecondsFromPool(pool: string): number | undefined {
	if (!pool.startsWith(CODEX_POOL_PREFIX)) return undefined;
	const period = pool.slice(CODEX_POOL_PREFIX.length);
	if (period === "weekly") return WEEK_S;
	const match = /^(\d+)([dhm])$/.exec(period);
	if (!match) return undefined;
	const value = Number(match[1]);
	if (!Number.isFinite(value) || value <= 0) return undefined;
	switch (match[2]) {
		case "d": return value * DAY_S;
		case "h": return value * HOUR_S;
		case "m": return value * 60;
		default: return undefined;
	}
}

function freshCodexWindows(db: DatabaseSync, accountId: string, now: number): QuotaSample[] {
	return latestQuotaSamples(db, now, accountId, { liveOnly: true, provider: CODEX_PROVIDER })
		.filter((sample) =>
			sample.pool.startsWith(CODEX_POOL_PREFIX) &&
			isFreshQuotaWindow(sample, now) &&
			(sample.usedFraction !== null || sample.remaining !== null),
		);
}

async function readFreshSamplesForAccount(
	deps: ManagementApiDeps,
	account: Account,
	now: () => number,
): Promise<QuotaSample[]> {
	let at = now();
	let samples = freshCodexWindows(deps.db, account.id, at);
	const newestAt = samples.reduce((max, sample) => Math.max(max, sample.at), -Infinity);
	const shouldRefresh =
		deps.sampler !== undefined &&
		(samples.length === 0 || at - newestAt > SAMPLE_REFRESH_AGE_MS);
	if (shouldRefresh) {
		try {
			await deps.sampler!.checkAccount(account);
		} catch {
			// Fall back to any still-fresh cached sample below.
		}
		at = now();
		samples = freshCodexWindows(deps.db, account.id, at);
	}
	return samples;
}

function fallbackResetAt(db: DatabaseSync, accountId: string, now: number): number | null {
	const state = loadAccountState(db, accountId);
	let earliest: number | null = null;
	for (const model of state.models.values()) {
		if (model.reason !== "quota" || model.retryAfter === null || model.retryAfter <= now) continue;
		earliest = earliest === null ? model.retryAfter : Math.min(earliest, model.retryAfter);
	}
	return earliest;
}

function toUsageWindowPayload(sample: QuotaSample): { seconds: number; payload: CodexUsageWindowPayload } | null {
	const rawUsed = sample.usedFraction ?? (sample.remaining === null ? null : 1 - sample.remaining);
	if (rawUsed === null) return null;
	const seconds = windowSecondsFromPool(sample.pool);
	const payload: CodexUsageWindowPayload = {
		used_percent: Math.round(clamp01(rawUsed) * 10_000) / 100,
		reset_at: sample.resetAt === null ? null : Math.round(sample.resetAt / 1000),
		...(seconds === undefined ? {} : { limit_window_seconds: seconds }),
	};
	return { seconds: seconds ?? Number.MAX_SAFE_INTEGER, payload };
}

function buildCodexUsageBody(planType: string | undefined, samples: readonly QuotaSample[]): string {
	const windows = samples
		.map(toUsageWindowPayload)
		.filter((entry): entry is NonNullable<typeof entry> => entry !== null)
		.sort((a, b) => a.seconds - b.seconds);
	const primary = windows[0]?.payload ?? null;
	const secondary = windows[1]?.payload ?? null;
	return JSON.stringify({
		...(planType === undefined ? {} : { plan_type: planType }),
		rate_limit: {
			primary_window: primary,
			secondary_window: secondary,
		},
	});
}

function combineWindowPayloads(
	perAccountSamples: readonly (readonly QuotaSample[])[],
): { primary: CodexUsageWindowPayload | null; secondary: CodexUsageWindowPayload | null } {
	const byDuration = new Map<number, CodexUsageWindowPayload[]>();
	for (const samples of perAccountSamples) {
		for (const sample of samples) {
			const entry = toUsageWindowPayload(sample);
			if (entry === null) continue;
			const list = byDuration.get(entry.seconds) ?? [];
			list.push(entry.payload);
			byDuration.set(entry.seconds, list);
		}
	}
	const combined = [...byDuration.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([seconds, list]): CodexUsageWindowPayload => {
			const avgUsed = list.reduce((sum, item) => sum + item.used_percent, 0) / list.length;
			// Prefer the soonest reset among accounts with usage to restore; fall back to soonest overall.
			const usedResets = list
				.filter((item) => item.used_percent > 0 && item.reset_at !== null)
				.map((item) => item.reset_at!);
			const allResets = list
				.filter((item) => item.reset_at !== null)
				.map((item) => item.reset_at!);
			const resets = usedResets.length > 0 ? usedResets : allResets;
			const nextReset = resets.length > 0 ? Math.min(...resets) : null;
			return {
				used_percent: Math.round(avgUsed * 100) / 100,
				reset_at: nextReset,
				...(seconds === Number.MAX_SAFE_INTEGER ? {} : { limit_window_seconds: seconds }),
			};
		});
	return { primary: combined[0] ?? null, secondary: combined[1] ?? null };
}

function codexRoutedModels(db: DatabaseSync): Array<{ id: string }> {
	if (!getProvider(db, CODEX_PROVIDER)?.enabled) return [];
	const ids = new Set<string>();
	for (const entry of listProviderModels(db, CODEX_PROVIDER)) {
		if (!entry.enabled) continue;
		ids.add(entry.model);
		if (!entry.model.startsWith(`${CODEX_PROVIDER}/`)) {
			ids.add(`${CODEX_PROVIDER}/${entry.model}`);
		}
	}
	return [...ids].map((id) => ({ id }));
}

function combinedDisplayId(count: number): string {
	return count === 1 ? "Switchyard (1 account)" : `Switchyard (${count} accounts)`;
}

function registerManagementPrefix(
	app: FastifyInstance,
	deps: ManagementApiDeps,
	now: () => number,
	prefix: string,
	combined: boolean,
): void {
	app.get(`${prefix}/v0/management/auth-files`, async (request, reply) => {
		if (!authorize(request, reply, deps.managementKey)) return reply;
		const accounts = listCodexOAuthAccounts(deps.db, deps.secrets);
		if (combined) {
			const enabled = accounts.filter((entry) => entry.account.enabled);
			if (enabled.length === 0) return reply.send({ files: [] });
			const planType = enabled.find((entry) => entry.planType !== undefined)?.planType;
			return reply.send({
				files: [
					{
						id: combinedDisplayId(enabled.length),
						auth_index: CODEX_COMBINED_AUTH_INDEX,
						provider: CODEX_PROVIDER,
						disabled: false,
						...(planType === undefined ? {} : { id_token: { plan_type: planType } }),
					},
				],
			});
		}
		const files = accounts.map((entry) => {
			const idToken: Record<string, string> = {};
			if (entry.chatgptAccountId !== undefined) idToken.chatgpt_account_id = entry.chatgptAccountId;
			if (entry.planType !== undefined) idToken.plan_type = entry.planType;
			// Omit `email` so T3 Code renders the clean `id` label instead of
			// collapsing multiple @gmail.com accounts into duplicate two-letter circles.
			return {
				id: entry.displayId,
				auth_index: entry.account.id,
				provider: CODEX_PROVIDER,
				disabled: !entry.account.enabled,
				...(Object.keys(idToken).length === 0 ? {} : { id_token: idToken }),
			};
		});
		return reply.send({ files });
	});

	app.get(`${prefix}/v0/management/auth-files/models`, async (request, reply) => {
		if (!authorize(request, reply, deps.managementKey)) return reply;
		const query = isRecord(request.query) ? request.query : {};
		const name = typeof query.name === "string" ? query.name.trim() : "";
		const accounts = listCodexOAuthAccounts(deps.db, deps.secrets).filter((entry) => entry.account.enabled);
		if (combined) {
			if (accounts.length === 0) return reply.send({ models: [] });
			if (name !== "" && name !== combinedDisplayId(accounts.length) && name !== CODEX_COMBINED_AUTH_INDEX) {
				return reply.send({ models: [] });
			}
			return reply.send({ models: codexRoutedModels(deps.db) });
		}
		if (name !== "") {
			const matched = accounts.some((entry) => entry.account.id === name || entry.displayId === name);
			if (!matched) return reply.send({ models: [] });
		}
		return reply.send({ models: codexRoutedModels(deps.db) });
	});

	app.post(`${prefix}/v0/management/api-call`, async (request, reply) => {
		if (!authorize(request, reply, deps.managementKey)) return reply;
		const body = request.body;
		if (!isRecord(body)) {
			return reply.code(400).send({ error: "request body must be a JSON object" });
		}
		const authIndex = typeof body.auth_index === "string" ? body.auth_index.trim() : "";
		const method = typeof body.method === "string" ? body.method.trim().toUpperCase() : "";
		const url = typeof body.url === "string" ? body.url.trim() : "";
		if (authIndex === "" || method === "" || url === "") {
			return reply.code(400).send({ error: "auth_index, method and url are required" });
		}
		if (!getProvider(deps.db, CODEX_PROVIDER)?.enabled) {
			return reply.send({ status_code: 404, body: JSON.stringify({ error: "codex provider disabled" }) });
		}

		if (combined) {
			const enabled = listCodexOAuthAccounts(deps.db, deps.secrets).filter((entry) => entry.account.enabled);
			if (authIndex !== CODEX_COMBINED_AUTH_INDEX || enabled.length === 0) {
				return reply.send({ status_code: 404, body: JSON.stringify({ error: "codex account not found" }) });
			}
			if (method === "GET" && url === CODEX_RESET_CREDITS_URL) {
				return reply.send({ status_code: 200, body: JSON.stringify({ credits: [] }) });
			}
			if (method === "GET" && url === CODEX_USAGE_URL) {
				const perAccount = await Promise.all(
					enabled.map((entry) => readFreshSamplesForAccount(deps, entry.account, now)),
				);
				const { primary, secondary } = combineWindowPayloads(perAccount);
				if (primary === null && secondary === null) {
					return reply.send({
						status_code: 503,
						body: JSON.stringify({ error: "no fresh codex quota sample available" }),
					});
				}
				const planType = enabled.find((entry) => entry.planType !== undefined)?.planType;
				return reply.send({
					status_code: 200,
					body: JSON.stringify({
						...(planType === undefined ? {} : { plan_type: planType }),
						rate_limit: { primary_window: primary, secondary_window: secondary },
					}),
				});
			}
			return reply.send({
				status_code: 400,
				body: JSON.stringify({ error: "unsupported management api-call target" }),
			});
		}

		const stored = getAccount(deps.db, authIndex);
		const entry = stored?.enabled ? unsealCodexOAuth(stored, deps.secrets) : null;
		if (entry === null) {
			return reply.send({ status_code: 404, body: JSON.stringify({ error: "codex account not found" }) });
		}

		if (method === "GET" && url === CODEX_RESET_CREDITS_URL) {
			return reply.send({ status_code: 200, body: JSON.stringify({ credits: [] }) });
		}

		if (method === "GET" && url === CODEX_USAGE_URL) {
			const samples = await readFreshSamplesForAccount(deps, entry.account, now);
			if (samples.length === 0) {
				const resetAt = fallbackResetAt(deps.db, entry.account.id, now());
				if (resetAt !== null) {
					return reply.send({
						status_code: 200,
						body: JSON.stringify({
							...(entry.planType === undefined ? {} : { plan_type: entry.planType }),
							rate_limit: {
								primary_window: {
									used_percent: 100,
									limit_window_seconds: 5 * HOUR_S,
									reset_at: Math.floor(resetAt / 1000),
								},
								secondary_window: null,
							},
						}),
					});
				}
				return reply.send({
					status_code: 503,
					body: JSON.stringify({ error: "no fresh codex quota sample available" }),
				});
			}
			return reply.send({
				status_code: 200,
				body: buildCodexUsageBody(entry.planType, samples),
			});
		}

		return reply.send({
			status_code: 400,
			body: JSON.stringify({ error: "unsupported management api-call target" }),
		});
	});
}

export function managementRoutes(deps: ManagementApiDeps): FastifyPluginAsync {
	const now = deps.now ?? (() => Date.now());
	return async function plugin(app: FastifyInstance): Promise<void> {
		// The default hub is per-account. T3's pool recovery uses every account
		// and chooses the earliest reset after confirming the pool is exhausted.
		registerManagementPrefix(app, deps, now, "", false);
		registerManagementPrefix(app, deps, now, "/combined", true);
		registerManagementPrefix(app, deps, now, "/accounts", false);
	};
}
