import assert from "node:assert/strict";
import { createCipheriv, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { constants, zstdCompressSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { readArtifactFile } from "../../src/logs/artifact.ts";
import { runImport } from "../../scripts/import-switchyard/main.ts";

const OLD_SCHEMA_SQL = readFileSync(
	fileURLToPath(new URL("./old-schema.sql", import.meta.url)),
	"utf8",
);

// request_logs lives in logs.sqlite (main:src/logs/archive.ts SCHEMA).
const LOGS_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS request_logs(
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	request_id TEXT NOT NULL UNIQUE,
	started_at INTEGER NOT NULL,
	finished_at INTEGER,
	client TEXT NOT NULL,
	client_protocol TEXT NOT NULL,
	upstream_protocol TEXT NOT NULL,
	provider_id TEXT NOT NULL,
	connection_id TEXT NOT NULL,
	model TEXT NOT NULL,
	status TEXT NOT NULL,
	http_status INTEGER,
	latency_ms INTEGER,
	tps REAL,
	input_tokens INTEGER,
	output_tokens INTEGER,
	attempts INTEGER NOT NULL,
	credential_label TEXT,
	error_code TEXT,
	meta BLOB NOT NULL,
	body BLOB,
	bytes INTEGER NOT NULL
);
`;

const OLD_KEY = Buffer.alloc(32, 7);
const NEW_KEY_B64 = Buffer.alloc(32, 11).toString("base64");

function oldSeal(plain: string): string {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", OLD_KEY, iv);
	const ciphertext = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
	const tag = cipher.getAuthTag();
	return ["v1", iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(":");
}

function pack(value: unknown): Uint8Array {
	return zstdCompressSync(Buffer.from(JSON.stringify(value)), {
		params: { [constants.ZSTD_c_compressionLevel]: 6 },
	});
}

function env(): NodeJS.ProcessEnv {
	return { OLD_SECRET_KEY: OLD_KEY.toString("hex"), SWITCHYARD_SECRET_KEY: NEW_KEY_B64 };
}

function buildOldDb(path: string): void {
	const db = new DatabaseSync(path);
	db.exec(OLD_SCHEMA_SQL);
	db.prepare(
		"INSERT INTO providers(id, name, kind, base_url, default_upstream_protocol) VALUES(?, ?, ?, ?, ?)",
	).run("nvidia", "NVIDIA NIM", "builtin", "https://integrate.api.nvidia.com/v1", "openai-chat");
	db.prepare(
		"INSERT INTO providers(id, name, kind, base_url, default_upstream_protocol) VALUES(?, ?, ?, ?, ?)",
	).run("amd", "AMD", "openai-compatible", "https://example.com/v1", "openai-chat");
	db.prepare(
		"INSERT INTO connections(id, provider_id, connection_id, label, key_policy, proxy) VALUES(?, ?, ?, ?, ?, ?)",
	).run("nvidia/main", "nvidia", "main", "NIM main", null, "inherit");
	db.prepare(
		"INSERT INTO connections(id, provider_id, connection_id, label, key_policy, proxy) VALUES(?, ?, ?, ?, ?, ?)",
	).run("amd/default", "amd", "default", "AMD default", null, "inherit");
	db.prepare(
		`INSERT INTO credentials(key, connection_id, id, label, credential_ref, priority, enabled, secret)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
	).run("nvidia/main/key-a", "nvidia/main", "key-a", "Key A", "api-key", 0, 1, oldSeal("nvapi-secret-a"));
	db.close();
}

type LogRowSpec = {
	requestId: string;
	startedAt: number;
	finishedAt: number | null;
	providerId: string;
	connectionId?: string;
	model?: string;
	status: string;
	httpStatus?: number | null;
	latencyMs?: number | null;
	tps?: number | null;
	inputTokens?: number | null;
	outputTokens?: number | null;
	attempts?: number;
	credentialLabel?: string | null;
	errorCode?: string | null;
	meta?: unknown;
	body?: unknown;
};

