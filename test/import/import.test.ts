import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { listAccountsByProvider } from "../../src/storage/accounts.ts";
import { listProviders } from "../../src/storage/providers.ts";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { getSetting, putSetting } from "../../src/storage/settings.ts";
import { runImport } from "../../scripts/import-switchyard/main.ts";

const OLD_SCHEMA_SQL = readFileSync(
	fileURLToPath(new URL("./old-schema.sql", import.meta.url)),
	"utf8",
);

const OLD_KEY = Buffer.alloc(32, 7);
const NEW_KEY_B64 = Buffer.alloc(32, 11).toString("base64");
const IMPORT_CLI = fileURLToPath(new URL("../../scripts/import-switchyard/main.ts", import.meta.url));

function startup(dir: string) {
	return spawnSync(process.execPath, [IMPORT_CLI, "--startup", dir], {
		env: { ...process.env, SWITCHYARD_SECRET_KEY: NEW_KEY_B64 },
		encoding: "utf8",
	});
}

function startupFixture(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-startup-import-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const fromDb = join(dir, "direct.sqlite");
	const dbPath = join(dir, "switchyard.db");
	const keyPath = join(dir, "secret.key");
	const pendingPath = `${dbPath}.import-pending`;
	buildOldDb(fromDb);
	writeFileSync(keyPath, OLD_KEY, { mode: 0o600 });
	return { dir, fromDb, dbPath, keyPath, pendingPath };
}

