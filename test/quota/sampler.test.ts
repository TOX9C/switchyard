import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../../src/storage/db.ts";
import { upsertAccount, upsertProviderForTest } from "./helpers.ts";
import { createQuotaSampler } from "../../src/quota/sampler.ts";
import { latestQuotaSamples, pruneQuotaSamples, QUOTA_RETENTION_MS } from "../../src/quota/store.ts";
import type { UpstreamFetch } from "../../src/net/egress.ts";
import type { SecretBox } from "../../src/storage/secrets.ts";
import { sealedSecret } from "../../src/domain/account.ts";

const secrets: SecretBox = {
	seal: (value) => sealedSecret(value),
	open: (value) => value,
};

function jsonFetch(payloads: Record<string, unknown>): { fetch: UpstreamFetch; calls: string[] } {
	const calls: string[] = [];
	const fetch: UpstreamFetch = async (url) => {
		calls.push(url);
		const body = Object.entries(payloads).find(([key]) => url.includes(key))?.[1] ?? {};
		return {
			status: 200,
			headers: new Headers(),
			body: null,
			text: async () => JSON.stringify(body),
		};
	};
	return { fetch, calls };
}

function claudeDb() {
	const db = openDb(":memory:");
	upsertProviderForTest(db, "claude-code");
	upsertAccount(db, {
		id: "claude-code--main--oauth",
		provider: "claude-code",
		label: "Main",
		secret: JSON.stringify({ kind: "oauth", accessToken: "tok", refreshToken: null, expiresAt: null, meta: {} }),
	});
	return db;
}

test("sampler tick reads every quota account and stores windows", async () => {
	const db = claudeDb();
	const { fetch, calls } = jsonFetch({
		"api/oauth/usage": {
			five_hour: { utilization: 40, resets_at: "2026-11-28T00:00:00Z" },
			seven_day: { utilization: 70, resets_at: "2026-12-01T00:00:00Z" },
		},
	});
	const now = 1_800_000_000_000;
	const sampler = createQuotaSampler({ db, secrets, fetch, now: () => now });
	const result = await sampler.tick();
	assert.deepEqual(result.errors, []);
	assert.equal(result.accounts, 1);
	assert.equal(result.windows, 2);
	assert.equal(calls.length, 1);

	const samples = latestQuotaSamples(db);
	assert.equal(samples.length, 2);
	const fiveHour = samples.find((s) => s.pool === "claude-code:5-hour");
	assert.ok(fiveHour !== undefined);
	assert.ok(Math.abs(fiveHour.usedFraction! - 0.4) < 1e-9);
	assert.equal(fiveHour.at, now);
	assert.equal(fiveHour.accountId, "claude-code--main--oauth");
	db.close();
});

test("sampler skips disabled accounts, unknown providers and records errors", async () => {
	const db = openDb(":memory:");
	upsertProviderForTest(db, "claude-code");
	upsertProviderForTest(db, "nvidia");
	upsertAccount(db, {
		id: "claude-code--off--oauth",
		provider: "claude-code",
		label: "Off",
		enabled: false,
		secret: JSON.stringify({ kind: "oauth", accessToken: "tok", refreshToken: null, expiresAt: null, meta: {} }),
	});
	upsertAccount(db, {
		id: "nvidia--main--key",
		provider: "nvidia",
		label: "Key",
		secret: JSON.stringify({ kind: "api-key", key: "nvapi-x" }),
	});
	const { fetch, calls } = jsonFetch({});
	const sampler = createQuotaSampler({ db, secrets, fetch, now: () => 1000 });
	const result = await sampler.tick();
	assert.equal(result.accounts, 0);
	assert.equal(result.errors.length, 0);
	assert.equal(calls.length, 0);
	db.close();
});

test("sampler records per-account errors without failing the tick", async () => {
	const db = claudeDb();
	const fetch: UpstreamFetch = async () => ({
		status: 500,
		headers: new Headers(),
		body: null,
		text: async () => "boom",
	});
	const sampler = createQuotaSampler({ db, secrets, fetch, now: () => 1000 });
	const result = await sampler.tick();
	assert.equal(result.accounts, 1);
	assert.equal(result.errors.length, 1);
	assert.equal(result.errors[0]!.accountId, "claude-code--main--oauth");
	assert.match(result.errors[0]!.error, /HTTP 500/);
	db.close();
});

test("retention prunes samples older than 30 days", async () => {
	const db = openDb(":memory:");
	const now = 1_800_000_000_000;
	const old = now - QUOTA_RETENTION_MS - 1000;
	db.prepare(
		`INSERT INTO quota_samples (at, provider_id, account_id, pool, model, used_fraction, remaining, "limit", reset_at)
		 VALUES (?, 'p', 'a', 'pool', '', 0.5, 0.5, NULL, NULL)`,
	).run(old);
	db.prepare(
		`INSERT INTO quota_samples (at, provider_id, account_id, pool, model, used_fraction, remaining, "limit", reset_at)
		 VALUES (?, 'p', 'a', 'pool', '', 0.4, 0.6, NULL, NULL)`,
	).run(now);
	assert.equal(pruneQuotaSamples(db, now - QUOTA_RETENTION_MS), 1);
	const remaining = db.prepare("SELECT COUNT(*) AS n FROM quota_samples").get() as { n: number };
	assert.equal(remaining.n, 1);
	db.close();
});

test("sampler tick is idempotent for repeated samples at the same instant", async () => {
	const db = claudeDb();
	const { fetch } = jsonFetch({
		"api/oauth/usage": { five_hour: { utilization: 10, resets_at: null } },
	});
	const now = 5_000;
	const sampler = createQuotaSampler({ db, secrets, fetch, now: () => now });
	await sampler.tick();
	await sampler.tick();
	const rows = db.prepare("SELECT COUNT(*) AS n FROM quota_samples").get() as { n: number };
	assert.equal(rows.n, 1);
	db.close();
});
