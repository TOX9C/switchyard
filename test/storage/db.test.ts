import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createAccount } from "../../src/domain/account.ts";
import { migrate, openDb } from "../../src/storage/db.ts";
import { getAccount, upsertAccount } from "../../src/storage/accounts.ts";
import { getProvider, listProviders, upsertProvider } from "../../src/storage/providers.ts";
import { getSetting, putSetting } from "../../src/storage/settings.ts";

const MIGRATIONS = readdirSync(new URL("../../src/storage/migrations/", import.meta.url))
	.filter((name) => name.endsWith(".sql"))
	.sort();

test("migrations apply once and are idempotent", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-db-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "switchyard.sqlite");

	const db = openDb(path);
	migrate(db);
	let rows = db.prepare("SELECT name FROM schema_migrations ORDER BY name").all() as Record<string, unknown>[];
	assert.deepEqual(rows.map((row) => row.name), MIGRATIONS);
	db.close();

	const reopened = openDb(path);
	migrate(reopened);
	rows = reopened.prepare("SELECT name FROM schema_migrations ORDER BY name").all() as Record<string, unknown>[];
	assert.deepEqual(rows.map((row) => row.name), MIGRATIONS);
	reopened.close();
});

test("migration 006_flat_priority flattens existing account priorities to 1", () => {
	const db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
	const dir = fileURLToPath(new URL("../../src/storage/migrations/", import.meta.url));
	const files = readdirSync(dir)
		.filter((name) => name.endsWith(".sql"))
		.sort();
	for (const file of files.filter((name) => name !== "006_flat_priority.sql")) {
		db.exec(readFileSync(join(dir, file), "utf8"));
		db.prepare("INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)").run(file, 0);
	}
	upsertProvider(db, { id: "nvidia" }, 1);
	upsertAccount(db, createAccount({ id: "k1", provider: "nvidia", label: "k1", priority: 5, secret: "s" }), 1);
	upsertAccount(db, createAccount({ id: "k2", provider: "nvidia", label: "k2", priority: -2, secret: "s" }), 1);

	migrate(db);

	assert.equal(getAccount(db, "k1")?.priority, 1);
	assert.equal(getAccount(db, "k2")?.priority, 1);
	db.close();
});

test("provider route migration clears only cooldowns from a changed legacy protocol", () => {
	using db = new DatabaseSync(":memory:");
	db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)");
	const dir = fileURLToPath(new URL("../../src/storage/migrations/", import.meta.url));
	for (const file of MIGRATIONS.filter((name) => name !== "010_provider_config_revision.sql")) {
		db.exec(readFileSync(join(dir, file), "utf8"));
		db.prepare("INSERT INTO schema_migrations VALUES (?, 0)").run(file);
	}
	for (const id of ["changed", "unchanged"]) {
		db.prepare("INSERT INTO providers (id, default_protocol, created_at, updated_at) VALUES (?, 'gemini', 0, 0)").run(id);
		putSetting(db, `provider_config.${id}`, { baseUrl: "https://example.test/v1", protocol: id === "changed" ? "openai-chat" : "gemini" });
		upsertAccount(db, createAccount({ id, provider: id, label: id, secret: "synthetic" }));
		db.prepare("INSERT INTO account_state (account_id, account_retry_after, updated_at) VALUES (?, 10000, 0)").run(id);
		db.prepare("INSERT INTO account_model_state (account_id, model, retry_after, updated_at) VALUES (?, 'model', 10000, 0)").run(id);
	}
	migrate(db);
	assert.deepEqual(db.prepare("SELECT account_id FROM account_state").all().map((r) => r.account_id), ["unchanged"]);
	assert.deepEqual(db.prepare("SELECT account_id FROM account_model_state").all().map((r) => r.account_id), ["unchanged"]);
});

test("providers and settings round-trip", () => {
	const db = openDb(":memory:");
	const provider = upsertProvider(db, { id: "nvidia", label: "NVIDIA", enabled: true }, 1000);
	assert.equal(provider.id, "nvidia");
	assert.equal(provider.createdAt, 1000);

	const updated = upsertProvider(db, { id: "nvidia", label: "NVIDIA NIM", enabled: false }, 2000);
	assert.equal(updated.label, "NVIDIA NIM");
	assert.equal(updated.enabled, false);
	assert.equal(updated.createdAt, 1000);
	assert.equal(updated.updatedAt, 2000);
	assert.deepEqual(getProvider(db, "nvidia"), updated);
	assert.deepEqual(listProviders(db).map((p) => p.id), ["nvidia"]);

	putSetting(db, "routing.strategy", { name: "soonest-reset", value: 3 }, 3000);
	assert.deepEqual(getSetting(db, "routing.strategy"), { name: "soonest-reset", value: 3 });
	assert.equal(getSetting(db, "missing"), null);
	db.close();
});
