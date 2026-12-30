import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { buildApp } from "./app.ts";
import { createAccount } from "../domain/account.ts";
import { loadSecretBox } from "../storage/secrets.ts";
import { openDb } from "../storage/db.ts";
import { upsertAccount } from "../storage/accounts.ts";
import { upsertProvider } from "../storage/providers.ts";
import { insertQuotaSamples } from "../quota/store.ts";
import { createCallRecorder } from "../logs/recorder.ts";
import { createBindingCache } from "../routing/bindings.ts";

function setup(): { dir: string; db: DatabaseSync; secrets: ReturnType<typeof loadSecretBox>; dataDir: string } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-management-"));
	const db = openDb(join(dir, "switchyard.sqlite"));
	return { dir, db, secrets: loadSecretBox({ SWITCHYARD_SECRET_KEY: "ab".repeat(32) }), dataDir: join(dir, "data") };
}

async function makeManagementApp() {
	const state = setup();
	upsertProvider(state.db, { id: "codex" });
	const account = upsertAccount(state.db, createAccount({
		id: "codex-a",
		provider: "codex",
		label: "Codex A",
		secret: state.secrets.seal(JSON.stringify({
			kind: "oauth",
			accessToken: "token",
			refreshToken: null,
			expiresAt: null,
			meta: { email: "a@example.com", account_id: "workspace-a" },
		})),
	}));
	const at = 1_800_000_000_000;
	insertQuotaSamples(state.db, "codex", account.id, at, [
		{ pool: "codex:codex:5h", model: null, usedFraction: 1, remaining: 0, limit: null, resetAt: at + 60_000 },
		{ pool: "codex:codex:weekly", model: null, usedFraction: 0.25, remaining: 0.75, limit: null, resetAt: at + 86_400_000 },
	]);
	const app = await buildApp({
		db: state.db,
		secrets: state.secrets,
		executors: new Map(),
		recorder: createCallRecorder({ db: state.db, dataDir: state.dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir: state.dataDir,
		managementKey: "test-management-key",
		now: () => at,
		quotaSampler: {
			tick: async () => ({ status: "completed", accounts: 0, windows: 0, errors: [] }),
			checkAccount: async () => undefined,
			lastFailure: () => undefined,
		},
	});
	return { ...state, app };
}

test("T3 management auth-files lists Codex identities without credentials", async (t) => {
	const { app, db, dir } = await makeManagementApp();
	t.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
	const unauthorized = await app.inject({ method: "GET", url: "/v0/management/auth-files" });
	assert.equal(unauthorized.statusCode, 401);
	const response = await app.inject({
		method: "GET",
		url: "/v0/management/auth-files",
		headers: { authorization: "Bearer test-management-key" },
	});
	assert.equal(response.statusCode, 200);
	assert.deepEqual(response.json(), {
		files: [{ id: "Codex A", auth_index: "codex-a", provider: "codex", disabled: false, id_token: { chatgpt_account_id: "workspace-a" } }],
	});
});

test("T3 management models route is available for the configured Codex pool", async (t) => {
	const { app, db, dir } = await makeManagementApp();
	t.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
	const response = await app.inject({
		method: "GET",
		url: "/v0/management/auth-files/models?name=Codex%20A",
		headers: { authorization: "Bearer test-management-key" },
	});
	assert.equal(response.statusCode, 200);
	assert.deepEqual(response.json(), { models: [] });
});

test("T3 management api-call answers the reset-credits probe", async (t) => {
	const { app, db, dir } = await makeManagementApp();
	t.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
	const response = await app.inject({
		method: "POST",
		url: "/v0/management/api-call",
		headers: { authorization: "Bearer test-management-key", "content-type": "application/json" },
		payload: {
			auth_index: "codex-a",
			method: "GET",
			url: "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits",
		},
	});
	assert.equal(response.statusCode, 200);
	assert.deepEqual(response.json(), { status_code: 200, body: JSON.stringify({ credits: [] }) });
});

test("T3 management api-call returns Codex usage windows", async (t) => {
	const { app, db, dir } = await makeManagementApp();
	t.after(async () => { await app.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
	const response = await app.inject({
		method: "POST",
		url: "/v0/management/api-call",
		headers: { authorization: "Bearer test-management-key", "content-type": "application/json" },
		payload: {
			auth_index: "codex-a",
			method: "GET",
			url: "https://chatgpt.com/backend-api/wham/usage",
			header: { authorization: "Bearer $TOKEN$" },
		},
	});
	assert.equal(response.statusCode, 200);
	const body = response.json() as { status_code: number; body: string };
	assert.equal(body.status_code, 200);
	assert.deepEqual(JSON.parse(body.body), {
		rate_limit: {
			primary_window: { used_percent: 100, limit_window_seconds: 18_000, reset_at: 1_800_000_060 },
			secondary_window: { used_percent: 25, limit_window_seconds: 604_800, reset_at: 1_800_086_400 },
		},
	});
});
