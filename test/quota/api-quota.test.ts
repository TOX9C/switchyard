import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { openDb } from "../../src/storage/db.ts";
import { quotaApi } from "../../src/http/api-quota.ts";
import { insertQuotaSamples } from "../../src/quota/store.ts";
import { upsertAccount, upsertProviderForTest } from "./helpers.ts";
import { sealedSecret } from "../../src/domain/account.ts";
import type { SecretBox } from "../../src/storage/secrets.ts";
import type { QuotaTickResult } from "../../src/quota/sampler.ts";

const secrets: SecretBox = {
	seal: (value) => sealedSecret(value),
	open: (value) => value,
};

const NOW = 1_800_000_000_000;

function buildApp(sampler?: { tick(): Promise<QuotaTickResult> }) {
	const db = openDb(":memory:");
	upsertProviderForTest(db, "claude-code");
	upsertAccount(db, {
		id: "claude-code--main--oauth",
		provider: "claude-code",
		label: "Main",
		secret: "sealed",
	});
	insertQuotaSamples(db, "claude-code", "claude-code--main--oauth", NOW, [
		{ pool: "claude-code:5-hour", model: null, usedFraction: 0.4, remaining: 0.6, limit: null, resetAt: NOW + 3_600_000 },
		{ pool: "claude-code:7-day", model: null, usedFraction: 0.7, remaining: 0.3, limit: null, resetAt: NOW + 86_400_000 },
	]);
	const app = Fastify();
	void app.register(quotaApi({ db, secrets, now: () => NOW, ...(sampler === undefined ? {} : { sampler }) }));
	return { app, db };
}

test("GET /api/quota returns latest windows per account plus pool projections", async () => {
	const { app, db } = buildApp();
	const res = await app.inject({ method: "GET", url: "/api/quota" });
	assert.equal(res.statusCode, 200);
	const body = res.json() as {
		now: number;
		accounts: Array<{ accountId: string; label: string | null; windows: unknown[] }>;
		pools: Array<{ pool: string; accountCount: number; nextResetAt: number | null }>;
	};
	assert.equal(body.now, NOW);
	assert.equal(body.accounts.length, 1);
	assert.equal(body.accounts[0]!.accountId, "claude-code--main--oauth");
	assert.equal(body.accounts[0]!.label, "Main");
	assert.equal(body.accounts[0]!.windows.length, 2);
	const pools = body.pools.map((p) => p.pool).sort();
	assert.deepEqual(pools, ["claude-code:5-hour", "claude-code:7-day"]);
	for (const p of body.pools) assert.equal(p.accountCount, 1);
	assert.equal(body.pools.find((p) => p.pool === "claude-code:5-hour")!.nextResetAt, NOW + 3_600_000);
	await app.close();
	db.close();
});

test("POST /api/quota/refresh runs the sampler and returns fresh data", async () => {
	let ticks = 0;
	const sampler = {
		tick: async (): Promise<QuotaTickResult> => {
			ticks += 1;
			return { accounts: 2, windows: 5, errors: [] };
		},
	};
	const { app } = buildApp(sampler);
	const res = await app.inject({ method: "POST", url: "/api/quota/refresh" });
	assert.equal(res.statusCode, 200);
	const body = res.json() as {
		ok: boolean;
		accountsSampled: number;
		windows: number;
		errors: unknown[];
		pools: unknown[];
	};
	assert.equal(ticks, 1);
	assert.equal(body.ok, true);
	assert.equal(body.accountsSampled, 2);
	assert.equal(body.windows, 5);
	assert.deepEqual(body.errors, []);
	assert.ok(Array.isArray(body.pools));
	await app.close();
});

test("POST /api/quota/refresh reports sampler errors", async () => {
	const sampler = {
		tick: async (): Promise<QuotaTickResult> => ({
			accounts: 1,
			windows: 0,
			errors: [{ accountId: "a", error: "HTTP 500" }],
		}),
	};
	const { app } = buildApp(sampler);
	const res = await app.inject({ method: "POST", url: "/api/quota/refresh" });
	const body = res.json() as { ok: boolean; errors: unknown[] };
	assert.equal(body.ok, false);
	assert.equal(body.errors.length, 1);
	await app.close();
});

test("GET /api/quota measures burn over the burnHours window and falls back to 3h", async () => {
	const { app, db } = buildApp();
	// Used climbs 0 (NOW-5h) -> 0.1 (NOW-2h) -> 0.4 (NOW).
	insertQuotaSamples(db, "claude-code", "claude-code--main--oauth", NOW - 5 * 3_600_000, [
		{ pool: "claude-code:5-hour", model: null, usedFraction: 0, remaining: 1, limit: null, resetAt: NOW + 3_600_000 },
	]);
	insertQuotaSamples(db, "claude-code", "claude-code--main--oauth", NOW - 2 * 3_600_000, [
		{ pool: "claude-code:5-hour", model: null, usedFraction: 0.1, remaining: 0.9, limit: null, resetAt: NOW + 3_600_000 },
	]);
	const burn = async (query: string) => {
		const res = await app.inject({ method: "GET", url: `/api/quota${query}` });
		assert.equal(res.statusCode, 200);
		const body = res.json() as { pools: Array<{ pool: string; burnPerHour: number | null; periodMs: number | null }> };
		const pool = body.pools.find((p) => p.pool === "claude-code:5-hour")!;
		assert.equal(pool.periodMs, 5 * 3_600_000);
		return pool.burnPerHour;
	};
	assert.equal(await burn("?burnHours=1"), 30);
	assert.equal(await burn("?burnHours=3"), 13.33);
	assert.equal(await burn("?burnHours=6"), 8);
	assert.equal(await burn("?burnHours=7"), 13.33);
	assert.equal(await burn("?burnHours=abc"), 13.33);
	assert.equal(await burn(""), 13.33);
	await app.close();
	db.close();
});
