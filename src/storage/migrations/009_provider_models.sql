CREATE TABLE provider_models (
	provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
	model TEXT NOT NULL,
	enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
	updated_at INTEGER NOT NULL,
	PRIMARY KEY (provider_id, model)
);

DROP TABLE account_models;
