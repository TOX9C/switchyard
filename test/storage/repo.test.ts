import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { createRepo, DEFAULT_KEY_POLICY, type Repo } from "../../src/storage/repo.ts";
import type {
	Connection,
	Credential,
	ProviderDefinition,
	UsageDelta,
} from "../../src/domain/types.ts";

const provider: ProviderDefinition = {
	id: "nvidia",
	name: "NVIDIA NIM",
	kind: "openai-compatible",
	baseUrl: "https://integrate.api.nvidia.com/v1",
	defaultUpstreamProtocol: "openai-chat",
};

const connection: Connection = {
	id: "work",
	providerId: "nvidia",
	label: "Work",
	keyPolicy: DEFAULT_KEY_POLICY,
	proxy: "inherit",
};

// Stored connection key is `${providerId}/${connectionId}`; credential keys add `/credentialId`.
const CONN_KEY = "nvidia/work";
const CRED_KEY = "nvidia/work/k1";

function makeEnv() {
	const dir = mkdtempSync(join(tmpdir(), "od-repo-"));
	const db = openDb(join(dir, "direct.sqlite"));
	const repo = createRepo(db, loadSecretBox(dir));
	return {
		dir,
		db,
		repo,
		cleanup() {
			db.close();
			rmSync(dir, { recursive: true, force: true });
		},
	};
}

function usageDelta(over: Partial<UsageDelta> = {}): UsageDelta {
	return {
		day: "2026-11-24",
		providerId: "nvidia",
		connectionId: "work",
		providerLabel: "NVIDIA NIM",
		connectionLabel: "Work",
		model: "kimi-k3",
		clientProtocol: "openai-chat",
		inputTokens: 10,
		outputTokens: 5,
		cachedInputTokens: null,
		reasoningTokens: null,
		...over,
	};
}

