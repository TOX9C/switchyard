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

function buildApp(sampler?: { tick(source?: "scheduled", providerId?: string): Promise<QuotaTickResult> }) {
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

test("quota snapshots distinguish stale pools from enabled accounts with no samples", async () => {
	const { app, db } = buildApp();
	upsertAccount(db, { id: "missing", provider: "claude-code", label: "Not sampled", secret: "sealed" });
	upsertAccount(db, { id: "off", provider: "claude-code", label: "Disabled", secret: "sealed", enabled: false });
	insertQuotaSamples(db, "claude-code", "claude-code--main--oauth", NOW - 3 * 3_600_000, [
		{ pool: "old", model: null, usedFraction: 1, remaining: null, limit: null, resetAt: null },
	]);
	insertQuotaSamples(db, "claude-code", "claude-code--main--oauth", NOW - 1, [
		{ pool: "reset", model: null, usedFraction: 1, remaining: null, limit: null, resetAt: NOW },
	]);
	const res = await app.inject({ method: "GET", url: "/api/quota" });
	const body = res.json();
	assert.deepEqual(body.accounts.find((a: { accountId: string }) => a.accountId === "missing"), {
		accountId: "missing", providerId: "claude-code", label: "Not sampled", latestAt: null, windows: [],
	});
	assert.ok(!body.accounts.some((a: { accountId: string }) => a.accountId === "off"));
	for (const pool of body.pools) {
		const stale = pool.pool === "old" || pool.pool === "reset";
		assert.equal(NOW >= pool.staleAt, stale);
		if (stale) {
			assert.equal(pool.accountCount, 0);
			assert.equal(pool.emptyAt, null);
		}
	}
	await app.close();
	db.close();
});

test("current quota ignores disabled, deleted, mismatched and stale windows but history retains them", async (t) => {
	const { app, db } = buildApp();
	t.after(async () => { await app.close(); db.close(); });
	const pool = "claude-code:5-hour";
	const hour = 3_600_000;
	const add = (id: string, at: number, resetAt: number, model: string | null = null) => {
		insertQuotaSamples(db, "claude-code", id, at, [{ pool, model, usedFraction: 1, remaining: 0, limit: null, resetAt }]);
	};
	upsertProviderForTest(db, "codex");
	upsertAccount(db, { id: "off", provider: "claude-code", label: "Off", secret: "sealed", enabled: false });
	upsertAccount(db, { id: "stale", provider: "claude-code", label: "Stale", secret: "sealed" });
	upsertAccount(db, { id: "moved", provider: "codex", label: "Moved", secret: "sealed" });
	for (const id of ["off", "deleted", "moved"]) add(id, NOW - 120_000, NOW + hour);
	add("stale", NOW - 3 * hour, NOW + hour);
	add("claude-code--main--oauth", NOW - 120_000, NOW, "elapsed");
	add("claude-code--main--oauth", NOW - 3 * hour, NOW + hour, "old");
	add("claude-code--main--oauth", NOW + 1, NOW + hour);

	const body = (await app.inject("/api/quota")).json();
	assert.deepEqual(body.accounts.map((a: { accountId: string }) => a.accountId), ["claude-code--main--oauth", "moved", "stale"]);
	assert.equal(body.accounts[0].windows.length, 2);
	assert.deepEqual(body.accounts[2].windows, []);
	const current = body.pools.find((p: { pool: string }) => p.pool === pool);
	assert.equal(current.accountCount, 1);
	assert.equal(current.remainingFraction, 0.6);
	assert.equal(current.staleAt, NOW + hour);
	assert.equal(current.burnPerHour, null);
	const series = (await app.inject(`/api/quota/series?providerId=claude-code&pool=${pool}&hours=4`)).json();
	assert.ok(series.points.some((p: { accountCount: number; share: number }) => p.accountCount === 5 && p.share === 0));
});

test("pools stay visible as history after their last live contributors are removed", async (t) => {
	const { app, db } = buildApp();
	t.after(async () => { await app.close(); db.close(); });
	const pool = "recorded";
	const samples = (usedFraction: number) => [{ pool, model: null, usedFraction, remaining: null, limit: null, resetAt: NOW + 3_600_000 }];
	const sampleAt = NOW - 10 * 60_000;
	insertQuotaSamples(db, "claude-code", "claude-code--main--oauth", sampleAt, samples(0.75));
	insertQuotaSamples(db, "claude-code", "deleted", sampleAt, samples(0.25));
	insertQuotaSamples(db, "claude-code", "out-of-range", NOW - 31 * 24 * 3_600_000, [{ ...samples(0.5)[0]!, pool: "expired-history" }]);
	insertQuotaSamples(db, "claude-code", "future", NOW + 1, [{ ...samples(0.5)[0]!, pool: "future-history" }]);
	const before = (await app.inject("/api/quota")).json();
	assert.equal(before.pools.find((p: { pool: string }) => p.pool === pool).accountCount, 1);
	db.exec("UPDATE accounts SET enabled = 0");
	const after = (await app.inject("/api/quota")).json();
	assert.deepEqual(after.accounts, []);
	assert.deepEqual(after.pools.map((p: { pool: string }) => p.pool), ["claude-code:5-hour", "claude-code:7-day", "recorded"]);
	const history = after.pools.find((p: { pool: string }) => p.pool === pool);
	assert.ok(history, "a pool with retained samples must still be discoverable");
	assert.equal(history.accountCount, 0);
	assert.equal(history.latestAt, sampleAt);
	assert.ok(history.staleAt <= NOW);
	assert.equal(history.burnPerHour, null);
	assert.equal(history.emptyAt, null);
	assert.equal(history.nextResetAt, null);
	assert.deepEqual(history.accounts, []);
	const { points } = (await app.inject(`/api/quota/series?providerId=claude-code&pool=${pool}&hours=1`)).json();
	assert.deepEqual(points.at(-1), { at: NOW, share: 0.5, accountCount: 2 });
	db.exec("DELETE FROM providers WHERE id = 'claude-code'");
	const removed = (await app.inject("/api/quota")).json();
	assert.deepEqual(removed.pools, after.pools);
});

test("POST /api/quota/refresh runs the sampler and returns fresh data", async () => {
	let ticks = 0;
	const sampler = {
		tick: async (): Promise<QuotaTickResult> => {
			ticks += 1;
			return { status: "completed", accounts: 2, windows: 5, errors: [] };
		},
	};
	const { app } = buildApp(sampler);
	const res = await app.inject({ method: "POST", url: "/api/quota/refresh" });
	assert.equal(res.statusCode, 200);
	const body = res.json() as {
		ok: boolean;
		status: string;
		accountsSampled: number;
		windows: number;
		errors: unknown[];
		pools: unknown[];
	};
	assert.equal(ticks, 1);
	assert.equal(body.ok, true);
	assert.equal(body.status, "completed");
	assert.equal(body.accountsSampled, 2);
	assert.equal(body.windows, 5);
	assert.deepEqual(body.errors, []);
	assert.ok(Array.isArray(body.pools));
	await app.close();
});

test("POST /api/quota/refresh passes the selected provider to the sampler", async () => {
	const seen: Array<string | undefined> = [];
	const { app } = buildApp({
		tick: async (_source, providerId) => {
			seen.push(providerId);
			return { status: "completed", accounts: 1, windows: 2, errors: [] };
		},
	});
	await app.inject({ method: "POST", url: "/api/quota/refresh?providerId=codex" });
	await app.inject({ method: "POST", url: "/api/quota/refresh?providerId=" });
	await app.inject({ method: "POST", url: "/api/quota/refresh" });
	assert.deepEqual(seen, ["codex", undefined, undefined]);
	await app.close();
});

test("POST /api/quota/refresh reports sampler errors", async () => {
	const sampler = {
		tick: async (): Promise<QuotaTickResult> => ({
			status: "completed",
			accounts: 1,
			windows: 0,
			errors: [{ providerId: "claude-code", accountId: "a", category: "read", error: "Quota read failed" }],
		}),
	};
	const { app } = buildApp(sampler);
	const res = await app.inject({ method: "POST", url: "/api/quota/refresh" });
	const body = res.json() as { ok: boolean; errors: unknown[] };
	assert.equal(body.ok, false);
	assert.equal(body.errors.length, 1);
	await app.close();
});

test("POST /api/quota/refresh distinguishes a concurrent refresh from success", async () => {
	const { app, db } = buildApp({ tick: async () => ({ status: "busy", accounts: 0, windows: 0, errors: [] }) });
	const res = await app.inject({ method: "POST", url: "/api/quota/refresh" });
	assert.equal(res.statusCode, 200);
	assert.equal(res.json().ok, false);
	assert.equal(res.json().status, "busy");
	await app.close();
	db.close();
});

test("POST /api/quota/refresh waits for a joined batch before reading the snapshot", async () => {
	const started = Promise.withResolvers<void>();
	const complete = Promise.withResolvers<QuotaTickResult>();
	const { app, db } = buildApp({ tick: () => { started.resolve(); return complete.promise; } });
	const pending = app.inject({ method: "POST", url: "/api/quota/refresh" }).then((res) => res.json());
	await started.promise;
	insertQuotaSamples(db, "claude-code", "claude-code--main--oauth", NOW, [
		{ pool: "joined", model: null, usedFraction: 0.4, remaining: 0.6, limit: null, resetAt: null },
	]);
	complete.resolve({ status: "completed", joined: true, accounts: 1, windows: 1, errors: [] });
	const body = await pending;
	assert.equal(body.joined, true);
	assert.equal(body.ok, true);
	assert.ok(body.pools.some((p: { pool: string }) => p.pool === "joined"));
	await app.close();
	db.close();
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
