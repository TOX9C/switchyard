import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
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

	const samples = latestQuotaSamples(db, now);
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
	assert.equal(result.errors[0]!.error, "Quota read failed");
	db.close();
});

test("manual quota refresh joins a scheduled sample and diagnostics omit upstream text", async (t) => {
	const db = claudeDb();
	t.after(() => db.close());
	const logs = t.mock.method(console, "info", (_entry: string) => {});
	const gate = Promise.withResolvers<void>();
	let reads = 0;
	const fetch: UpstreamFetch = async () => {
		reads += 1;
		await gate.promise;
		throw new Error("upstream text with fixture-token");
	};
	const sampler = createQuotaSampler({ db, secrets, fetch });
	const scheduled = sampler.tick("scheduled");
	const manual = sampler.tick();
	const overlappingSchedule = await sampler.tick("scheduled");
	gate.resolve();
	const complete = await scheduled;
	const joined = await manual;
	assert.equal(overlappingSchedule.status, "busy");
	assert.deepEqual(joined, { ...complete, joined: true });
	assert.equal(reads, 1);
	assert.equal(complete.status, "completed");
	assert.equal(complete.errors.length, 1);
	assert.doesNotMatch(JSON.stringify(complete), /fixture-token/);
	const entries = logs.mock.calls.map((call) => JSON.parse(call.arguments[0]));
	assert.deepEqual(entries.find((entry) => entry.status === "completed")?.failures, [
		{ providerId: "claude-code", accountId: "claude-code--main--oauth", category: "read", error: "Quota read failed" },
	]);
	assert.doesNotMatch(JSON.stringify(entries), /fixture-token/);
});

test("scheduled quota sampling catches a batch failure outside account reads", async (t) => {
	const db = openDb(":memory:");
	const sampler = createQuotaSampler({ db, secrets, intervalMs: 10 });
	t.mock.timers.enable({ apis: ["setInterval"] });
	const logs = t.mock.method(console, "info", (_entry: string) => {});
	const stop = sampler.start();
	t.after(stop);
	db.close();
	t.mock.timers.tick(10);
	await setImmediate();
	assert.equal(JSON.parse(logs.mock.calls[0]!.arguments[0]).status, "failed");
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

test("sampler reads accounts concurrently instead of one after another", async () => {
	const db = openDb(":memory:");
	upsertProviderForTest(db, "claude-code");
	for (const name of ["a", "b", "c"]) {
		upsertAccount(db, {
			id: `claude-code--${name}--oauth`,
			provider: "claude-code",
			label: name,
			secret: JSON.stringify({ kind: "oauth", accessToken: `tok-${name}`, refreshToken: null, expiresAt: null, meta: {} }),
		});
	}
	let inFlight = 0;
	let peak = 0;
	let release: () => void = () => {};
	const allStarted = new Promise<void>((resolve) => (release = resolve));
	const fetch: UpstreamFetch = async () => {
		inFlight += 1;
		peak = Math.max(peak, inFlight);
		if (inFlight === 3) release();
		// Each read waits for the others; a serial sampler would hang here.
		await Promise.race([allStarted, setImmediate().then(() => setImmediate())]);
		inFlight -= 1;
		return { status: 200, headers: new Headers(), body: null, text: async () => JSON.stringify({ five_hour: { utilization: 10 } }) };
	};
	const result = await createQuotaSampler({ db, secrets, fetch, now: () => 1_800_000_000_000 }).tick();
	assert.equal(peak, 3);
	assert.equal(result.accounts, 3);
	assert.deepEqual(result.errors, []);
	db.close();
});

function claudeAndCodexDb() {
	const db = claudeDb();
	upsertProviderForTest(db, "codex");
	upsertAccount(db, {
		id: "codex--work--oauth",
		provider: "codex",
		label: "Work",
		secret: JSON.stringify({ kind: "oauth", accessToken: "tok", refreshToken: null, expiresAt: null, meta: {} }),
	});
	return db;
}

test("a manual tick for one provider samples only that provider's accounts", async (t) => {
	const db = claudeAndCodexDb();
	t.after(() => db.close());
	const { fetch, calls } = jsonFetch({});
	const sampler = createQuotaSampler({ db, secrets, fetch });
	const result = await sampler.tick(undefined, "codex");
	assert.equal(result.accounts, 1);
	assert.equal(calls.length, 1);
	assert.match(calls[0]!, /wham\/usage/);
});

test("a provider tick waits out a sample of another provider instead of joining it", async (t) => {
	const db = claudeAndCodexDb();
	t.after(() => db.close());
	const gate = Promise.withResolvers<void>();
	const calls: string[] = [];
	const fetch: UpstreamFetch = async (url) => {
		calls.push(url);
		await gate.promise;
		return { status: 200, headers: new Headers(), body: null, text: async () => "{}" };
	};
	const sampler = createQuotaSampler({ db, secrets, fetch });
	const claude = sampler.tick(undefined, "claude-code");
	const codex = sampler.tick(undefined, "codex");
	const claudeAgain = sampler.tick(undefined, "claude-code");
	await setImmediate();
	assert.equal(calls.length, 1);
	gate.resolve();
	const [first, second, joined] = await Promise.all([claude, codex, claudeAgain]);
	assert.equal(first.accounts, 1);
	assert.equal(second.accounts, 1);
	assert.equal(second.joined, undefined);
	assert.equal(joined.joined, true);
	assert.equal(calls.length, 2);
	assert.match(calls[1]!, /wham\/usage/);
});

test("sampling tracks consecutive per-account errors without retaining the provider message", async () => {
	using db = claudeDb();
	const { fetch } = jsonFetch({ "api/oauth/usage": { five_hour: { utilization: 20 } } });
	let failed = true;
	const sampler = createQuotaSampler({ db, secrets, now: () => 5000, fetch: async (url, init) => {
		if (failed) throw new Error("secret-marker");
		return fetch(url, init);
	} });
	await sampler.tick();
	await sampler.tick();
	const id = "claude-code--main--oauth";
	assert.deepEqual(sampler.lastFailure?.(id), { count: 2, category: "read", at: 5000 });
	failed = false;
	await sampler.tick();
	assert.equal(sampler.lastFailure?.(id), undefined);
});
