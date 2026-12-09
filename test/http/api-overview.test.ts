import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { saveAccountState, upsertAccount } from "../../src/storage/accounts.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { insertQuotaSamples } from "../../src/quota/store.ts";
import { createAccount } from "../../src/domain/account.ts";
import { createAccountState, createModelState } from "../../src/domain/state.ts";
import { modelId } from "../../src/domain/ids.ts";
import { TEST_SECRET_ENV } from "../pipeline/helpers.ts";
import { localDay } from "../../src/usage/day.ts";

const NOW = 1_800_000_000_000;

function tempDb(t: TestContext): { db: DatabaseSync; dataDir: string; secrets: SecretBox } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-api-overview-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return {
		db: openDb(join(dir, "switchyard.sqlite")),
		dataDir: join(dir, "data"),
		secrets: loadSecretBox(TEST_SECRET_ENV),
	};
}

async function makeApp(t: TestContext): Promise<{ app: FastifyInstance; db: DatabaseSync; secrets: SecretBox }> {
	const { db, dataDir, secrets } = tempDb(t);
	const app = await buildApp({
		db,
		secrets,
		executors: new Map(),
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
		now: () => NOW,
	});
	t.after(() => app.close());
	return { app, db, secrets };
}

function seedAccount(
	db: DatabaseSync,
	secrets: SecretBox,
	id: string,
	provider: string,
	secret = JSON.stringify({ kind: "api-key", key: `sk-${id}` }),
) {
	upsertProvider(db, { id: provider });
	return upsertAccount(db, createAccount({ id, provider, label: id, secret: secrets.seal(secret) }), NOW);
}

function insertCall(
	db: DatabaseSync,
	options: { id: string; state: string; startedAt: number; provider?: string; model?: string; status?: number | null; failure?: string | null; errorSummary?: string | null },
) {
	db.prepare(
		`INSERT INTO calls (id, state, started_at, client, client_protocol, stream, provider, model, status, failure, error_summary)
		 VALUES (?, ?, ?, 'test', 'openai-chat', 0, ?, ?, ?, ?, ?)`,
	).run(
		options.id,
		options.state,
		options.startedAt,
		options.provider ?? "nvidia",
		options.model ?? "m",
		options.status ?? null,
		options.failure ?? null,
		options.errorSummary ?? null,
	);
}

test("GET /api/overview returns an empty-but-shaped report", async (t) => {
	const { app } = await makeApp(t);
	const res = await app.inject({ method: "GET", url: "/api/overview" });
	assert.equal(res.statusCode, 200);
	const body = res.json() as Record<string, unknown>;
	assert.equal(body.generatedAt, NOW);
	assert.deepEqual(body.accounts, { broken: [], benched: [], modelBenches: [] });
	assert.deepEqual(body.failedCalls, { lastHour: 0, latest: [] });
	assert.deepEqual(body.exhaustedPools, []);
	assert.deepEqual(body.today, {
		requests: 0,
		failures: 0,
		inputTokens: 0,
		outputTokens: 0,
		totalTokens: 0,
	});
});

