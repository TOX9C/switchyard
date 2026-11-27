CREATE TABLE providers (
	id TEXT PRIMARY KEY,
	label TEXT NOT NULL DEFAULT '',
	enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE TABLE accounts (
	id TEXT PRIMARY KEY,
	provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
	label TEXT NOT NULL,
	priority INTEGER NOT NULL DEFAULT 0,
	enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
	secret_sealed TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL
);

CREATE INDEX accounts_provider_idx ON accounts(provider_id);

CREATE TABLE account_state (
	account_id TEXT PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
	account_retry_after INTEGER,
	account_reason TEXT CHECK (account_reason IN ('unauthorized', 'payment_required')),
	updated_at INTEGER NOT NULL
);

CREATE TABLE account_model_state (
	account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
	model TEXT NOT NULL,
	retry_after INTEGER,
	backoff_level INTEGER NOT NULL DEFAULT 0,
	reason TEXT CHECK (reason IN ('quota', 'not_found', 'forbidden', 'transient', 'stream_truncated')),
	last_error_status INTEGER,
	last_error_summary TEXT,
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (account_id, model)
);

CREATE TABLE settings (
	key TEXT PRIMARY KEY,
	value TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
