import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes, scryptSync, createCipheriv } from "node:crypto";
import { mkdtempSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import type { AddressInfo } from "node:net";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { createRepo, connectionKey, type Repo } from "../../src/storage/repo.ts";
import { buildServer } from "../../src/http/server.ts";
import { createLogStore } from "../../src/logs/store.ts";
import { createGenericAdapter } from "../../src/providers/adapter.ts";
import { AFFINITY_TTL_MS, createAffinityStore } from "../../src/routing/affinity.ts";
import { realSleep } from "../http/helpers.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "scripts/import/omniroute.ts");
const SOURCE_SECRET = "test-source-secret";

// Test-only encrypt helper: same envelope as upstream OmniRoute
// (enc:v1:<iv_hex>:<ct_hex>:<tag_hex>, AES-256-GCM, static salt first).
function enc(plain: string, secret = SOURCE_SECRET): string {
	const key = scryptSync(secret, "omniroute-field-encryption-v1", 32);
	const iv = randomBytes(16);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	return `enc:v1:${iv.toString("hex")}:${ct.toString("hex")}:${cipher.getAuthTag().toString("hex")}`;
}

const SOURCE_SCHEMA = `
CREATE TABLE provider_connections(
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  auth_type TEXT,
  name TEXT,
  email TEXT,
  priority INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  access_token TEXT,
  refresh_token TEXT,
  expires_at TEXT,
  token_expires_at TEXT,
  scope TEXT,
  project_id TEXT,
  test_status TEXT,
  error_code TEXT,
  last_error TEXT,
  last_error_at TEXT,
  last_error_type TEXT,
  last_error_source TEXT,
  backoff_level INTEGER DEFAULT 0,
  rate_limited_until TEXT,
  health_check_interval INTEGER,
  last_health_check_at TEXT,
  last_tested TEXT,
  api_key TEXT,
  id_token TEXT,
  provider_specific_data TEXT,
  expires_in INTEGER,
  display_name TEXT,
  global_priority INTEGER,
  default_model TEXT,
  token_type TEXT,
  consecutive_use_count INTEGER DEFAULT 0,
  rate_limit_protection INTEGER DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE provider_nodes(
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  name TEXT NOT NULL,
  prefix TEXT,
  api_type TEXT,
  base_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE key_value(
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  value TEXT NOT NULL,
  PRIMARY KEY (namespace, key)
);
CREATE TABLE usage_history(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT,
  model TEXT,
  connection_id TEXT,
  api_key_id TEXT,
  api_key_name TEXT,
  tokens_input INTEGER DEFAULT 0,
  tokens_output INTEGER DEFAULT 0,
  tokens_cache_read INTEGER DEFAULT 0,
  tokens_cache_creation INTEGER DEFAULT 0,
  tokens_reasoning INTEGER DEFAULT 0,
  service_tier TEXT DEFAULT 'standard',
  status TEXT,
  success INTEGER DEFAULT 1,
  latency_ms INTEGER DEFAULT 0,
  ttft_ms INTEGER DEFAULT 0,
  error_code TEXT,
  endpoint TEXT,
  timestamp TEXT NOT NULL
);
`;

function makeEnv() {
	const dir = mkdtempSync(join(tmpdir(), "od-import-"));
	const src = new DatabaseSync(join(dir, "source.sqlite"));
	src.exec(SOURCE_SCHEMA);
	const secretFile = join(dir, "source-secret.txt");
	writeFileSync(secretFile, SOURCE_SECRET);
	return {
		dir,
		src,
		secretFile,
		target: join(dir, "direct.sqlite"),
		dataDir: join(dir, "data"),
		cleanup() {
			try {
				src.close();
			} catch {
				// already closed by the test
			}
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

type Env = ReturnType<typeof makeEnv>;

function addConnection(
	db: DatabaseSync,
	over: Partial<Record<string, string | number | null>> & { id: string; provider: string },
): void {
	db.prepare(
		`INSERT INTO provider_connections(id, provider, name, is_active, priority, api_key,
		 access_token, refresh_token, expires_at, token_expires_at, project_id,
		 provider_specific_data, created_at, updated_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '2026-01-01')`,
	).run(
		over.id,
		over.provider,
		over.name ?? null,
		over.is_active ?? 1,
		over.priority ?? 0,
		over.api_key ?? null,
		over.access_token ?? null,
		over.refresh_token ?? null,
		over.expires_at ?? null,
		over.token_expires_at ?? null,
		over.project_id ?? null,
		over.provider_specific_data ?? null,
		over.created_at ?? "2026-01-01",
	);
}

function addUsage(
	db: DatabaseSync,
	over: Partial<Record<string, string | number | null>> & { timestamp: string },
): void {
	db.prepare(
		`INSERT INTO usage_history(provider, model, connection_id, tokens_input,
		 tokens_output, tokens_cache_read, tokens_reasoning, success, endpoint, timestamp,
		 latency_ms, ttft_ms)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		over.provider ?? null,
		over.model ?? "m",
		over.connection_id ?? null,
		over.tokens_input ?? 0,
		over.tokens_output ?? 0,
		over.tokens_cache_read ?? 0,
		over.tokens_reasoning ?? 0,
		over.success ?? 1,
		over.endpoint ?? null,
		over.timestamp,
		over.latency_ms ?? 0,
		over.ttft_ms ?? 0,
	);
}

function runCli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		execFile(
			process.execPath,
			[CLI, ...args],
			{ cwd: ROOT },
			(error, stdout, stderr) => {
				if (error && typeof error.code !== "number") return reject(error);
				resolve({ code: (error as { code?: number } | null)?.code ?? 0, stdout, stderr });
			},
		);
	});
}

function cliArgs(env: Env, extra: string[] = []): string[] {
	return [
		"--source",
		join(env.dir, "source.sqlite"),
		"--target",
		env.target,
		"--data-dir",
		env.dataDir,
		"--source-secret-file",
		env.secretFile,
		...extra,
	];
}

function openTarget(env: Env): { db: DatabaseSync; repo: Repo } {
	const db = openDb(env.target);
	return { db, repo: createRepo(db, loadSecretBox(env.dataDir)) };
}

async function modelsIds(env: Env): Promise<string[]> {
	const { db, repo } = openTarget(env);
	const app = buildServer({
		repo,
		logs: createLogStore(200),
		adapters: { forProvider: () => createGenericAdapter() },
		dispatcher: () => undefined,
		now: () => Date.now(),
		random: () => 0.5,
		sleep: realSleep,
		tz: "UTC",
		allowedHosts: [],
		affinity: createAffinityStore({ ttlMs: AFFINITY_TTL_MS, maxEntries: 10_000, now: Date.now }),
	});
	try {
		await app.listen({ port: 0, host: "127.0.0.1" });
		const port = (app.server.address() as AddressInfo).port;
		const res = await fetch(`http://127.0.0.1:${port}/v1/models`);
		const body = (await res.json()) as { data: { id: string }[] };
		return body.data.map((m) => m.id);
	} finally {
		await app.close();
		db.close();
	}
}

test("totals reconcile exactly", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, {
			id: "c1",
			provider: "nvidia",
			name: "Work Key",
			api_key: enc("nv-key-1"),
		});
		addUsage(env.src, {
			provider: "nvidia",
			connection_id: "c1",
			tokens_input: 100,
			tokens_output: 50,
			tokens_cache_read: 10,
			tokens_reasoning: 5,
			endpoint: "/v1/chat/completions",
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		addUsage(env.src, {
			provider: "nvidia",
			connection_id: "c1",
			tokens_input: 7,
			tokens_output: 3,
			tokens_cache_read: 1,
			tokens_reasoning: 2,
			endpoint: "/v1/messages",
			timestamp: "2026-11-20T11:00:00.000Z",
		});
		addUsage(env.src, {
			provider: "gone",
			connection_id: "old-conn",
			tokens_input: 9,
			tokens_output: 4,
			timestamp: "2026-11-21T09:00:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		assert.match(res.stdout, /requests/);
		assert.match(res.stdout, /\b3\b/);

		const { db, repo } = openTarget(env);
		try {
			const totals = repo.usageTotals("all");
			assert.equal(totals.requests, 3);
			assert.equal(totals.inputTokens, 116);
			assert.equal(totals.outputTokens, 57);
			assert.equal(totals.cachedInputTokens, 11);
			assert.equal(totals.reasoningTokens, 7);
			const legacy = db
				.prepare("SELECT provider_id, connection_id FROM daily_usage WHERE provider_id LIKE 'legacy/%'")
				.all();
			assert.equal(legacy.length, 1);
			assert.equal(String(legacy[0]!.provider_id), "legacy/gone");
			assert.equal(String(legacy[0]!.connection_id), "legacy-connection/old-conn");
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("unsupported provider maps to legacy id and stays non-routable", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, {
			id: "c1",
			provider: "nvidia",
			name: "N",
			api_key: "plain-nv-key",
		});
		addUsage(env.src, {
			provider: "retired",
			model: "old-model",
			tokens_input: 5,
			tokens_output: 2,
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		const ids = await modelsIds(env);
		assert.ok(!ids.some((id) => id.includes("legacy")));

		const { db } = openTarget(env);
		try {
			const row = db
				.prepare("SELECT provider_id, connection_id, provider_label FROM daily_usage")
				.get();
			assert.equal(String(row!.provider_id), "legacy/retired");
			assert.equal(String(row!.connection_id), "legacy-connection/");
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("extra api keys become credentials in one connection", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, {
			id: "c1",
			provider: "nvidia",
			name: "Pool",
			api_key: enc("nv-primary"),
			provider_specific_data: JSON.stringify({
				extraApiKeys: [enc("nv-extra-1"), "", enc("nv-extra-2")],
			}),
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);

		const { db, repo } = openTarget(env);
		try {
			const creds = repo.listCredentials("nvidia/main");
			assert.deepEqual(
				creds.map((c) => c.id),
				["pool", "pool-x1", "pool-x2"],
			);
			assert.deepEqual(
				creds.map((c) => c.priority),
				[1, 2, 3],
			);
			assert.ok(creds.every((c) => c.credentialRef === "api-key" && c.enabled));
			const secrets = creds.map((c) =>
				repo.readSecret(connectionKey("nvidia", "main") + "/" + c.id),
			);
			assert.deepEqual(secrets, ["nv-primary", "nv-extra-1", "nv-extra-2"]);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("secrets never printed", async () => {
	const env = makeEnv();
	try {
		const secrets = ["sk-live-AAAA-1111", "sk-live-BBBB-2222", "oauth-at-secret", "oauth-rt-secret"];
		addConnection(env.src, {
			id: "c1",
			provider: "nvidia",
			name: "Keyed",
			api_key: enc(secrets[0]!),
			provider_specific_data: JSON.stringify({ extraApiKeys: [enc(secrets[1]!)] }),
		});
		addConnection(env.src, {
			id: "c2",
			provider: "claude",
			name: "Claude Acct",
			access_token: enc(secrets[2]!),
			refresh_token: enc(secrets[3]!),
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		for (const s of secrets) {
			assert.ok(!res.stdout.includes(s), `stdout leaked ${s}`);
			assert.ok(!res.stderr.includes(s), `stderr leaked ${s}`);
		}
	} finally {
		env.cleanup();
	}
});

test("refuses non-empty target", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, { id: "c1", provider: "nvidia", name: "N", api_key: "k" });
		env.src.close();
		const first = await runCli(cliArgs(env));
		assert.equal(first.code, 0, first.stdout + first.stderr);

		const second = await runCli(cliArgs(env));
		assert.equal(second.code, 2);
		assert.match(second.stderr + second.stdout, /not empty/);
	} finally {
		env.cleanup();
	}
});

test("day boundary uses TZ", async () => {
	const env = makeEnv();
	try {
		addUsage(env.src, {
			provider: "nvidia",
			tokens_input: 1,
			tokens_output: 1,
			timestamp: "2026-01-01T22:30:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env, ["--tz", "Asia/Baghdad"]));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		const { db } = openTarget(env);
		try {
			const row = db.prepare("SELECT day FROM daily_usage").get();
			assert.equal(String(row!.day), "2026-01-02");
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("encrypted value without secret file fails without printing it", async () => {
	const env = makeEnv();
	try {
		const blob = enc("super-secret-key-material");
		addConnection(env.src, {
			id: "c1",
			provider: "nvidia",
			name: "Vaulted Conn",
			api_key: blob,
		});
		env.src.close();

		const args = [
			"--source",
			join(env.dir, "source.sqlite"),
			"--target",
			env.target,
			"--data-dir",
			env.dataDir,
		];
		const res = await runCli(args);
		assert.equal(res.code, 1);
		const out = res.stdout + res.stderr;
		assert.match(out, /Vaulted Conn|c1/);
		assert.ok(!out.includes("enc:v1"));
		assert.ok(!out.includes(blob));
	} finally {
		env.cleanup();
	}
});

test("amd custom node becomes a compatible provider", async () => {
	const env = makeEnv();
	try {
		env.src
			.prepare(
				"INSERT INTO provider_nodes(id, type, name, base_url, created_at, updated_at) VALUES('node-amd', 'openai', 'AMD', 'https://amd.example.com/v1/', '2026-01-01', '2026-01-01')",
			)
			.run();
		addConnection(env.src, {
			id: "amd-conn",
			provider: "node-amd",
			name: "AMD Main",
			api_key: "amd-key",
		});
		addUsage(env.src, {
			provider: "amd",
			connection_id: "amd-conn",
			tokens_input: 3,
			tokens_output: 2,
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);

		const { db, repo } = openTarget(env);
		try {
			const p = repo.listProviders().find((x) => x.id === "amd");
			assert.ok(p);
			assert.equal(p.kind, "openai-compatible");
			assert.equal(p.baseUrl, "https://amd.example.com/v1");
			assert.equal(p.defaultUpstreamProtocol, "openai-chat");
			const conn = repo.listConnections("amd");
			assert.equal(conn.length, 1);
			assert.equal(conn[0]!.id, "main");
			const usage = db.prepare("SELECT provider_id FROM daily_usage").all();
			assert.ok(usage.every((r) => String(r.provider_id) === "amd"));
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("oauth connections import as sealed oauth credentials labelled by connection id", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, {
			id: "claude-1",
			provider: "claude",
			name: "Claude Work",
			access_token: enc("at-123"),
			refresh_token: enc("rt-456"),
			token_expires_at: "2027-06-01T00:00:00.000Z",
			project_id: "proj-9",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);

		const { db, repo } = openTarget(env);
		try {
			const creds = repo.listCredentials("claude-code/claude-work");
			assert.equal(creds.length, 1);
			assert.equal(creds[0]!.id, "oauth");
			assert.equal(creds[0]!.label, "claude-work");
			assert.equal(creds[0]!.credentialRef, "oauth");
			const sealed = JSON.parse(
				repo.readSecret(connectionKey("claude-code", "claude-work") + "/oauth"),
			) as Record<string, unknown>;
			assert.equal(sealed.accessToken, "at-123");
			assert.equal(sealed.refreshToken, "rt-456");
			assert.equal(sealed.projectId, "proj-9");
			assert.equal(sealed.expiresAt, Date.parse("2027-06-01T00:00:00.000Z"));
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("failed zero-token rows count as unknown usage", async () => {
	const env = makeEnv();
	try {
		addUsage(env.src, {
			provider: "nvidia",
			success: 0,
			tokens_input: 0,
			tokens_output: 0,
			tokens_cache_read: 0,
			tokens_reasoning: 0,
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		addUsage(env.src, {
			provider: "nvidia",
			success: 0,
			tokens_input: 4,
			tokens_output: 2,
			timestamp: "2026-11-20T11:00:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		const { db, repo } = openTarget(env);
		try {
			const totals = repo.usageTotals("all");
			assert.equal(totals.requests, 2);
			assert.equal(totals.inputTokens, 4);
			assert.equal(totals.outputTokens, 2);
			assert.equal(totals.unknownTokenRequests, 1);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("key policy imports from provider strategies and quota overrides", async () => {
	const env = makeEnv();
	try {
		env.src
			.prepare(
				"INSERT INTO key_value(namespace, key, value) VALUES('settings', 'providerStrategies', ?)",
			)
			.run(JSON.stringify({ nvidia: { fallbackStrategy: "round-robin", stickyRoundRobinLimit: 7 } }));
		env.src
			.prepare(
				"INSERT INTO key_value(namespace, key, value) VALUES('settings', 'resilienceSettings', ?)",
			)
			.run(JSON.stringify({ providerQuotaOverrides: { nvidia: { rateLimitCooldownSeconds: 120 } } }));
		addConnection(env.src, { id: "c1", provider: "nvidia", name: "N", api_key: "k" });
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		const { db, repo } = openTarget(env);
		try {
			const conn = repo.listConnections("nvidia")[0]!;
			assert.equal(conn.keyPolicy.strategy, "round-robin");
			assert.equal(conn.keyPolicy.stickyLimit, 7);
			assert.equal(conn.keyPolicy.cooldownMs, 120_000);
			assert.equal(conn.keyPolicy.retryDelayMs, 0);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("dry run writes nothing", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, { id: "c1", provider: "nvidia", name: "N", api_key: "k" });
		addUsage(env.src, {
			provider: "nvidia",
			tokens_input: 2,
			tokens_output: 1,
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env, ["--dry-run"]));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		assert.match(res.stdout, /dry/i);
		assert.ok(!existsSync(env.target), "dry run created the target file");
		assert.ok(!existsSync(env.dataDir), "dry run created the data dir");
	} finally {
		env.cleanup();
	}
});

test("api key rows of one provider merge into one connection with ordered credentials", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, {
			id: "nv-c",
			provider: "nvidia",
			name: "Gamma Key",
			api_key: enc("k-gamma"),
			priority: 3,
			created_at: "2026-01-03",
		});
		addConnection(env.src, {
			id: "nv-a",
			provider: "nvidia",
			name: "Alpha Key",
			api_key: enc("k-alpha"),
			priority: 1,
			created_at: "2026-01-01",
		});
		addConnection(env.src, {
			id: "nv-b",
			provider: "nvidia",
			name: "Beta Key",
			api_key: enc("k-beta"),
			priority: 2,
			created_at: "2026-01-02",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		assert.match(
			res.stdout,
			/nvidia -> nvidia \(3 source connections merged into nvidia\/main, 3 keys, 0 requests\)/,
		);

		const { db, repo } = openTarget(env);
		try {
			const conns = repo.listConnections("nvidia");
			assert.equal(conns.length, 1);
			assert.equal(conns[0]!.id, "main");
			assert.equal(conns[0]!.label, "NVIDIA NIM");
			const creds = repo.listCredentials("nvidia/main");
			assert.deepEqual(
				creds.map((c) => c.id),
				["alpha-key", "beta-key", "gamma-key"],
			);
			assert.deepEqual(
				creds.map((c) => c.priority),
				[1, 2, 3],
			);
			const secrets = creds.map((c) =>
				repo.readSecret(connectionKey("nvidia", "main") + "/" + c.id),
			);
			assert.deepEqual(secrets, ["k-alpha", "k-beta", "k-gamma"]);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("email-like or duplicate names fall back to key-n labels", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, {
			id: "nv-1",
			provider: "nvidia",
			name: "ops@example.com",
			api_key: "k1",
			priority: 1,
		});
		addConnection(env.src, {
			id: "nv-2",
			provider: "nvidia",
			name: "Same Name",
			api_key: "k2",
			priority: 2,
		});
		addConnection(env.src, {
			id: "nv-3",
			provider: "nvidia",
			name: "Same Name",
			api_key: "k3",
			priority: 3,
		});
		addConnection(env.src, {
			id: "nv-4",
			provider: "nvidia",
			name: null,
			api_key: "k4",
			priority: 4,
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);

		const { db, repo } = openTarget(env);
		try {
			const creds = repo.listCredentials("nvidia/main");
			assert.deepEqual(
				creds.map((c) => c.id),
				["key-1", "same-name", "key-3", "key-4"],
			);
			assert.deepEqual(
				creds.map((c) => c.label),
				["key-1", "same-name", "key-3", "key-4"],
			);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("usage across merged rows lands on provider/main and stays routable", async () => {
	const env = makeEnv();
	try {
		for (const id of ["nv-a", "nv-b", "nv-c"]) {
			addConnection(env.src, {
				id,
				provider: "nvidia",
				name: `Key ${id}`,
				api_key: `k-${id}`,
			});
		}
		addUsage(env.src, {
			provider: "nvidia",
			connection_id: "nv-a",
			tokens_input: 10,
			tokens_output: 5,
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		addUsage(env.src, {
			provider: "nvidia",
			connection_id: "nv-b",
			tokens_input: 1,
			tokens_output: 1,
			timestamp: "2026-11-20T11:00:00.000Z",
		});
		addUsage(env.src, {
			provider: "nvidia",
			connection_id: "nv-c",
			tokens_input: 2,
			tokens_output: 2,
			timestamp: "2026-11-20T12:00:00.000Z",
		});
		addUsage(env.src, {
			provider: "nvidia",
			connection_id: "ghost",
			tokens_input: 4,
			tokens_output: 4,
			timestamp: "2026-11-20T13:00:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);

		const { db, repo } = openTarget(env);
		try {
			const rows = db
				.prepare("SELECT DISTINCT provider_id, connection_id FROM daily_usage")
				.all();
			assert.ok(rows.length > 0);
			assert.ok(
				rows.every(
					(r) => String(r.provider_id) === "nvidia" && String(r.connection_id) === "main",
				),
			);
			const breakdown = repo.usageBreakdown("connection", "all");
			const hit = breakdown.find((b) => b.key === "nvidia@main");
			assert.ok(hit, "no nvidia@main usage bucket");
			assert.equal(hit.requests, 4);
			repo.upsertModel({
				providerId: "nvidia",
				connectionId: null,
				model: "nv-x",
				upstreamProtocol: "openai-chat",
				upstreamBaseUrl: null,
				source: "manual",
				enabled: true,
			});
		} finally {
			db.close();
		}
		const ids = await modelsIds(env);
		assert.ok(ids.includes("nvidia/nv-x"));
	} finally {
		env.cleanup();
	}
});

test("agy connections import as antigravity oauth connections", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, {
			id: "agy-1",
			provider: "agy",
			name: "AGY One",
			access_token: enc("agy-at-1"),
			refresh_token: enc("agy-rt-1"),
			project_id: "proj-agy-1",
		});
		addConnection(env.src, {
			id: "agy-2",
			provider: "agy",
			name: "AGY Two",
			access_token: enc("agy-at-2"),
			refresh_token: enc("agy-rt-2"),
			project_id: "proj-agy-2",
		});
		addUsage(env.src, {
			provider: "agy",
			connection_id: "agy-1",
			tokens_input: 3,
			tokens_output: 2,
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		assert.match(res.stdout, /agy -> antigravity/);
		assert.ok(!res.stdout.includes("note:"), "unexpected re-login note");

		const { db, repo } = openTarget(env);
		try {
			const conns = repo.listConnections("antigravity");
			assert.equal(conns.length, 2);
			assert.deepEqual(
				conns.map((c) => c.id).sort(),
				["agy-one", "agy-two"],
			);
			const creds = repo.listCredentials("antigravity/agy-one");
			assert.equal(creds.length, 1);
			assert.equal(creds[0]!.id, "oauth");
			assert.equal(creds[0]!.credentialRef, "oauth");
			const sealed = JSON.parse(
				repo.readSecret(connectionKey("antigravity", "agy-one") + "/oauth"),
			) as Record<string, unknown>;
			assert.equal(sealed.projectId, "proj-agy-1");
			assert.equal(sealed.accessToken, "agy-at-1");
			const usage = db.prepare("SELECT provider_id FROM daily_usage").all();
			assert.ok(usage.every((r) => String(r.provider_id) === "antigravity"));
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("antigravity row without project id imports with a re-login note and no secret in output", async () => {
	const env = makeEnv();
	try {
		addConnection(env.src, {
			id: "agy-np",
			provider: "agy",
			name: "AGY NoProj",
			access_token: enc("agy-secret-at"),
			refresh_token: enc("agy-secret-rt"),
			provider_specific_data: JSON.stringify({ unrelated: "x" }),
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		assert.match(
			res.stdout,
			/note: antigravity@agy-noproj has no project id; sign in again after import/,
		);
		for (const s of ["agy-secret-at", "agy-secret-rt"]) {
			assert.ok(!res.stdout.includes(s), `stdout leaked ${s}`);
			assert.ok(!res.stderr.includes(s), `stderr leaked ${s}`);
		}

		const { db, repo } = openTarget(env);
		try {
			const sealed = JSON.parse(
				repo.readSecret(connectionKey("antigravity", "agy-noproj") + "/oauth"),
			) as Record<string, unknown>;
			assert.equal(sealed.projectId, null);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("amd node resolved by provider id or name", async () => {
	const env = makeEnv();
	try {
		env.src
			.prepare(
				"INSERT INTO provider_nodes(id, type, name, base_url, created_at, updated_at) VALUES('node-x', 'openai', 'AMD', 'https://amd2.example.com/v1', '2026-01-01', '2026-01-01')",
			)
			.run();
		addConnection(env.src, {
			id: "amd-by-name",
			provider: "amd",
			name: "By Name",
			api_key: "k-name",
		});
		addConnection(env.src, {
			id: "amd-by-id",
			provider: "node-x",
			name: "By Id",
			api_key: "k-id",
		});
		addUsage(env.src, {
			provider: "amd",
			connection_id: "amd-by-name",
			tokens_input: 1,
			tokens_output: 1,
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		addUsage(env.src, {
			provider: "node-x",
			connection_id: "amd-by-id",
			tokens_input: 2,
			tokens_output: 2,
			timestamp: "2026-11-20T11:00:00.000Z",
		});
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);

		const { db, repo } = openTarget(env);
		try {
			const p = repo.listProviders().find((x) => x.id === "amd");
			assert.ok(p);
			assert.equal(p.baseUrl, "https://amd2.example.com/v1");
			const conns = repo.listConnections("amd");
			assert.equal(conns.length, 1);
			assert.equal(conns[0]!.id, "main");
			assert.equal(repo.listCredentials("amd/main").length, 2);
			const usage = db
				.prepare("SELECT DISTINCT provider_id, connection_id FROM daily_usage")
				.all();
			assert.ok(
				usage.every(
					(r) => String(r.provider_id) === "amd" && String(r.connection_id) === "main",
				),
			);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("other custom nodes stay legacy and never set the amd base url", async () => {
	const env = makeEnv();
	try {
		for (const [id, name, url] of [
			["node-zro", "zro", "https://zro.example.com/v1"],
			["node-amd", "amd", "https://amd.example.com/v1"],
		]) {
			env.src
				.prepare(
					"INSERT INTO provider_nodes(id, type, name, base_url, created_at, updated_at) VALUES(?, 'openai', ?, ?, '2026-01-01', '2026-01-01')",
				)
				.run(id, name, url);
		}
		addConnection(env.src, { id: "zro-conn", provider: "node-zro", name: "Zro", api_key: "k-zro" });
		addConnection(env.src, { id: "amd-conn", provider: "node-amd", name: "Amd", api_key: "k-amd" });
		addUsage(env.src, { provider: "node-zro", connection_id: "zro-conn", tokens_input: 5, tokens_output: 5, timestamp: "2026-11-20T10:00:00.000Z" });
		addUsage(env.src, { provider: "node-amd", connection_id: "amd-conn", tokens_input: 7, tokens_output: 7, timestamp: "2026-11-20T11:00:00.000Z" });
		env.src.close();

		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		assert.match(res.stdout, /node-zro -> legacy\/node-zro/);

		const { db, repo } = openTarget(env);
		try {
			const amd = repo.listProviders().find((x) => x.id === "amd");
			assert.equal(amd?.baseUrl, "https://amd.example.com/v1");
			assert.equal(repo.listCredentials(repo.listConnections("amd")[0]!.providerId + "/main").length, 1);
			const byProvider = repo.usageBreakdown("provider", "all");
			assert.equal(byProvider.find((r) => r.key === "amd")?.inputTokens, 7);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});

test("request timing and hour carry over from history", async () => {
	const env = makeEnv();
	try {
		addUsage(env.src, {
			provider: "nvidia",
			tokens_output: 100,
			latency_ms: 3000,
			ttft_ms: 1000,
			timestamp: "2026-11-20T10:00:00.000Z",
		});
		addUsage(env.src, { provider: "nvidia", tokens_output: 10, latency_ms: 0, ttft_ms: 0, timestamp: "2026-11-20T10:30:00.000Z" });
		env.src.close();
		const res = await runCli(cliArgs(env));
		assert.equal(res.code, 0, res.stdout + res.stderr);
		const { db, repo } = openTarget(env);
		try {
			const [r] = repo.usageDetail("all");
			assert.ok(r !== undefined);
			assert.deepEqual(
				[r.latencyMsSum, r.latencyCount, r.ttftMsSum, r.ttftCount, r.genMsSum, r.genOutputTokens],
				[3000, 1, 1000, 1, 2000, 100],
			);
			const day = repo.usageDetail("all").length > 0 ? "2026-11-20" : "";
			const hours = repo.hourlyUsage(day);
			assert.equal(hours.reduce((n, h) => n + h.requests, 0), 2);
		} finally {
			db.close();
		}
	} finally {
		env.cleanup();
	}
});
