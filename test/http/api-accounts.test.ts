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
import { createAccount } from "../../src/domain/account.ts";
import { createAccountState, createModelState } from "../../src/domain/state.ts";
import { modelId, type ProviderId } from "../../src/domain/ids.ts";
import type { Executor } from "../../src/providers/types.ts";
import { TEST_SECRET_ENV, addAccount, stubExecutor } from "../pipeline/helpers.ts";

const NOW = 1_800_000_000_000;

function tempDb(t: TestContext): { db: DatabaseSync; dataDir: string; secrets: SecretBox } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-api-accounts-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return {
		db: openDb(join(dir, "switchyard.sqlite")),
		dataDir: join(dir, "data"),
		secrets: loadSecretBox(TEST_SECRET_ENV),
	};
}

async function makeApp(
	t: TestContext,
	executors: ReadonlyMap<ProviderId, Executor> = new Map(),
): Promise<{ app: FastifyInstance; db: DatabaseSync; secrets: SecretBox }> {
	const { db, dataDir, secrets } = tempDb(t);
	const app = await buildApp({
		db,
		secrets,
		executors,
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
		now: () => NOW,
	});
	t.after(() => app.close());
	return { app, db, secrets };
}

type AccountView = {
	id: string;
	provider: string;
	label: string;
	priority: number;
	enabled: boolean;
	credential:
		| { kind: "api-key"; keyTail: string }
		| { kind: "oauth"; email: string | null; expiresAt: number | null }
		| { kind: "unknown" };
	bench: { reason: string | null; until: number; active: boolean } | null;
	models: Array<{
		model: string;
		reason: string | null;
		until: number | null;
		active: boolean;
		lastError: { status: number | null; summary: string } | null;
	}>;
	availableModels: Array<{ model: string; enabled: boolean }>;
	lastUsedAt: number | null;
};

async function accounts(app: FastifyInstance, provider?: string): Promise<AccountView[]> {
	const url = provider === undefined ? "/api/accounts" : `/api/accounts?provider=${provider}`;
	const res = await app.inject({ method: "GET", url });
	assert.equal(res.statusCode, 200);
	return (res.json() as { accounts: AccountView[] }).accounts;
}

test("POST /api/accounts creates an API-key account with a masked tail only", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const res = await app.inject({
		method: "POST",
		url: "/api/accounts",
		payload: { provider: "nvidia", apiKey: "sk-live-secret-1234", label: "main", priority: 3 },
	});
	assert.equal(res.statusCode, 201);
	const { account } = res.json() as { account: AccountView };
	assert.equal(account.provider, "nvidia");
	assert.equal(account.label, "main");
	assert.equal(account.priority, 3);
	assert.deepEqual(account.credential, { kind: "api-key", keyTail: "…1234" });
	assert.equal(account.bench, null);
	assert.ok(!res.body.includes("sk-live-secret-1234"), "response must not contain the raw key");

	const listed = await accounts(app, "nvidia");
	assert.equal(listed.length, 1);
	assert.ok(!JSON.stringify(listed).includes("sk-live-secret-1234"));

	// The stored credential round-trips through the secret box.
	const { getAccount } = await import("../../src/storage/accounts.ts");
	const stored = getAccount(db, account.id);
	assert.ok(stored);
	assert.ok(secrets.open(stored.secret).includes("sk-live-secret-1234"));
});

test("POST /api/accounts validates provider and key", async (t) => {
	const { app } = await makeApp(t);
	const cases: Array<[Record<string, unknown>, number]> = [
		[{}, 400],
		[{ provider: "nvidia" }, 400],
		[{ apiKey: "sk-x" }, 400],
		[{ provider: "", apiKey: "sk-x" }, 400],
		[{ provider: "nvidia", apiKey: "" }, 400],
		[{ provider: "claude-code", apiKey: "sk-x" }, 400],
		[{ provider: "antigravity", apiKey: "sk-x" }, 400],
		[{ provider: "no-such-provider", apiKey: "sk-x" }, 404],
		[{ provider: "nvidia", apiKey: "sk-x", priority: "high" }, 400],
		[{ provider: "nvidia", apiKey: "sk-x", enabled: "yes" }, 400],
		[{ provider: "nvidia", apiKey: "sk-x", bogus: 1 }, 400],
	];
	for (const [payload, status] of cases) {
		const res = await app.inject({ method: "POST", url: "/api/accounts", payload });
		assert.equal(res.statusCode, status, JSON.stringify(payload));
	}
});

