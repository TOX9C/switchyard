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
