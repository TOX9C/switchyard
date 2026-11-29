CREATE TABLE account_models (
	account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
	model TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (account_id, model)
);