test("POST /api/accounts accepts api_key alias and auto-labels from the key tail", async (t) => {
	const { app } = await makeApp(t);
	const res = await app.inject({
		method: "POST",
		url: "/api/accounts",
		payload: { provider: "opencode-go", api_key: "sk-tail-9999" },
	});
	assert.equal(res.statusCode, 201);
	const { account } = res.json() as { account: AccountView };
	assert.equal(account.label, "key …9999");
	assert.deepEqual(account.credential, { kind: "api-key", keyTail: "…9999" });
});

test("GET /api/accounts reports benches and per-model state", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const account = addAccount(db, secrets, { id: "nvidia--bench", provider: "nvidia" });
	const until = NOW + 60_000;
	saveAccountState(
		db,
		account.id,
		createAccountState({
			accountRetryAfter: until,
			accountReason: "unauthorized",
			models: new Map([
				[
					modelId("model/a"),
					createModelState({
						retryAfter: until + 1000,
						reason: "quota",
						lastError: { status: 429, summary: "rate limited" },
					}),
				],
				[modelId("model/b"), createModelState({ retryAfter: NOW - 1, reason: "transient" })],
			]),
		}),
		NOW,
	);

	const [view] = await accounts(app, "nvidia");
	assert.ok(view);
	assert.deepEqual(view.bench, { reason: "unauthorized", until, active: true });
	const models = view.models;
	assert.equal(models.length, 2);
	const a = models.find((m) => m.model === "model/a");
	const b = models.find((m) => m.model === "model/b");
	assert.ok(a && b);
	assert.equal(a.active, true);
	assert.equal(a.reason, "quota");
	assert.deepEqual(a.lastError, { status: 429, summary: "rate limited" });
	assert.equal(b.active, false);
});

test("PATCH /api/accounts/:id updates label, priority and enabled", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const account = addAccount(db, secrets, { id: "nvidia--p", provider: "nvidia" });

	const res = await app.inject({
		method: "PATCH",
		url: `/api/accounts/${account.id}`,
		payload: { label: "renamed", priority: 7, enabled: false },
	});
	assert.equal(res.statusCode, 200);
	const { account: view } = res.json() as { account: AccountView };
	assert.equal(view.label, "renamed");
	assert.equal(view.priority, 7);
	assert.equal(view.enabled, false);

	for (const payload of [{ label: "" }, { priority: "x" }, { enabled: 1 }, { secret: "x" }]) {
		const bad = await app.inject({ method: "PATCH", url: `/api/accounts/${account.id}`, payload });
		assert.equal(bad.statusCode, 400, JSON.stringify(payload));
	}
	const missing = await app.inject({
		method: "PATCH",
		url: "/api/accounts/nope",
		payload: { label: "x" },
	});
	assert.equal(missing.statusCode, 404);
});

test("DELETE /api/accounts/:id removes the account", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const account = addAccount(db, secrets, { id: "nvidia--del", provider: "nvidia" });

	const res = await app.inject({ method: "DELETE", url: `/api/accounts/${account.id}` });
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.json(), { deleted: true });
	assert.equal((await accounts(app)).length, 0);

	const again = await app.inject({ method: "DELETE", url: `/api/accounts/${account.id}` });
	assert.equal(again.statusCode, 404);
});

test("POST /api/accounts/:id/clear wipes all benches", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const account = addAccount(db, secrets, { id: "nvidia--clear", provider: "nvidia" });
	const until = NOW + 60_000;
	saveAccountState(
		db,
		account.id,
		createAccountState({
			accountRetryAfter: until,
			accountReason: "payment_required",
			models: new Map([[modelId("m"), createModelState({ retryAfter: until, reason: "quota" })]]),
		}),
		NOW,
	);

	const res = await app.inject({ method: "POST", url: `/api/accounts/${account.id}/clear` });
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.json(), { cleared: true });

	const [view] = await accounts(app, "nvidia");
	assert.equal(view.bench, null);
	assert.equal(view.models.length, 0);

	const missing = await app.inject({ method: "POST", url: "/api/accounts/nope/clear" });
	assert.equal(missing.statusCode, 404);
});