test("openDb is idempotent", () => {
	const dir = mkdtempSync(join(tmpdir(), "od-db-"));
	const path = join(dir, "direct.sqlite");
	try {
		const first = openDb(path);
		first.close();
		const second = openDb(path);
		try {
			const row = second.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
			assert.ok(row !== undefined);
			assert.equal(Number(row.value), 5);
		} finally {
			second.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("credential secret is never stored in plaintext", () => {
	const env = makeEnv();
	try {
		env.repo.upsertProvider(provider);
		env.repo.upsertConnection(connection);
		const cred: Credential = {
			id: "k1",
			connectionId: CONN_KEY,
			label: "Key one",
			credentialRef: "cred:k1",
			priority: 1,
			enabled: true,
		};
		env.repo.upsertCredential(cred, "sk-test-123");

		const rows = env.db.prepare("SELECT * FROM credentials").all();
		assert.equal(rows.length, 1);
		for (const row of rows) {
			assert.ok(!JSON.stringify(row).includes("sk-test-123"));
		}
		assert.equal(env.repo.readSecret(CRED_KEY), "sk-test-123");

		const listed = env.repo.listCredentials(CONN_KEY);
		assert.equal(listed.length, 1);
		assert.equal(listed[0]?.id, "k1");
		assert.equal(listed[0]?.connectionId, CONN_KEY);
	} finally {
		env.cleanup();
	}
});

test("addUsage upserts one row per day/provider/connection/model/protocol", () => {
	const env = makeEnv();
	try {
		env.repo.addUsage(usageDelta({ inputTokens: 10, outputTokens: 5 }), false);
		env.repo.addUsage(usageDelta({ inputTokens: 3, outputTokens: null }), false);

		const rows = env.db.prepare("SELECT * FROM daily_usage").all();
		assert.equal(rows.length, 1);

		const totals = env.repo.usageTotals("all");
		assert.equal(totals.requests, 2);
		assert.equal(totals.inputTokens, 13);
		assert.equal(totals.outputTokens, 5);
		assert.equal(totals.unknownTokenRequests, 1);
	} finally {
		env.cleanup();
	}
});

test("null tokens never become zero in totals", () => {
	const env = makeEnv();
	try {
		env.repo.addUsage(
			usageDelta({
				inputTokens: null,
				outputTokens: null,
				cachedInputTokens: null,
				reasoningTokens: null,
			}),
			true,
		);
		const totals = env.repo.usageTotals("all");
		assert.equal(totals.requests, 1);
		assert.equal(totals.inputTokens, 0);
		assert.equal(totals.outputTokens, 0);
		assert.equal(totals.unknownTokenRequests, 1);
	} finally {
		env.cleanup();
	}
});

test("breakdown sorts by total tokens", () => {
	const env = makeEnv();
	try {
		env.repo.addUsage(usageDelta({ model: "small", inputTokens: 1, outputTokens: 1 }), false);
		env.repo.addUsage(usageDelta({ model: "big", inputTokens: 100, outputTokens: 0 }), false);
		env.repo.addUsage(usageDelta({ model: "mid", inputTokens: 0, outputTokens: 40 }), false);

		const byModel = env.repo.usageBreakdown("model", "all");
		assert.deepEqual(
			byModel.map((r) => r.key),
			["big", "mid", "small"],
		);

		const byConnection = env.repo.usageBreakdown("connection", "all");
		assert.equal(byConnection.length, 1);
		assert.equal(byConnection[0]?.key, "nvidia@work");
		assert.equal(byConnection[0]?.label, "Work");
		assert.equal(byConnection[0]?.requests, 3);

		const ranged = env.repo.usageTotals({ fromDay: "2026-11-25", toDay: "2026-11-26" });
		assert.equal(ranged.requests, 0);
	} finally {
		env.cleanup();
	}
});

test("getKeyState returns defaults and round trips", () => {
	const env = makeEnv();
	try {
		const fresh = env.repo.getKeyState(CRED_KEY);
		assert.equal(fresh.status, "active");
		assert.equal(fresh.consecutiveFailures, 0);
		assert.equal(fresh.cooldownUntil, null);
		assert.equal(fresh.lastUsedAt, null);
		assert.equal(fresh.requests, 0);

		env.repo.putKeyState({ ...fresh, status: "warning", requests: 7, lastUsedAt: 123 });
		const stored = env.repo.getKeyState(CRED_KEY);
		assert.equal(stored.status, "warning");
		assert.equal(stored.requests, 7);
		assert.equal(stored.lastUsedAt, 123);
	} finally {
		env.cleanup();
	}
});

test("connections keep public id and default key policy", () => {
	const env = makeEnv();
	try {
		env.repo.upsertProvider(provider);
		env.repo.upsertConnection({ ...connection, keyPolicy: DEFAULT_KEY_POLICY });
		const listed = env.repo.listConnections("nvidia");
		assert.equal(listed.length, 1);
		assert.equal(listed[0]?.id, "work");
		assert.deepEqual(listed[0]?.keyPolicy, DEFAULT_KEY_POLICY);

		const stored = env.db
			.prepare("SELECT id FROM connections")
			.all()
			.map((r) => String(r.id));
		assert.deepEqual(stored, ["nvidia/work"]);

		env.repo.deleteConnection(CONN_KEY);
		assert.equal(env.repo.listConnections().length, 0);
	} finally {
		env.cleanup();
	}
});

test("settings round trip", () => {
	const env = makeEnv();
	try {
		assert.equal(env.repo.getSetting("missing"), null);
		env.repo.putSetting("proxy.global", { url: "http://127.0.0.1:8888", credentialRef: null });
		assert.deepEqual(env.repo.getSetting("proxy.global"), {
			url: "http://127.0.0.1:8888",
			credentialRef: null,
		});
	} finally {
		env.cleanup();
	}
});

test("deleteCredential removes the credential and its key state", () => {
	const env = makeEnv();
	try {
		env.repo.upsertProvider(provider);
		env.repo.upsertConnection(connection);
		env.repo.upsertCredential(
			{
				id: "k1",
				connectionId: CONN_KEY,
				label: "Key one",
				credentialRef: "cred:k1",
				priority: 1,
				enabled: true,
			},
			"sk-test-123",
		);
		env.repo.putKeyState({ ...env.repo.getKeyState(CRED_KEY), requests: 7 });

		env.repo.deleteCredential(CONN_KEY, "k1");
		assert.equal(env.repo.listCredentials(CONN_KEY).length, 0);
		assert.equal(
			env.db.prepare("SELECT credential_id FROM key_state WHERE credential_id = ?").get(CRED_KEY),
			undefined,
		);
	} finally {
		env.cleanup();
	}
});

test("sealed settings never store plaintext", () => {
	const env = makeEnv();
	try {
		assert.equal(env.repo.readSealedSetting("proxy.cred.global"), null);
		env.repo.putSealedSetting("proxy.cred.global", "user:s3cr3t-pw");
		assert.equal(env.repo.readSealedSetting("proxy.cred.global"), "user:s3cr3t-pw");

		const rows = env.db.prepare("SELECT * FROM settings").all();
		const blob = JSON.stringify(rows);
		assert.ok(!blob.includes("s3cr3t-pw"));
		assert.ok(!blob.includes("user:s3cr3t-pw"));

		env.repo.deleteSetting("proxy.cred.global");
		assert.equal(env.repo.readSealedSetting("proxy.cred.global"), null);
	} finally {
		env.cleanup();
	}
});

test("hourly usage counts requests, errors, and tokens per local hour", () => {
	const env = makeEnv();
	try {
		env.repo.addUsage({ ...usageDelta({ inputTokens: 10, outputTokens: 5 }), hour: 9 }, false);
		env.repo.addUsage({ ...usageDelta({ inputTokens: null, outputTokens: null }), hour: 9 }, true);
		env.repo.addUsage({ ...usageDelta({ inputTokens: 1, outputTokens: 1 }), hour: 14 }, false);
		// A delta without an hour still counts daily usage but no hourly row.
		env.repo.addUsage(usageDelta({ inputTokens: 1, outputTokens: 1 }), false);
		const day = usageDelta({}).day;
		const hours = env.repo.hourlyUsage(day);
		assert.equal(hours.length, 24);
		assert.deepEqual(hours[9], { hour: 9, requests: 2, errors: 1, inputTokens: 10, outputTokens: 5 });
		assert.deepEqual(hours[14], { hour: 14, requests: 1, errors: 0, inputTokens: 1, outputTokens: 1 });
		assert.equal(hours[0]?.requests, 0);
		assert.equal(env.repo.usageTotals("all").requests, 4);
	} finally {
		env.cleanup();
	}
});

test("usage detail keeps timing sums per provider, account and model", () => {
	const env = makeEnv();
	try {
		env.repo.addUsage(usageDelta({ outputTokens: 100, latencyMs: 2000, ttftMs: 500, genMs: 1000, genOutputTokens: 100 }), false);
		env.repo.addUsage(usageDelta({ outputTokens: 50, latencyMs: 1000, ttftMs: null, genMs: null, genOutputTokens: null }), false);
		const rows = env.repo.usageDetail("all");
		assert.equal(rows.length, 1);
		const r = rows[0]!;
		assert.deepEqual(
			[r.providerId, r.connectionId, r.model, r.requests, r.latencyMsSum, r.latencyCount, r.ttftMsSum, r.ttftCount, r.genMsSum, r.genOutputTokens],
			["nvidia", "work", "kimi-k3", 2, 3000, 2, 500, 1, 1000, 100],
		);
	} finally {
		env.cleanup();
	}
});

test("a schema-2 database gains the timing columns on open", () => {
	const dir = mkdtempSync(join(tmpdir(), "od-mig-"));
	const file = join(dir, "direct.sqlite");
	try {
		const first = openDb(file);
		first.exec("ALTER TABLE daily_usage DROP COLUMN latency_ms_sum");
		first.prepare("UPDATE meta SET value = '2' WHERE key = 'schema_version'").run();
		first.close();
		const second = openDb(file);
		const cols = second.prepare("PRAGMA table_info(daily_usage)").all().map((c) => String(c.name));
		assert.ok(cols.includes("latency_ms_sum"));
		second.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("quota samples are stored per pool and account, read back in a time range, and pruned", () => {
	const env = makeEnv();
	try {
		env.repo.addQuotaSamples("antigravity/a", 1_000, [
			{ poolId: "antigravity:gemini", fraction: 0.9 },
			{ poolId: "antigravity:claude-gpt", fraction: 1 },
		]);
		env.repo.addQuotaSamples("antigravity/a", 2_000, [{ poolId: "antigravity:gemini", fraction: 0.8 }]);
		env.repo.addQuotaSamples("antigravity/b", 1_500, [{ poolId: "antigravity:gemini", fraction: 0.5 }]);
		assert.deepEqual(
			env.repo.quotaSamples("antigravity:gemini", 0),
			[
				{ connectionKey: "antigravity/a", at: 1_000, fraction: 0.9 },
				{ connectionKey: "antigravity/b", at: 1_500, fraction: 0.5 },
				{ connectionKey: "antigravity/a", at: 2_000, fraction: 0.8 },
			],
		);
		assert.equal(env.repo.quotaSamples("antigravity:gemini", 1_600).length, 1);
		env.repo.pruneQuotaSamples(1_600);
		assert.equal(env.repo.quotaSamples("antigravity:gemini", 0).length, 1);
		assert.equal(env.repo.quotaSamples("antigravity:claude-gpt", 0).length, 0);
	} finally {
		env.cleanup();
	}
});