function oldSeal(plain: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", OLD_KEY, iv);
	const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return ["v1", iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
}

function buildOldDb(path: string): void {
	const db = new DatabaseSync(path);
	db.exec(OLD_SCHEMA_SQL);
	const insProvider = db.prepare(
		"INSERT INTO providers(id, name, kind, base_url, default_upstream_protocol) VALUES(?, ?, ?, ?, ?)",
	);
	insProvider.run("nvidia", "NVIDIA NIM", "builtin", "https://integrate.api.nvidia.com/v1", "openai-chat");
	insProvider.run("antigravity", "Antigravity", "builtin", "https://daily-cloudcode-pa.googleapis.com", "antigravity");
	insProvider.run("amd", "AMD", "openai-compatible", "https://example.com/v1", "openai-chat");

	const insConnection = db.prepare(
		"INSERT INTO connections(id, provider_id, connection_id, label, key_policy, proxy) VALUES(?, ?, ?, ?, ?, ?)",
	);
	insConnection.run("nvidia/main", "nvidia", "main", "NIM main", null, "inherit");
	insConnection.run("antigravity/personal", "antigravity", "personal", "Personal", null, "inherit");
	insConnection.run("amd/default", "amd", "default", "AMD default", null, "inherit");

	const insCredential = db.prepare(
		`INSERT INTO credentials(key, connection_id, id, label, credential_ref, priority, enabled, secret)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	const cred = (
		connKey: string,
		connId: string,
		id: string,
		label: string,
		ref: string,
		priority: number,
		enabled: number,
		secret: string | null,
	) =>
		insCredential.run(
			`${connKey}/${id}`,
			connKey,
			id,
			label,
			ref,
			priority,
			enabled,
			secret === null ? null : oldSeal(secret),
		);

	cred("nvidia/main", "main", "key-a", "Key A", "api-key", 0, 1, "nvapi-secret-a");
	cred("nvidia/main", "main", "key-b", "", "api-key", 5, 0, "nvapi-secret-b");
	cred(
		"antigravity/personal",
		"personal",
		"oauth",
		"oauth",
		"oauth",
		1,
		1,
		JSON.stringify({
			accessToken: "agy-access",
			refreshToken: "agy-refresh",
			expiresAt: 1_800_000_000_000,
			projectId: "proj-123",
			email: "user@example.com",
		}),
	);
	cred("amd/default", "default", "key-1", "AMD key", "api-key", 2, 1, "amd-secret-1");
	cred("amd/default", "default", "key-empty", "No secret", "api-key", 3, 1, null);

	db.close();
}

function env(): NodeJS.ProcessEnv {
	return {
		OLD_SECRET_KEY: OLD_KEY.toString("hex"),
		SWITCHYARD_SECRET_KEY: NEW_KEY_B64,
	};
}

function dumpTables(dbPath: string): Record<string, unknown> {
	const db = new DatabaseSync(dbPath, { readOnly: true });
	const out: Record<string, unknown> = {};
	for (const table of ["providers", "accounts", "settings", "account_state", "account_model_state", "daily_usage", "hourly_usage"]) {
		out[table] = db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all();
	}
	db.close();
	return out;
}

test("imports providers, accounts and credentials from the old database", async () => {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-import-"));
	try {
		const oldDb = join(dir, "old.db");
		const toDir = join(dir, "new-data");
		buildOldDb(oldDb);

		const counts = await runImport({ fromDb: oldDb, toDir, env: env() });
		assert.ok(counts);
		// "amd" is a dropped provider: its provider row, config and both
		// credential rows are skipped; usage history still imports verbatim.
		assert.deepEqual(counts.providers, { total: 3, inserted: 2, unchanged: 0, skipped: 1 });
		assert.deepEqual(counts.accounts, {
			total: 5,
			inserted: 3,
			unchanged: 0,
			skippedNoSecret: 0,
			skippedProvider: 2,
		});

		const db = new DatabaseSync(join(toDir, "switchyard.db"), { readOnly: true });
		const providers = listProviders(db);
		assert.deepEqual(
			providers.map((p) => [p.id, p.label, p.enabled]),
			[
				["antigravity", "Antigravity", true],
				["nvidia", "NVIDIA NIM", true],
			],
		);

		assert.equal(getSetting(db, "provider_alias.agy"), "antigravity");
		assert.equal(getSetting(db, "provider_config.amd"), null);
		assert.equal(getSetting(db, "provider_config.nvidia"), null);
		assert.equal(getSetting(db, "provider_config.antigravity"), null);

		const box = loadSecretBox(env());
		const credentials = new Map<string, unknown>();
		for (const provider of ["nvidia", "antigravity"]) {
			for (const account of listAccountsByProvider(db, provider)) {
				credentials.set(account.id, JSON.parse(box.open(account.secret)));
				const raw = db
					.prepare("SELECT secret_sealed FROM accounts WHERE id = ?")
					.get(account.id) as Record<string, unknown>;
				assert.equal(typeof raw.secret_sealed, "string");
				for (const plain of ["nvapi-secret", "agy-access", "agy-refresh", "amd-secret", "user@example.com", "proj-123"]) {
					assert.ok(!(raw.secret_sealed as string).includes(plain), `sealed row leaks ${plain}`);
				}
			}
		}

		assert.equal(credentials.size, 3);
		assert.deepEqual(credentials.get("nvidia--main--key-a"), { kind: "api-key", key: "nvapi-secret-a" });
		assert.deepEqual(credentials.get("nvidia--main--key-b"), { kind: "api-key", key: "nvapi-secret-b" });
		assert.deepEqual(credentials.get("antigravity--personal--oauth"), {
			kind: "oauth",
			accessToken: "agy-access",
			refreshToken: "agy-refresh",
			expiresAt: 1_800_000_000_000,
			meta: { project_id: "proj-123", email: "user@example.com" },
		});

		const keyB = listAccountsByProvider(db, "nvidia").find((a) => a.id === "nvidia--main--key-b");
		assert.ok(keyB !== undefined);
		// Flat priority: the old per-credential ordering (0..5) is dropped.
		assert.equal(keyB.priority, 1);
		assert.equal(keyB.enabled, false);
		assert.equal(keyB.label, "NIM main");
		db.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("repeat import is a no-op even after an operator changes imported data", async () => {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-import-"));
	try {
		const oldDb = join(dir, "old.db");
		const toDir = join(dir, "new-data");
		buildOldDb(oldDb);

		await runImport({ fromDb: oldDb, toDir, env: env() });
		const dbPath = join(toDir, "switchyard.db");
		const db = new DatabaseSync(dbPath);
		db.exec("UPDATE providers SET label = 'Operator NVIDIA', enabled = 0 WHERE id = 'nvidia'");
		putSetting(db, "provider_alias.agy", "operator-choice");
		db.close();
		const before = dumpTables(dbPath);

		assert.equal(await runImport({ fromDb: oldDb, toDir, env: {} }), null);

		const after = dumpTables(dbPath);
		assert.deepEqual(after, before);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("imports quota_history into quota_samples", async () => {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-import-quota-"));
	try {
		const oldDb = join(dir, "old.db");
		const toDir = join(dir, "new-data");
		buildOldDb(oldDb);

		const old = new DatabaseSync(oldDb);
		const ins = old.prepare(
			"INSERT INTO quota_history(pool_id, connection_key, at, fraction) VALUES(?, ?, ?, ?)",
		);
		const t1 = 1_800_000_000_000;
		const t2 = t1 + 3_600_000;
		// key-a is the first enabled credential on nvidia/main; key-b is disabled.
		ins.run("nvidia:weekly", "nvidia/main", t1, 0.75);
		ins.run("antigravity:gemini", "antigravity/personal", t2, 0.5);
		ins.run("opencode:monthly", "missing/conn", t2, 0.9);
		old.close();

		const counts = await runImport({ fromDb: oldDb, toDir, env: env() });
		assert.ok(counts);
		assert.deepEqual(counts.quota, { total: 3, inserted: 2, skippedNoAccount: 1 });

		const db = new DatabaseSync(join(toDir, "switchyard.db"), { readOnly: true });
		const rows = (
			db
				.prepare(
					"SELECT provider_id, account_id, pool, used_fraction, remaining, reset_at FROM quota_samples ORDER BY pool, at",
				)
				.all() as Array<Record<string, unknown>>
		).map((r) => ({ ...r }));
		assert.deepEqual(rows, [
			{
				provider_id: "antigravity",
				account_id: "antigravity--personal--oauth",
				pool: "antigravity:gemini",
				used_fraction: 0.5,
				remaining: 0.5,
				reset_at: null,
			},
			{
				provider_id: "nvidia",
				account_id: "nvidia--main--key-a",
				pool: "nvidia:weekly",
				used_fraction: 0.25,
				remaining: 0.75,
				reset_at: null,
			},
		]);
		db.close();

		assert.equal(await runImport({ fromDb: oldDb, toDir, env: env() }), null);
		const db2 = new DatabaseSync(join(toDir, "switchyard.db"), { readOnly: true });
		const n = (db2.prepare("SELECT COUNT(*) AS n FROM quota_samples").get() as { n: number }).n;
		db2.close();
		assert.equal(n, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("startup retries a rolled-back import without changing the legacy files", (t) => {
	const { dir, fromDb, dbPath, keyPath, pendingPath } = startupFixture(t);
	const old = new DatabaseSync(fromDb);
	old.exec("UPDATE credentials SET secret = 'invalid' WHERE key = 'nvidia/main/key-b'");
	old.close();
	const brokenLegacy = readFileSync(fromDb);
	const failed = startup(dir);
	assert.equal(failed.status, 1, failed.stderr);
	assert.match(failed.stderr, /unrecognized old sealed secret format/);
	assert.deepEqual(readFileSync(fromDb), brokenLegacy);
	assert.ok(existsSync(pendingPath));
	const tables = dumpTables(dbPath);
	assert.deepEqual(tables.providers, []);
	assert.deepEqual(tables.accounts, []);
	assert.deepEqual(tables.settings, []);

	const repair = new DatabaseSync(fromDb);
	repair.prepare("UPDATE credentials SET secret = ? WHERE key = 'nvidia/main/key-b'").run(oldSeal("nvapi-secret-b"));
	repair.close();
	const legacy = readFileSync(fromDb);
	const retried = startup(dir);
	assert.equal(retried.status, 0, retried.stderr);
	assert.match(retried.stdout, /import-switchyard summary/);
	assert.equal(existsSync(pendingPath), false);
	assert.deepEqual(readFileSync(fromDb), legacy);
	assert.deepEqual(readFileSync(keyPath), OLD_KEY);
	const db = new DatabaseSync(dbPath, { readOnly: true });
	assert.equal(listAccountsByProvider(db, "nvidia").length, 2);
	db.close();
});

test("startup cannot resume an interrupted explicit import from a different source", async (t) => {
	const { dir, fromDb, dbPath } = startupFixture(t);
	const explicitSource = join(dir, "alternate.sqlite");
	buildOldDb(explicitSource);
	using old = new DatabaseSync(explicitSource);
	old.exec("UPDATE credentials SET secret = 'invalid' WHERE key = 'nvidia/main/key-b'");
	await assert.rejects(runImport({ fromDb: explicitSource, toDir: dir, env: env() }), /unrecognized old sealed secret/);
	const wrongSource = startup(dir);
	assert.equal(wrongSource.status, 1, wrongSource.stderr);
	assert.match(wrongSource.stderr, /pending.*different source/);
	assert.deepEqual(dumpTables(dbPath).providers, []);
	assert.ok(existsSync(fromDb));
	old.prepare("UPDATE credentials SET secret = ? WHERE key = 'nvidia/main/key-b'").run(oldSeal("nvapi-secret-b"));
	assert.equal((await runImport({ fromDb: explicitSource, toDir: dir, env: env() }))?.accounts.inserted, 3);
});

test("startup handles interruption before database creation and after SQLite commit", async (t) => {
	const { dir, fromDb, dbPath, keyPath, pendingPath } = startupFixture(t);
	// Ownership was published with its input paths, but no target exists yet.
	mkdirSync(pendingPath);
	const fromLogs = join(dir, "logs.sqlite");
	writeFileSync(join(pendingPath, "inputs.json"), JSON.stringify({ fromDb, fromLogs, logsRequired: false }));
	new DatabaseSync(fromLogs).close();
	const withLogs = runImport({ fromDb, fromLogs, toDir: dir, env: env() });
	await assert.rejects(withLogs, /started without a logs database/);
	const first = startup(dir);
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, /import-switchyard summary/);
	const db = new DatabaseSync(dbPath);
	db.exec("UPDATE providers SET label = 'Operator NVIDIA', enabled = 0 WHERE id = 'nvidia'");
	db.close();
	const before = dumpTables(dbPath);

	// SQLite committed but marker cleanup did not run. No legacy key available.
	mkdirSync(pendingPath);
	rmSync(keyPath);
	for (let i = 0; i < 2; i++) {
		const again = startup(dir);
		assert.equal(again.status, 0, again.stderr);
		assert.doesNotMatch(again.stdout, /import-switchyard summary/);
		assert.deepEqual(dumpTables(dbPath), before);
		assert.equal(existsSync(pendingPath), false);
	}
});

test("startup preserves an unmarked settings-only install without a legacy key", (t) => {
	const { dir, dbPath, keyPath, pendingPath } = startupFixture(t);
	const db = openDb(dbPath);
	putSetting(db, "provider_alias.agy", "operator-choice");
	db.close();
	const before = dumpTables(dbPath);
	rmSync(keyPath);
	const result = startup(dir);
	assert.equal(result.status, 0, result.stderr);
	assert.doesNotMatch(result.stdout, /import-switchyard summary/);
	assert.deepEqual(dumpTables(dbPath), before);
	assert.equal(existsSync(pendingPath), false);
});

test("startup refuses an unmarked schema-only target while legacy data is present", (t) => {
	const { dir, fromDb, dbPath, pendingPath } = startupFixture(t);
	openDb(dbPath).close();
	const before = readFileSync(dbPath);
	const result = startup(dir);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /unmarked.*schema-only/);
	assert.deepEqual(readFileSync(dbPath), before);
	assert.equal(existsSync(pendingPath), false);

	rmSync(fromDb);
	const noLegacy = startup(dir);
	assert.equal(noLegacy.status, 0, noLegacy.stderr);
	assert.deepEqual(readFileSync(dbPath), before);
});

test("startup does not import over data in an incomplete marked target", (t) => {
	const { dir, dbPath, pendingPath } = startupFixture(t);
	mkdirSync(pendingPath);
	const db = openDb(dbPath);
	putSetting(db, "provider_alias.agy", "operator-choice");
	db.close();
	const before = dumpTables(dbPath);
	const result = startup(dir);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /pending.*contains data/);
	assert.deepEqual(dumpTables(dbPath), before);
	assert.ok(existsSync(pendingPath));
});

test("startup does not start fresh when a pending import loses its source", (t) => {
	const { dir, fromDb, dbPath, pendingPath } = startupFixture(t);
	mkdirSync(pendingPath);
	rmSync(fromDb);
	const result = startup(dir);
	assert.equal(result.status, 1, result.stderr);
	assert.match(result.stderr, /legacy database.*missing/);
	assert.ok(existsSync(pendingPath));
	assert.equal(existsSync(dbPath), false);
});

test("startup refuses to finish a pending import after its legacy logs disappear", (t) => {
	const { dir, fromDb, dbPath, pendingPath } = startupFixture(t);
	const logsPath = join(dir, "logs.sqlite");
	new DatabaseSync(logsPath).close();
	using old = new DatabaseSync(fromDb);
	old.exec("UPDATE credentials SET secret = 'invalid' WHERE key = 'nvidia/main/key-b'");
	const first = startup(dir);
	assert.match(first.stderr, /unrecognized old sealed secret/);
	old.prepare("UPDATE credentials SET secret = ? WHERE key = 'nvidia/main/key-b'").run(oldSeal("nvapi-secret-b"));
	rmSync(logsPath);
	const retried = startup(dir);
	assert.equal(retried.status, 1, retried.stderr);
	assert.match(retried.stderr, /legacy logs.*missing/);
	assert.ok(existsSync(pendingPath));
	assert.deepEqual(dumpTables(dbPath).providers, []);
});

test("startup does not claim a new data directory without legacy data", (t) => {
	const { dir, fromDb, dbPath, pendingPath } = startupFixture(t);
	rmSync(fromDb);
	const result = startup(dir);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(existsSync(pendingPath), false);
	assert.equal(existsSync(dbPath), false);
});

test("an import with no legacy rows is still complete on the next startup", (t) => {
	const { dir, fromDb, dbPath, keyPath } = startupFixture(t);
	const old = new DatabaseSync(fromDb);
	old.exec("DELETE FROM credentials; DELETE FROM connections; DELETE FROM providers");
	old.close();
	const first = startup(dir);
	assert.equal(first.status, 0, first.stderr);
	assert.match(first.stdout, /import-switchyard summary/);
	assert.deepEqual(dumpTables(dbPath).providers, []);

	rmSync(keyPath);
	const again = startup(dir);
	assert.equal(again.status, 0, again.stderr);
	assert.doesNotMatch(again.stdout, /import-switchyard summary/);
});