test("POST /api/accounts/:id/models/clear clears one model bench via ?model=", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const account = addAccount(db, secrets, { id: "nvidia--mc", provider: "nvidia" });
	const until = NOW + 60_000;
	saveAccountState(
		db,
		account.id,
		createAccountState({
			accountRetryAfter: until,
			models: new Map([
				[modelId("vendor/model/x"), createModelState({ retryAfter: until, reason: "quota" })],
				[modelId("other"), createModelState({ retryAfter: until, reason: "not_found" })],
			]),
		}),
		NOW,
	);

	const noModel = await app.inject({ method: "POST", url: `/api/accounts/${account.id}/models/clear` });
	assert.equal(noModel.statusCode, 400);

	const res = await app.inject({
		method: "POST",
		url: `/api/accounts/${account.id}/models/clear?model=${encodeURIComponent("vendor/model/x")}`,
	});
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.json(), { cleared: true });

	const [view] = await accounts(app, "nvidia");
	assert.deepEqual(
		view.models.map((m) => m.model),
		["other"],
	);
	// The account-level bench is untouched.
	assert.ok(view.bench);

	const missing = await app.inject({ method: "POST", url: "/api/accounts/nope/models/clear?model=x" });
	assert.equal(missing.statusCode, 404);
});

test("POST models/sync discovers models and PATCH models toggles one", async (t) => {
	const executor = stubExecutor("nvidia", () => {
		throw new Error("not used");
	}, { models: ["model/b", "model/a"] });
	const { app, db, secrets } = await makeApp(t, new Map([[executor.provider, executor]]));
	const account = addAccount(db, secrets, { id: "nvidia--models", provider: "nvidia" });

	const synced = await app.inject({ method: "POST", url: `/api/accounts/${account.id}/models/sync` });
	assert.equal(synced.statusCode, 200);
	assert.deepEqual((await accounts(app, "nvidia"))[0]?.availableModels, [
		{ model: "model/a", enabled: true },
		{ model: "model/b", enabled: true },
	]);

	const toggled = await app.inject({
		method: "PATCH",
		url: `/api/accounts/${account.id}/models`,
		payload: { model: "model/a", enabled: false },
	});
	assert.equal(toggled.statusCode, 200);
	assert.deepEqual((await accounts(app, "nvidia"))[0]?.availableModels, [
		{ model: "model/a", enabled: false },
		{ model: "model/b", enabled: true },
	]);
	assert.deepEqual((await accounts(app, "nvidia"))[0]?.availableModels, [
		{ model: "model/a", enabled: false },
		{ model: "model/b", enabled: true },
	]);
});

test("model toggle validates input and only changes synced models", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const account = addAccount(db, secrets, { id: "nvidia--model-validation", provider: "nvidia" });
	for (const payload of [{}, { model: "" }, { model: "m" }, { model: "m", enabled: "yes" }, { model: "m", enabled: true, extra: 1 }]) {
		const res = await app.inject({ method: "PATCH", url: `/api/accounts/${account.id}/models`, payload });
		assert.equal(res.statusCode, 400, JSON.stringify(payload));
	}
	const missingModel = await app.inject({
		method: "PATCH",
		url: `/api/accounts/${account.id}/models`,
		payload: { model: "m", enabled: false },
	});
	assert.equal(missingModel.statusCode, 404);
	const missingAccount = await app.inject({
		method: "PATCH",
		url: "/api/accounts/nope/models",
		payload: { model: "m", enabled: false },
	});
	assert.equal(missingAccount.statusCode, 404);
});

test("model sync reports an upstream failure without replacing the saved catalog", async (t) => {
	const base = stubExecutor("nvidia", () => {
		throw new Error("not used");
	});
	const executor: Executor = {
		...base,
		async listModels() {
			throw new Error("model listing failed with HTTP 401");
		},
	};
	const { app, db, secrets } = await makeApp(t, new Map([[executor.provider, executor]]));
	const account = addAccount(db, secrets, { id: "nvidia--sync-error", provider: "nvidia" });
	const res = await app.inject({ method: "POST", url: `/api/accounts/${account.id}/models/sync` });
	assert.equal(res.statusCode, 502);
	assert.match(res.body, /HTTP 401/);
	assert.deepEqual((await accounts(app, "nvidia"))[0]?.availableModels, []);
});

test("accounts for OAuth providers report masked metadata, never tokens", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	upsertProvider(db, { id: "claude-code" });
	upsertAccount(
		db,
		createAccount({
			id: "claude-code--oauth",
			provider: "claude-code",
			label: "me@example.com",
			secret: secrets.seal(
				JSON.stringify({
					kind: "oauth",
					accessToken: "oauth-access-secret",
					refreshToken: "oauth-refresh-secret",
					expiresAt: NOW + 3600_000,
					meta: { email: "me@example.com" },
				}),
			),
		}),
	);
	const [view] = await accounts(app, "claude-code");
	assert.deepEqual(view.credential, { kind: "oauth", email: "me@example.com", expiresAt: NOW + 3600_000 });
	const body = JSON.stringify(view);
	assert.ok(!body.includes("oauth-access-secret"));
	assert.ok(!body.includes("oauth-refresh-secret"));
});