function insertLogRow(db: DatabaseSync, spec: LogRowSpec): void {
	db.prepare(
		`INSERT INTO request_logs(
			request_id, started_at, finished_at, client, client_protocol, upstream_protocol,
			provider_id, connection_id, model, status, http_status, latency_ms, tps,
			input_tokens, output_tokens, attempts, credential_label, error_code, meta, body, bytes
		) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		spec.requestId,
		spec.startedAt,
		spec.finishedAt,
		"curl",
		"openai-chat",
		"openai-chat",
		spec.providerId,
		spec.connectionId ?? "main",
		spec.model ?? "nvidia/test-model",
		spec.status,
		spec.httpStatus ?? null,
		spec.latencyMs ?? null,
		spec.tps ?? null,
		spec.inputTokens ?? null,
		spec.outputTokens ?? null,
		spec.attempts ?? 1,
		spec.credentialLabel ?? null,
		spec.errorCode ?? null,
		pack(spec.meta ?? { credentialLabels: [], attemptDetails: [], error: null }),
		spec.body === undefined ? null : pack(spec.body),
		128,
	);
}

function buildLogsDb(path: string): void {
	const db = new DatabaseSync(path);
	db.exec(LOGS_SCHEMA_SQL);
	const t0 = 1_800_000_000_000;

	insertLogRow(db, {
		requestId: "req-stream",
		startedAt: t0,
		finishedAt: t0 + 5_000,
		providerId: "nvidia",
		status: "success",
		httpStatus: 200,
		latencyMs: 5_000,
		tps: 2,
		inputTokens: 100,
		outputTokens: 10,
		credentialLabel: "Key A",
		meta: {
			credentialLabels: ["Key A"],
			attemptDetails: [
				{ credentialLabel: "Key A", connectionId: "main", outcome: "success", httpStatus: 200, cooldownUntil: null, waitedMs: 0 },
			],
			error: null,
		},
		body: {
			request: { model: "nvidia/test-model", stream: true, messages: [{ role: "user", content: "hi" }] },
			response: { role: "assistant", content: "hello" },
		},
	});

	insertLogRow(db, {
		requestId: "req-fail",
		startedAt: t0 + 10_000,
		finishedAt: t0 + 15_000,
		providerId: "nvidia",
		status: "error",
		httpStatus: 500,
		latencyMs: 5_000,
		inputTokens: 40,
		outputTokens: 0,
		credentialLabel: "Key A",
		errorCode: "UPSTREAM_ERROR",
		meta: {
			credentialLabels: ["Key A"],
			attemptDetails: [
				{ credentialLabel: "Key A", connectionId: "main", outcome: "server-error", httpStatus: 500, cooldownUntil: null, waitedMs: 0 },
			],
			error: { code: "UPSTREAM_ERROR", message: "upstream returned 500" },
		},
		body: {
			request: { model: "nvidia/test-model", stream: false, messages: [{ role: "user", content: "boom" }] },
			response: null,
		},
	});

	insertLogRow(db, {
		requestId: "req-amd",
		startedAt: t0 + 20_000,
		finishedAt: t0 + 21_000,
		providerId: "amd",
		connectionId: "default",
		model: "amd/test-model",
		status: "success",
		httpStatus: 200,
		credentialLabel: "AMD key",
	});

	insertLogRow(db, {
		requestId: "req-weird",
		startedAt: t0 + 30_000,
		finishedAt: t0 + 31_000,
		providerId: "nvidia",
		status: "mystery",
		credentialLabel: "Key A",
	});

	db.close();
}

test("imports request_logs into calls, attempts and artifacts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-logs-import-"));
	try {
		const oldDb = join(dir, "old.db");
		const logsDb = join(dir, "logs.sqlite");
		const toDir = join(dir, "new-data");
		buildOldDb(oldDb);
		buildLogsDb(logsDb);
		const legacyLogs = readFileSync(logsDb);

		const counts = await runImport({ fromDb: oldDb, fromLogs: logsDb, toDir, env: env() });
		assert.ok(counts);
		assert.deepEqual(readFileSync(logsDb), legacyLogs);
		assert.deepEqual(counts.logs, {
			total: 4,
			inserted: 3,
			unchanged: 0,
			skippedAmd: 1,
			skippedInvalid: 0,
			artifactErrors: 0,
			missing: false,
		});

		const db = new DatabaseSync(join(toDir, "switchyard.db"), { readOnly: true });
		const calls = db
			.prepare("SELECT * FROM calls ORDER BY started_at")
			.all() as Array<Record<string, unknown>>;
		assert.equal(calls.length, 3);
		assert.ok(!calls.some((c) => c.provider === "amd"));

		const stream = calls.find((c) => c.id === "req-stream")!;
		assert.equal(stream.state, "done");
		assert.equal(stream.stream, 1);
		assert.equal(stream.account_id, "nvidia--main--key-a");
		assert.equal(stream.account_label, "Key A");
		assert.equal(stream.status, 200);
		assert.equal(stream.tokens_quality, "unclassified");
		assert.equal(stream.tokens_total, 110);
		assert.equal(stream.first_byte_at, stream.started_at);
		assert.equal(stream.artifact_path !== null, true);

		const fail = calls.find((c) => c.id === "req-fail")!;
		assert.equal(fail.state, "failed");
		assert.equal(fail.failure, "upstream_http");
		assert.equal(fail.error_summary, "upstream returned 500");

		const weird = calls.find((c) => c.id === "req-weird")!;
		assert.equal(weird.state, "failed");
		assert.equal(weird.failure, "internal");
		assert.match(String(weird.error_summary), /mystery/);

		const attempts = db
			.prepare("SELECT * FROM call_attempts WHERE call_id = 'req-stream'")
			.all() as Array<Record<string, unknown>>;
		assert.equal(attempts.length, 1);
		assert.equal(attempts[0]!.account_id, "nvidia--main--key-a");
		assert.equal(attempts[0]!.failure, null);

		const artifactPath = String(stream.artifact_path);
		assert.ok(existsSync(join(toDir, artifactPath)));
		const read = readArtifactFile(toDir, artifactPath);
		assert.equal(read.state, "ready");
		assert.equal(read.artifact?.clientRequest && (read.artifact.clientRequest as { stream?: boolean }).stream, true);
		const response = read.artifact?.clientResponse as { choices?: Array<{ message?: { content?: string } }> };
		assert.equal(response.choices?.[0]?.message?.content, "hello");
		db.close();

		// Re-running is a no-op: same rows, no duplicate artifacts.
		assert.equal(await runImport({ fromDb: oldDb, fromLogs: logsDb, toDir, env: env() }), null);
		const db2 = new DatabaseSync(join(toDir, "switchyard.db"), { readOnly: true });
		const n = (db2.prepare("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n;
		const a = (db2.prepare("SELECT COUNT(*) AS n FROM call_attempts").get() as { n: number }).n;
		db2.close();
		assert.equal(n, 3);
		assert.equal(a, 3);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
