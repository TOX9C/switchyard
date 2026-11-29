import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccount } from "../../src/domain/account.ts";
import { modelId } from "../../src/domain/ids.ts";
import { ACCOUNT_REASONS, MODEL_REASONS, createAccountState, createModelState, type AccountReason, type ModelReason } from "../../src/domain/state.ts";
import {
	deleteAccount,
	getAccount,
	listAccountsByProvider,
	loadAccountState,
	saveAccountState,
	upsertAccount,
} from "../../src/storage/accounts.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import * as accountStorage from "../../src/storage/accounts.ts";

function setup() {
	const db = openDb(":memory:");
	upsertProvider(db, { id: "nvidia" }, 1);
	upsertProvider(db, { id: "agy" }, 1);
	return db;
}

test("accounts round-trip and delete", () => {
	const db = setup();
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: Buffer.alloc(32, 3).toString("base64") });
	const account = createAccount({
		id: "key-1",
		provider: "nvidia",
		label: "NIM key 1",
		priority: 2,
		enabled: true,
		secret: box.seal("nvapi-plain-secret"),
	});
	const stored = upsertAccount(db, account, 1000);
	assert.deepEqual(stored, account);
	assert.notEqual(stored, account);

	const raw = db.prepare("SELECT secret_sealed FROM accounts WHERE id = ?").get("key-1") as Record<string, unknown>;
	assert.equal(typeof raw.secret_sealed, "string");
	assert.ok(!String(raw.secret_sealed).includes("nvapi-plain-secret"));
	assert.equal(box.open(String(raw.secret_sealed)), "nvapi-plain-secret");

	const second = createAccount({
		id: "key-2",
		provider: "nvidia",
		label: "NIM key 2",
		priority: 1,
		enabled: false,
		secret: box.seal("second-secret"),
	});
	upsertAccount(db, second, 1001);
	assert.deepEqual(listAccountsByProvider(db, "nvidia").map((a) => a.id), ["key-2", "key-1"]);

	const updated = createAccount({ ...account, label: "renamed", priority: 0, enabled: false, secret: box.seal("rotated") });
	upsertAccount(db, updated, 1002);
	assert.deepEqual(getAccount(db, "key-1"), updated);

	assert.equal(deleteAccount(db, "key-1"), true);
	assert.equal(getAccount(db, "key-1"), null);
	assert.equal(deleteAccount(db, "key-1"), false);
	db.close();
});

test("account state round-trips account and per-model state", () => {
	const db = setup();
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: Buffer.alloc(32, 4).toString("base64") });
	const account = createAccount({
		id: "agy-1",
		provider: "agy",
		label: "Antigravity 1",
		secret: box.seal("oauth"),
	});
	upsertAccount(db, account, 1);

	const modelA = modelId("gemini-3.8-flash-high");
	const modelB = modelId("gemini-2.5-flash");
	const state = createAccountState({
		accountRetryAfter: 5000,
		accountReason: "unauthorized",
		models: new Map([
			[modelA, createModelState({
				retryAfter: 61000,
				backoffLevel: 3,
				reason: "quota",
				lastError: { status: 429, summary: "quota exceeded" },
			})],
			[modelB, createModelState({ reason: "not_found", lastError: { status: 404, summary: "missing" } })],
		]),
	});
	saveAccountState(db, account.id, state, 2000);

	const loaded = loadAccountState(db, account.id);
	assert.deepEqual(loaded, state);
	assert.notEqual(loaded, state);
	assert.notEqual(loaded.models, state.models);
	assert.notEqual(loaded.models.get(modelA), state.models.get(modelA));

	const cleared = createAccountState({ models: new Map() });
	saveAccountState(db, account.id, cleared, 3000);
	assert.deepEqual(loadAccountState(db, account.id), cleared);
	db.close();
});

test("model sync stores a sorted, de-duplicated catalog enabled by default", () => {
	const db = setup();
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: Buffer.alloc(32, 3).toString("base64") });
	const account = createAccount({ id: "key-models", provider: "nvidia", label: "models", secret: box.seal("s") });
	upsertAccount(db, account, 1);
	assert.equal(typeof accountStorage.syncAccountModels, "function");

	accountStorage.syncAccountModels(db, account.id, [modelId("model/b"), modelId("model/a"), modelId("model/a")], 2);

	assert.deepEqual(accountStorage.listAccountModels(db, account.id), [
		{ model: modelId("model/a"), enabled: true },
		{ model: modelId("model/b"), enabled: true },
	]);
	db.close();
});

test("model toggles survive resyncs and health-state writes", () => {
	const db = setup();
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: Buffer.alloc(32, 3).toString("base64") });
	const account = createAccount({ id: "key-toggle", provider: "nvidia", label: "toggle", secret: box.seal("s") });
	upsertAccount(db, account, 1);
	accountStorage.syncAccountModels(db, account.id, [modelId("model/a"), modelId("model/b")], 2);
	assert.equal(typeof accountStorage.setAccountModelEnabled, "function");

	assert.equal(accountStorage.setAccountModelEnabled(db, account.id, modelId("model/a"), false, 3), true);
	assert.equal(accountStorage.setAccountModelEnabled(db, account.id, modelId("missing"), false, 3), false);
	accountStorage.syncAccountModels(db, account.id, [modelId("model/a"), modelId("model/c")], 4);
	saveAccountState(db, account.id, createAccountState({ accountRetryAfter: 50, accountReason: "unauthorized" }), 5);

	assert.deepEqual(accountStorage.listAccountModels(db, account.id), [
		{ model: modelId("model/a"), enabled: false },
		{ model: modelId("model/c"), enabled: true },
	]);
	db.close();
});

test("every model and account reason survives a save and load", () => {
	const db = setup();
	const box = loadSecretBox({ SWITCHYARD_SECRET_KEY: Buffer.alloc(32, 3).toString("base64") });
	const account = createAccount({ id: "key-r", provider: "nvidia", label: "r", secret: box.seal("s") });
	upsertAccount(db, account, 1);
	for (const accountReason of ACCOUNT_REASONS) {
		const models = new Map(
			[...MODEL_REASONS].map((reason) => [modelId(`m-${reason}`), createModelState({ reason: reason as ModelReason })] as const),
		);
		const state = createAccountState({ accountRetryAfter: 10, accountReason: accountReason as AccountReason, models });
		saveAccountState(db, account.id, state, 2);
		assert.deepEqual(loadAccountState(db, account.id), state);
	}
	db.close();
});
