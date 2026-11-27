CREATE TABLE daily_usage (
	day TEXT NOT NULL,
	provider_id TEXT NOT NULL,
	account_id TEXT NOT NULL,
	model TEXT NOT NULL,
	client_protocol TEXT NOT NULL,
	requests INTEGER NOT NULL DEFAULT 0,
	failures INTEGER NOT NULL DEFAULT 0,
	input_uncached INTEGER NOT NULL DEFAULT 0,
	cache_read INTEGER NOT NULL DEFAULT 0,
	cache_write INTEGER NOT NULL DEFAULT 0,
	output_non_reasoning INTEGER NOT NULL DEFAULT 0,
	reasoning INTEGER NOT NULL DEFAULT 0,
	unclassified INTEGER NOT NULL DEFAULT 0,
	inconsistent_requests INTEGER NOT NULL DEFAULT 0,
	unknown_usage_requests INTEGER NOT NULL DEFAULT 0,
	latency_ms_sum INTEGER NOT NULL DEFAULT 0,
	latency_count INTEGER NOT NULL DEFAULT 0,
	ttft_ms_sum INTEGER NOT NULL DEFAULT 0,
	ttft_count INTEGER NOT NULL DEFAULT 0,
	gen_ms_sum INTEGER NOT NULL DEFAULT 0,
	gen_output_tokens INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, provider_id, account_id, model, client_protocol)
);

CREATE INDEX daily_usage_day_idx ON daily_usage(day);

CREATE TABLE hourly_usage (
	day TEXT NOT NULL,
	hour INTEGER NOT NULL,
	requests INTEGER NOT NULL DEFAULT 0,
	failures INTEGER NOT NULL DEFAULT 0,
	input_total INTEGER NOT NULL DEFAULT 0,
	output_total INTEGER NOT NULL DEFAULT 0,
	PRIMARY KEY (day, hour)
);