test("GET /api/overview reports benches, failures, exhausted pools and totals", async (t) => {
	const { app, db, secrets } = await makeApp(t);

	// Broken account: unauthorized bench.
	const broken = seedAccount(db, secrets, "nvidia--broken", "nvidia");
	saveAccountState(
		db,
		broken.id,
		createAccountState({ accountRetryAfter: NOW + 60_000, accountReason: "unauthorized" }),
		NOW,
	);
	// Benched account with an active model bench.
	const benched = seedAccount(db, secrets, "nvidia--benched", "nvidia");
	saveAccountState(
		db,
		benched.id,
		createAccountState({
			accountRetryAfter: NOW + 30_000,
			models: new Map([
				[modelId("m/slow"), createModelState({ retryAfter: NOW + 10_000, reason: "quota" })],
				[modelId("m/expired"), createModelState({ retryAfter: NOW - 10_000, reason: "quota" })],
			]),
		}),
		NOW,
	);
	// A stale account bench that already expired should not show up.
	const expired = seedAccount(db, secrets, "nvidia--expired", "nvidia");
	saveAccountState(
		db,
		expired.id,
		createAccountState({ accountRetryAfter: NOW - 1, accountReason: "payment_required" }),
		NOW,
	);

	// Failed calls: two inside the last hour, one older.
	insertCall(db, { id: "c1", state: "failed", startedAt: NOW - 1000, status: 429, failure: "upstream_http", errorSummary: "slow down" });
	insertCall(db, { id: "c2", state: "failed", startedAt: NOW - 2000, status: 500, failure: "upstream_http", errorSummary: "boom" });
	insertCall(db, { id: "c3", state: "failed", startedAt: NOW - 2 * 60 * 60_000, status: 500, failure: "upstream_http", errorSummary: "old" });
	insertCall(db, { id: "c4", state: "done", startedAt: NOW - 500 });

	// Quota: one exhausted pool, one healthy.
	insertQuotaSamples(db, "nvidia", broken.id, NOW - 5000, [
		{ pool: "five-hour", model: null, usedFraction: 0.99, remaining: null, limit: null, resetAt: NOW + 3_600_000 },
		{ pool: "weekly", model: null, usedFraction: 0.4, remaining: null, limit: null, resetAt: null },
	]);
	insertQuotaSamples(db, "nvidia", broken.id, NOW - 3 * 3_600_000, [
		{ pool: "stale", model: null, usedFraction: 1, remaining: null, limit: null, resetAt: null },
	]);
	insertQuotaSamples(db, "nvidia", broken.id, NOW - 5000, [
		{ pool: "elapsed-reset", model: null, usedFraction: 1, remaining: null, limit: null, resetAt: NOW - 1 },
	]);
	const disabled = seedAccount(db, secrets, "disabled", "nvidia");
	db.prepare("UPDATE accounts SET enabled = 0 WHERE id = ?").run(disabled.id);
	for (const id of [disabled.id, "removed"]) {
		insertQuotaSamples(db, "nvidia", id, NOW - 1, [
			{ pool: "five-hour", model: null, usedFraction: 1, remaining: 0, limit: null, resetAt: NOW + 3_600_000 },
		]);
	}

	// Today's usage row.
	const day = localDay(NOW);
	db.prepare(
		`INSERT INTO daily_usage (day, provider_id, account_id, model, client_protocol, requests, failures,
			input_uncached, output_non_reasoning, unclassified)
		 VALUES (?, 'nvidia', ?, 'm', 'openai-chat', 5, 1, 1000, 500, 10)`,
	).run(day, broken.id);

	const res = await app.inject({ method: "GET", url: "/api/overview" });
	assert.equal(res.statusCode, 200);
	const body = res.json() as {
		accounts: {
			broken: Array<{ accountId: string; reason: string | null }>;
			benched: Array<{ accountId: string; until: number }>;
			modelBenches: Array<{ accountId: string; model: string; until: number }>;
		};
		failedCalls: { lastHour: number; latest: Array<{ id: string; errorSummary: string | null }> };
		exhaustedPools: Array<{ accountId: string; pool: string; usedFraction: number | null }>;
		today: { requests: number; failures: number; inputTokens: number; outputTokens: number; totalTokens: number };
	};

	assert.deepEqual(
		body.accounts.broken.map((b) => b.accountId),
		[broken.id],
	);
	assert.equal(body.accounts.broken[0]?.reason, "unauthorized");
	assert.deepEqual(
		body.accounts.benched.map((b) => b.accountId).sort(),
		[broken.id, benched.id].sort(),
	);
	assert.deepEqual(
		body.accounts.modelBenches.map((m) => `${m.accountId}:${m.model}`),
		[`${benched.id}:m/slow`],
	);

	assert.equal(body.failedCalls.lastHour, 2);
	assert.deepEqual(
		body.failedCalls.latest.map((c) => c.id),
		["c1", "c2"],
	);

	assert.equal(body.exhaustedPools.length, 1);
	assert.equal(body.exhaustedPools[0]?.accountId, broken.id);
	assert.equal(body.exhaustedPools[0]?.pool, "five-hour");
	assert.equal(body.exhaustedPools[0]?.usedFraction, 0.99);

	assert.deepEqual(body.today, {
		requests: 5,
		failures: 1,
		inputTokens: 1000,
		outputTokens: 500,
		totalTokens: 1510,
	});
});
