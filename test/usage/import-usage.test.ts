import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/storage/db.ts";
import { importUsage } from "../../scripts/import-switchyard/usage.ts";

const OLD_SCHEMA_SQL = readFileSync(
	fileURLToPath(new URL("../import/old-schema.sql", import.meta.url)),
	"utf8",
);

function buildOldDb(path: string): void {
	const db = new DatabaseSync(path);
	db.exec(OLD_SCHEMA_SQL);

	db.prepare(
		`INSERT INTO daily_usage(day, provider_id, connection_id, provider_label, connection_label,
			model, client_protocol, requests, input_tokens, output_tokens,
			cached_input_tokens, reasoning_tokens, unknown_token_requests,
			latency_ms_sum, latency_count, ttft_ms_sum, ttft_count, gen_ms_sum, gen_output_tokens)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		"2026-01-10",
		"nvidia",
		"main",
		"NVIDIA NIM",
		"NIM main",
		"llama-3.3-70b",
		"openai-chat",
		4,
		1000,
		200,
		400,
		50,
		2,
		100,
		4,
		600,
		3,
		900,
		150,
	);
	db.prepare(
		`INSERT INTO daily_usage(day, provider_id, connection_id, provider_label, connection_label,
			model, client_protocol, requests, input_tokens, output_tokens,
			cached_input_tokens, reasoning_tokens, unknown_token_requests,
			latency_ms_sum, latency_count, ttft_ms_sum, ttft_count, gen_ms_sum, gen_output_tokens)
		 VALUES('2026-01-10', 'nvidia', 'main', 'NVIDIA NIM', 'NIM main',
			'other-model', 'anthropic', 1, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0)`,
	).run();

	db.prepare(
		`INSERT INTO key_usage(day, provider_id, connection_id, credential_id,
			connection_label, credential_label, attempts, failures,
			input_tokens, output_tokens, gen_ms_sum, gen_output_tokens, last_used_at)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		"2026-01-10",
		"nvidia",
		"main",
		"key-a",
		"NIM main",
		"Key A",
		7,
		2,
		500,
		80,
		3000,
		60,
		1_700_000_000_000,
	);

	db.prepare(
		"INSERT INTO hourly_usage(day, hour, requests, errors, input_tokens, output_tokens) VALUES(?, ?, ?, ?, ?, ?)",
	).run("2026-01-10", 13, 5, 1, 1200, 300);
	db.prepare(
		"INSERT INTO hourly_usage(day, hour, requests, errors, input_tokens, output_tokens) VALUES(?, ?, ?, ?, ?, ?)",
	).run("2026-01-10", 14, 2, 0, 400, 100);
	db.close();
}

function dumpUsage(db: DatabaseSync): Record<string, unknown> {
	return {
		daily: db.prepare("SELECT * FROM daily_usage ORDER BY day, provider_id, account_id, model, client_protocol").all(),
		hourly: db.prepare("SELECT * FROM hourly_usage ORDER BY day, hour").all(),
	};
}

