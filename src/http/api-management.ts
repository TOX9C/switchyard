// Minimal CLIProxy-compatible management surface for T3's usage-limit source.
// It exposes only Codex identities and the ChatGPT usage read that T3 needs.
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { loadAccountState, listAccountsByProvider } from "../storage/accounts.ts";
import type { Account } from "../domain/account.ts";
import { parseCredential } from "../credentials/store.ts";
import type { SecretBox } from "../storage/secrets.ts";
import type { QuotaSampler } from "../quota/sampler.ts";
import { latestQuotaSamples, type QuotaSample } from "../quota/store.ts";

const CODEX_USAGE_ORIGIN = "https://chatgpt.com";
const CODEX_USAGE_PATH = "/backend-api/wham/usage";

export type ManagementApiDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	sampler: Pick<QuotaSampler, "checkAccount">;
	managementKey?: string;
	now?: () => number;
};

type AuthFile = {
	id: string;
	auth_index: string;
	provider: "codex";
	email?: string;
	disabled?: boolean;
	id_token?: { chatgpt_account_id?: string };
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function bearerToken(request: FastifyRequest): string | null {
	const value = request.headers.authorization;
	if (typeof value !== "string") return null;
	const match = /^Bearer\s+(.+)$/i.exec(value.trim());
	return match?.[1]?.trim() || null;
}

function matchesSecret(provided: string | null, expected: string | undefined): boolean {
	if (provided === null || expected === undefined || expected === "") return false;
	const left = Buffer.from(provided);
	const right = Buffer.from(expected);
	return left.length === right.length && timingSafeEqual(left, right);
}

function authorized(request: FastifyRequest, expected: string | undefined): boolean {
	return matchesSecret(bearerToken(request), expected);
}

function accountCredential(secrets: SecretBox, account: Account) {
	return parseCredential(secrets.open(account.secret), account.id);
}

function authFile(secrets: SecretBox, account: Account): AuthFile {
	const credential = accountCredential(secrets, account);
	const meta = credential.kind === "oauth" ? credential.meta : {};
	const email = meta.email?.trim();
	const accountId = meta.account_id?.trim();
	return {
		id: account.id,
		auth_index: account.id,
		provider: "codex",
		...(email ? { email } : {}),
		...(account.enabled ? {} : { disabled: true }),
		...(accountId ? { id_token: { chatgpt_account_id: accountId } } : {}),
	};
}

function periodSeconds(pool: string): number | null {
	const segment = pool.split(":").at(-1) ?? "";
	if (segment === "weekly") return 7 * 24 * 3_600;
	const hours = /^(\d+)h$/.exec(segment)?.[1];
	if (hours !== undefined) return Number(hours) * 3_600;
	const days = /^(\d+)d$/.exec(segment)?.[1];
	if (days !== undefined) return Number(days) * 24 * 3_600;
	const minutes = /^(\d+)m$/.exec(segment)?.[1];
	if (minutes !== undefined) return Number(minutes) * 60;
	return null;
}

function usageWindow(sample: QuotaSample): Record<string, number> | null {
	const used = sample.usedFraction ?? (sample.remaining === null ? null : 1 - sample.remaining);
	const seconds = periodSeconds(sample.pool);
	if (used === null || seconds === null) return null;
	return {
		used_percent: Math.max(0, Math.min(100, Math.round(used * 100))),
		limit_window_seconds: seconds,
		...(sample.resetAt !== null && sample.resetAt > 0
			? { reset_at: Math.floor(sample.resetAt / 1000) }
			: {}),
	};
}

function usageBody(samples: readonly QuotaSample[], fallbackResetAt: number | null, now: number): string {
	const windows = samples
		.filter((sample) => sample.providerId === "codex" && sample.pool.startsWith("codex:"))
		.map(usageWindow)
		.filter((window): window is Record<string, number> => window !== null)
		.sort((a, b) => a.limit_window_seconds - b.limit_window_seconds);
	if (windows.length === 0 && fallbackResetAt !== null && fallbackResetAt > now) {
		windows.push({
			used_percent: 100,
			limit_window_seconds: 5 * 3_600,
			reset_at: Math.floor(fallbackResetAt / 1000),
		});
	}
	return JSON.stringify({
		rate_limit: windows.length === 0
			? null
			: { primary_window: windows[0], secondary_window: windows[1] ?? null },
	});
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

function usageRequestUrl(value: unknown): boolean {
	if (typeof value !== "string") return false;
	try {
		const url = new URL(value);
		return url.origin === CODEX_USAGE_ORIGIN && url.pathname === CODEX_USAGE_PATH;
	} catch {
		return false;
	}
}

function bodyObject(value: unknown): Record<string, unknown> | null {
	return isRecord(value) ? value : null;
}

export function managementRoutes(deps: ManagementApiDeps): (app: FastifyInstance) => Promise<void> {
	const now = deps.now ?? (() => Date.now());
	return async (app) => {
		app.get("/v0/management/auth-files", async (request, reply) => {
			if (!authorized(request, deps.managementKey)) return reply.code(401).send({ error: "unauthorized" });
			const files = listAccountsByProvider(deps.db, "codex").map((account) => authFile(deps.secrets, account));
			return { files };
		});

		app.post("/v0/management/api-call", async (request, reply) => {
			if (!authorized(request, deps.managementKey)) return reply.code(401).send({ error: "unauthorized" });
			const body = bodyObject(request.body);
			const authIndex = typeof body?.auth_index === "string" ? body.auth_index.trim() : "";
			const method = typeof body?.method === "string" ? body.method.trim().toUpperCase() : "";
			if (authIndex === "" || method !== "GET" || !usageRequestUrl(body?.url)) {
				return reply.code(400).send({ error: "only GET ChatGPT usage reads are supported" });
			}
			const account = listAccountsByProvider(deps.db, "codex").find((candidate) => candidate.id === authIndex);
			if (account === undefined || !account.enabled) return reply.code(404).send({ error: "credential not found" });
			await deps.sampler.checkAccount(account);
			const at = now();
			const samples = latestQuotaSamples(deps.db, at, account.id, { provider: "codex", liveOnly: true });
			return {
				status_code: 200,
				body: usageBody(samples, fallbackResetAt(deps.db, account.id, at), at),
			};
		});
	};
}
