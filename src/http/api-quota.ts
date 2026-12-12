import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { SecretBox } from "../storage/secrets.ts";
import type { UpstreamFetch } from "../net/egress.ts";
import type { OAuthFetch } from "../oauth/http.ts";
import { poolShareSeries, projectPools } from "../quota/project.ts";
import { createQuotaSampler, quotaAccounts, type QuotaSampler, type QuotaSamplerDeps, type SampleFailure } from "../quota/sampler.ts";
import { createQuotaSnapshotReader, type QuotaSample } from "../quota/store.ts";
import { isFreshQuotaWindow } from "../quota/types.ts";

export type QuotaApiDeps = {
	db: DatabaseSync;
	secrets: SecretBox;
	fetch?: UpstreamFetch;
	oauthFetch?: OAuthFetch;
	now?: () => number;
	// Injectable sampler for tests; defaults to createQuotaSampler(deps).
	sampler?: Pick<QuotaSampler, "tick" | "lastFailure">;
};

export type QuotaAccountView = {
	sampleFailure?: SampleFailure;
	accountId: string;
	providerId: string;
	label: string | null;
	latestAt: number | null;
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

function accountViews(samples: QuotaSample[], db: DatabaseSync, now: number): QuotaAccountView[] {
	const byAccount = new Map<string, QuotaSample[]>();
	for (const s of samples) {
		const list = byAccount.get(s.accountId) ?? [];
		list.push(s);
		byAccount.set(s.accountId, list);
	}
	const views: QuotaAccountView[] = [];
	const labels = new Map(db.prepare("SELECT id, label FROM accounts").all().map(row => [String(row.id), String(row.label)]));
	for (const [accountId, rows] of byAccount) {
		views.push({
			accountId,
			providerId: rows[0]!.providerId,
			label: labels.get(accountId) ?? null,
			latestAt: rows.reduce((m, s) => Math.max(m, s.at), 0),
			windows: rows.filter((s) => isFreshQuotaWindow(s, now))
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
	for (const account of quotaAccounts(db)) {
		if (byAccount.has(account.id)) continue;
		views.push({ accountId: account.id, providerId: account.provider, label: account.label, latestAt: null, windows: [] });
	}
	return views.sort((a, b) => a.accountId.localeCompare(b.accountId));
}

const BURN_HOURS = [1, 3, 6] as const;
const DEFAULT_BURN_HOURS = 3;

// `?providerId=` limits a refresh to one provider; empty or absent means all.
function providerFilter(query: unknown): string | undefined {
	const raw = typeof query === "object" && query !== null ? (query as Record<string, unknown>).providerId : undefined;
	return typeof raw === "string" && raw !== "" ? raw : undefined;
}

// The burn-rate window from `?burnHours=`; anything but 1, 3 or 6 reads as 3.
function burnWindowMs(query: unknown): number {
	const raw = typeof query === "object" && query !== null ? (query as Record<string, unknown>).burnHours : undefined;
	const hours = Number(raw);
	return (BURN_HOURS.find((h) => h === hours) ?? DEFAULT_BURN_HOURS) * 3_600_000;
}

export function quotaApi(deps: QuotaApiDeps): (app: FastifyInstance) => Promise<void> {
	const now = deps.now ?? (() => Date.now());
	let sampler = deps.sampler;
	const read = createQuotaSnapshotReader(deps.db);
	const snapshot = (burnMs: number) => {
		const at = now();
		const { latest, pools } = read(at);
		const accounts = accountViews(latest, deps.db, at);
		for (const account of accounts) {
			const failure = sampler?.lastFailure?.(account.accountId);
			if (failure) account.sampleFailure = failure;
		}
		return { now: at, accounts, pools: projectPools(deps.db, at, burnMs, latest, pools) };
	};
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
		app.get("/api/quota", async (request) => snapshot(burnWindowMs(request.query)));
		app.get("/api/quota/series", async (request) => {
			const q = request.query as Record<string, unknown>;
			const providerId = typeof q.providerId === "string" ? q.providerId : "";
			const pool = typeof q.pool === "string" ? q.pool : "";
			if (providerId === "" || pool === "") {
				return { error: { code: "BAD_REQUEST", message: "providerId and pool are required" } };
			}
			const hours = Number(q.hours);
			const span = Number.isFinite(hours) ? Math.min(Math.max(hours, 1), 24 * 30) : 24 * 14;
			const now = (deps.now ?? (() => Date.now()))();
			const fromAt = now - span * 3_600_000;
			// ~200 points max per pool card.
			const stepMs = Math.max(60_000, Math.ceil((span * 3_600_000) / 200));
			return { points: poolShareSeries(deps.db, providerId, pool, fromAt, stepMs, now), stepMs };
		});
		app.post("/api/quota/refresh", async (request) => {
			const result = await getSampler().tick(undefined, providerFilter(request.query));
			return {
				...snapshot(burnWindowMs(request.query)),
				status: result.status,
				joined: result.joined === true,
				ok: result.status === "completed" && result.errors.length === 0,
				windows: result.windows,
				errors: result.errors,
				accountsSampled: result.accounts,
			};
		});
	};
}