test("importUsage copies old usage tables with documented column mapping", () => {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-usage-import-"));
	try {
		const oldDbPath = join(dir, "old.db");
		buildOldDb(oldDbPath);
		const oldDb = new DatabaseSync(oldDbPath, { readOnly: true });
		const newDb = openDb(":memory:");

		const counts = importUsage(oldDb, newDb);
		assert.deepEqual(counts, { dailyUsageRows: 2, accountUsageRows: 1, hourlyUsageRows: 2 });

		// Per-model row: connection pseudo account id, token buckets split.
		const modelRow = newDb
			.prepare(
				`SELECT * FROM daily_usage
				 WHERE day = '2026-01-10' AND provider_id = 'nvidia' AND model = 'llama-3.3-70b'`,
			)
			.get() as Record<string, unknown>;
		assert.equal(modelRow.account_id, "nvidia--main");
		assert.equal(modelRow.client_protocol, "openai-chat");
		assert.equal(modelRow.requests, 4);
		assert.equal(modelRow.input_uncached, 600); // 1000 - 400 cached
		assert.equal(modelRow.cache_read, 400);
		assert.equal(modelRow.cache_write, 0);
		assert.equal(modelRow.output_non_reasoning, 150); // 200 - 50 reasoning
		assert.equal(modelRow.reasoning, 50);
		assert.equal(modelRow.unknown_usage_requests, 2);
		assert.equal(modelRow.latency_ms_sum, 100);
		assert.equal(modelRow.latency_count, 4);
		assert.equal(modelRow.ttft_ms_sum, 600);
		assert.equal(modelRow.ttft_count, 3);
		assert.equal(modelRow.gen_ms_sum, 900);
		assert.equal(modelRow.gen_output_tokens, 150);

		// Per-account row from key_usage: real account id, model/protocol ''.
		const accountRow = newDb
			.prepare(
				`SELECT * FROM daily_usage
				 WHERE day = '2026-01-10' AND account_id = 'nvidia--main--key-a'`,
			)
			.get() as Record<string, unknown>;
		assert.equal(accountRow.model, "");
		assert.equal(accountRow.client_protocol, "");
		assert.equal(accountRow.requests, 7);
		assert.equal(accountRow.failures, 2);
		assert.equal(accountRow.input_uncached, 500);
		assert.equal(accountRow.output_non_reasoning, 80);
		assert.equal(accountRow.unknown_usage_requests, 2);
		assert.equal(accountRow.gen_ms_sum, 3000);
		assert.equal(accountRow.gen_output_tokens, 60);

		const hourly = newDb.prepare("SELECT * FROM hourly_usage ORDER BY hour").all() as Record<string, unknown>[];
		assert.equal(hourly.length, 2);
		assert.deepEqual(
			[hourly[0].hour, hourly[0].requests, hourly[0].failures, hourly[0].input_total, hourly[0].output_total],
			[13, 5, 1, 1200, 300],
		);
		assert.deepEqual(
			[hourly[1].hour, hourly[1].requests, hourly[1].failures, hourly[1].input_total, hourly[1].output_total],
			[14, 2, 0, 400, 100],
		);

		oldDb.close();
		newDb.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("importUsage is idempotent", () => {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-usage-import-"));
	try {
		const oldDbPath = join(dir, "old.db");
		buildOldDb(oldDbPath);
		const oldDb = new DatabaseSync(oldDbPath, { readOnly: true });
		const newDb = openDb(":memory:");

		importUsage(oldDb, newDb);
		const before = dumpUsage(newDb);
		importUsage(oldDb, newDb);
		const after = dumpUsage(newDb);
		assert.deepEqual(after, before);

		const totals = newDb.prepare("SELECT SUM(requests) AS r FROM daily_usage").get() as Record<string, unknown>;
		assert.equal(totals.r, 4 + 1 + 7); // 2 model rows + 1 account row

		oldDb.close();
		newDb.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an old row with more cached than input tokens is imported as inconsistent, keeping its total", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "import-usage-bad-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const oldPath = join(dir, "old.sqlite");
	const old = new DatabaseSync(oldPath);
	old.exec(OLD_SCHEMA_SQL);
	old.exec(`INSERT INTO daily_usage(day, provider_id, connection_id, provider_label, connection_label,
		model, client_protocol, requests, input_tokens, output_tokens, cached_input_tokens, reasoning_tokens,
		unknown_token_requests, latency_ms_sum, latency_count, ttft_ms_sum, ttft_count, gen_ms_sum, gen_output_tokens)
		VALUES('2026-01-11', 'antigravity', 'c', 'A', 'C', 'm', 'openai-chat', 3, 100, 20, 900, 0, 0, 0, 0, 0, 0, 0, 0)`);
	const db = openDb(":memory:");
	importUsage(old, db);
	const row = db.prepare("SELECT * FROM daily_usage WHERE model = 'm'").get() as Record<string, number>;
	assert.equal(row.input_uncached + row.cache_read + row.output_non_reasoning + row.reasoning, 0);
	assert.equal(row.unclassified, 120);
	assert.equal(row.inconsistent_requests, 3);
	old.close();
	db.close();
});
