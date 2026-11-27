import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { getAccount } from "../storage/accounts.ts";
import type { SecretBox } from "../storage/secrets.ts";
import type { UpstreamFetch } from "../net/proxy.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import { projectPools, type PoolProjection } from "../quota/project.ts";
import { createQuotaSampler, type QuotaSamplerDeps, type QuotaTickResult } from "../quota/sampler.ts";
import { latestQuotaSamples, type QuotaSample } from "../quota/store.ts";

export type QuotaApiDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	fetch?: UpstreamFetch;
	oauthFetch?: OAuthFetch;
	now?: () => number;
	// Injectable sampler for tests; defaults to createQuotaSampler(deps).
	sampler?: { tick(): Promise<QuotaTickResult> };
};

export type QuotaAccountView = {
	accountId: string;
	providerId: string;
	label: string | null;
	latestAt: number;
	windows: Array<{
		pool: string;
		model: string | null;
		usedFraction: number | null;
		remaining: number | null;
		limit: number | null;
		resetAt: number | null;
		at: number;
	}>;
};

function accountViews(samples: QuotaSample[], db: DatabaseSync): QuotaAccountView[] {
	const byAccount = new Map<string, QuotaSample[]>();
	for (const s of samples) {
		const list = byAccount.get(s.accountId) ?? [];
		list.push(s);
		byAccount.set(s.accountId, list);
	}
	const views: QuotaAccountView[] = [];
	for (const [accountId, rows] of byAccount) {
		const account = getAccount(db, accountId);
		views.push({
			accountId,
			providerId: rows[0]!.providerId,
			label: account?.label ?? null,
			latestAt: rows.reduce((m, s) => Math.max(m, s.at), 0),
			windows: rows
				.map((s) => ({
					pool: s.pool,
					model: s.model === "" ? null : s.model,
					usedFraction: s.usedFraction,
					remaining: s.remaining,
					limit: s.limit,
					resetAt: s.resetAt,
					at: s.at,
				}))
				.sort((a, b) => a.pool.localeCompare(b.pool) || (a.model ?? "").localeCompare(b.model ?? "")),
		});
	}
	return views.sort((a, b) => a.accountId.localeCompare(b.accountId));
}

function snapshot(deps: QuotaApiDeps): { now: number; accounts: QuotaAccountView[]; pools: PoolProjection[] } {
	const now = (deps.now ?? (() => Date.now()))();
	return {
		now,
		accounts: accountViews(latestQuotaSamples(deps.db), deps.db),
		pools: projectPools(deps.db, now),
	};
}

export function quotaApi(deps: QuotaApiDeps): (app: FastifyInstance) => Promise<void> {
	const now = deps.now ?? (() => Date.now());
	let sampler = deps.sampler;
	const getSampler = () => {
		if (sampler === undefined) {
			const samplerDeps: QuotaSamplerDeps = {
				db: deps.db,
				secrets: deps.secrets,
				...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
				...(deps.oauthFetch === undefined ? {} : { oauthFetch: deps.oauthFetch }),
				now,
			};
			sampler = createQuotaSampler(samplerDeps);
		}
		return sampler;
	};
	return async (app: FastifyInstance) => {
		app.get("/api/quota", async () => snapshot(deps));
		app.post("/api/quota/refresh", async () => {
			const result = await getSampler().tick();
			return { ...snapshot(deps), ok: result.errors.length === 0, windows: result.windows, errors: result.errors, accountsSampled: result.accounts };
		});
	};
}
