-- Ported from omniroute/src/lib/db/core.ts call_logs @ d3f06ea6 (index row per
-- request, artifact file per request), reshaped to the domain Call/Attempt.
CREATE TABLE calls (
	id TEXT PRIMARY KEY,
	state TEXT NOT NULL CHECK (state IN ('pending', 'streaming', 'done', 'failed', 'cancelled')),
	started_at INTEGER NOT NULL,
	first_byte_at INTEGER,
	ended_at INTEGER,
	client TEXT NOT NULL,
	client_protocol TEXT NOT NULL,
	stream INTEGER NOT NULL DEFAULT 0 CHECK (stream IN (0, 1)),
	provider TEXT NOT NULL,
	model TEXT NOT NULL,
	session_id TEXT,
	account_id TEXT,
	account_label TEXT,
	sticky TEXT CHECK (sticky IN ('new', 'kept', 'rebound')),
	status INTEGER,
	failure TEXT CHECK (failure IN ('upstream_http', 'stream_truncated', 'network', 'no_account', 'all_blocked', 'bad_request', 'unknown_model', 'internal')),
	error_summary TEXT,
	tokens_quality TEXT CHECK (tokens_quality IN ('complete', 'inconsistent', 'unclassified')),
	tokens_total INTEGER,
	tokens_input_total INTEGER,
	tokens_input_uncached INTEGER,
	tokens_input_cache_read INTEGER,
	tokens_input_cache_write INTEGER,
	tokens_output_total INTEGER,
	tokens_output_non_reasoning INTEGER,
	tokens_output_reasoning INTEGER,
	tokens_unclassified INTEGER,
	artifact_path TEXT,
	artifact_bytes INTEGER,
	artifact_sha256 TEXT
);

CREATE INDEX calls_started_at_idx ON calls(started_at);
CREATE INDEX calls_state_idx ON calls(state);
CREATE INDEX calls_provider_started_at_idx ON calls(provider, started_at);
CREATE INDEX calls_session_idx ON calls(session_id);

CREATE TABLE call_attempts (
	call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
	ordinal INTEGER NOT NULL,
	account_id TEXT NOT NULL,
	account_label TEXT NOT NULL DEFAULT '',
	started_at INTEGER NOT NULL,
	ended_at INTEGER,
	status INTEGER,
	failure TEXT CHECK (failure IN ('upstream_http', 'stream_truncated', 'network', 'no_account', 'all_blocked', 'bad_request', 'unknown_model', 'internal')),
	error_summary TEXT,
	benched_scope TEXT CHECK (benched_scope IN ('account', 'model')),
	benched_until INTEGER,
	benched_reason TEXT,
	PRIMARY KEY (call_id, ordinal)
);
