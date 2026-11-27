CREATE TABLE quota_samples (
	at INTEGER NOT NULL,
	provider_id TEXT NOT NULL,
	account_id TEXT NOT NULL,
	pool TEXT NOT NULL,
	model TEXT NOT NULL DEFAULT '',
	used_fraction REAL,
	remaining REAL,
	"limit" REAL,
	reset_at INTEGER
);

-- model is '' for account/pool-level windows; the unique key makes sampler
-- ticks and the importer idempotent.
CREATE UNIQUE INDEX quota_samples_key
	ON quota_samples(provider_id, account_id, pool, model, at);

CREATE INDEX quota_samples_pool_at ON quota_samples(provider_id, pool, at);
