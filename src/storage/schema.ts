import type { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 5;

const TABLES = `
CREATE TABLE IF NOT EXISTS providers(
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	kind TEXT NOT NULL,
	base_url TEXT NOT NULL,
	default_upstream_protocol TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS connections(
	id TEXT PRIMARY KEY,
	provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
	connection_id TEXT NOT NULL,
	label TEXT NOT NULL,
	key_policy TEXT,
	proxy TEXT NOT NULL,
	UNIQUE(provider_id, connection_id)
);

CREATE TABLE IF NOT EXISTS credentials(
	key TEXT PRIMARY KEY,
	connection_id TEXT NOT NULL REFERENCES connections(id) ON DELETE CASCADE,
	id TEXT NOT NULL,
	label TEXT NOT NULL,
	credential_ref TEXT NOT NULL,
	priority INTEGER NOT NULL DEFAULT 0,
	enabled INTEGER NOT NULL DEFAULT 1,
	secret TEXT
);

CREATE TABLE IF NOT EXISTS provider_models(
	provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
	connection_key TEXT NOT NULL DEFAULT '',
	model TEXT NOT NULL,
	upstream_protocol TEXT,
	upstream_base_url TEXT,
	source TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1,
	PRIMARY KEY(provider_id, connection_key, model)
);

CREATE TABLE IF NOT EXISTS key_state(
	credential_id TEXT PRIMARY KEY,
	status TEXT NOT NULL,
	consecutive_failures INTEGER NOT NULL DEFAULT 0,
	cooldown_until INTEGER,
	last_used_at INTEGER,
	consecutive_uses INTEGER NOT NULL DEFAULT 0,
	backoff_level INTEGER NOT NULL DEFAULT 0,
	requests INTEGER NOT NULL DEFAULT 0,
	failures INTEGER NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS settings(
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS daily_usage(
	day TEXT NOT NULL,
	provider_id TEXT NOT NULL,
	connection_id TEXT NOT NULL,
	provider_label TEXT NOT NULL,
	connection_label TEXT NOT NULL,
	model TEXT NOT NULL,
	client_protocol TEXT NOT NULL,
	requests INTEGER NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	cached_input_tokens INTEGER NOT NULL DEFAULT 0,
	reasoning_tokens INTEGER NOT NULL DEFAULT 0,
	unknown_token_requests INTEGER NOT NULL DEFAULT 0,
	latency_ms_sum INTEGER NOT NULL DEFAULT 0,
	latency_count INTEGER NOT NULL DEFAULT 0,
	ttft_ms_sum INTEGER NOT NULL DEFAULT 0,
	ttft_count INTEGER NOT NULL DEFAULT 0,
	gen_ms_sum INTEGER NOT NULL DEFAULT 0,
	gen_output_tokens INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY(day, provider_id, connection_id, model, client_protocol)
);

-- One row per upstream key per day: every attempt that key made, how many
-- failed, and the tokens and generation time of the ones that succeeded.
CREATE TABLE IF NOT EXISTS key_usage(
	day TEXT NOT NULL,
	provider_id TEXT NOT NULL,
	connection_id TEXT NOT NULL,
	credential_id TEXT NOT NULL,
	connection_label TEXT NOT NULL,
	credential_label TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	failures INTEGER NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	gen_ms_sum INTEGER NOT NULL DEFAULT 0,
	gen_output_tokens INTEGER NOT NULL DEFAULT 0,
	last_used_at INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY(day, provider_id, connection_id, credential_id)
);

CREATE TABLE IF NOT EXISTS hourly_usage(
	day TEXT NOT NULL,
	hour INTEGER NOT NULL,
	requests INTEGER NOT NULL DEFAULT 0,
	errors INTEGER NOT NULL DEFAULT 0,
	input_tokens INTEGER NOT NULL DEFAULT 0,
	output_tokens INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY(day, hour)
);

CREATE TABLE IF NOT EXISTS quota_history(
	pool_id TEXT NOT NULL,
	connection_key TEXT NOT NULL,
	at INTEGER NOT NULL,
	fraction REAL NOT NULL,
	PRIMARY KEY(pool_id, connection_key, at)
);

CREATE INDEX IF NOT EXISTS quota_history_pool_at ON quota_history(pool_id, at);

CREATE TABLE IF NOT EXISTS import_id_map(
	old_kind TEXT NOT NULL,
	old_id TEXT NOT NULL,
	new_id TEXT NOT NULL,
	PRIMARY KEY(old_kind, old_id)
);
`;

export function migrate(db: DatabaseSync): void {
	db.exec("CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
	const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
	if (row !== undefined && Number(row.value) >= SCHEMA_VERSION) return;

	db.exec("BEGIN");
	try {
		db.exec(TABLES);
		addMissingColumns(db);
		db.prepare(
			"INSERT INTO meta(key, value) VALUES('schema_version', ?) " +
				"ON CONFLICT(key) DO UPDATE SET value = excluded.value",
		).run(String(SCHEMA_VERSION));
		db.exec("COMMIT");
	} catch (err) {
		db.exec("ROLLBACK");
		throw err;
	}
}

// Columns added after a table first shipped. CREATE TABLE IF NOT EXISTS does
// not touch an existing table, so older databases gain them here.
const ADDED_COLUMNS: ReadonlyArray<[table: string, column: string]> = [
	["daily_usage", "latency_ms_sum"],
	["daily_usage", "latency_count"],
	["daily_usage", "ttft_ms_sum"],
	["daily_usage", "ttft_count"],
	["daily_usage", "gen_ms_sum"],
	["daily_usage", "gen_output_tokens"],
];

function addMissingColumns(db: DatabaseSync): void {
	for (const [table, column] of ADDED_COLUMNS) {
		const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name));
		if (!cols.includes(column)) {
			db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT 0`);
		}
	}
}
