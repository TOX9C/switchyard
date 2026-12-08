import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { listAccountsByProvider } from "../../src/storage/accounts.ts";
import { listProviders } from "../../src/storage/providers.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { getSetting } from "../../src/storage/settings.ts";
import { runImport } from "../../scripts/import-switchyard/main.ts";

const OLD_SCHEMA_SQL = readFileSync(
	fileURLToPath(new URL("./old-schema.sql", import.meta.url)),
	"utf8",
);

const OLD_KEY = Buffer.alloc(32, 7);
const NEW_KEY_B64 = Buffer.alloc(32, 11).toString("base64");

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

test("running the import twice changes nothing", async () => {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-import-"));
	try {
		const oldDb = join(dir, "old.db");
		const toDir = join(dir, "new-data");
		buildOldDb(oldDb);

		await runImport({ fromDb: oldDb, toDir, env: env() });
		const dbPath = join(toDir, "switchyard.db");
		const before = dumpTables(dbPath);

		const counts = await runImport({ fromDb: oldDb, toDir, env: env() });
		assert.deepEqual(counts.providers.inserted, 0);
		assert.deepEqual(counts.accounts.inserted, 0);
		assert.deepEqual(counts.accounts.unchanged, 3);
		assert.equal(counts.settings.written, 0);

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

		// Re-running keeps the same rows (INSERT OR IGNORE on the unique key).
		const again = await runImport({ fromDb: oldDb, toDir, env: env() });
		assert.deepEqual(again.quota, { total: 3, inserted: 0, skippedNoAccount: 1 });
		const db2 = new DatabaseSync(join(toDir, "switchyard.db"), { readOnly: true });
		const n = (db2.prepare("SELECT COUNT(*) AS n FROM quota_samples").get() as { n: number }).n;
		db2.close();
		assert.equal(n, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
