-- Bound live quota reads by freshness and serve dashboard filters from indexes.
CREATE INDEX quota_samples_at ON quota_samples(at);
CREATE INDEX call_attempts_account_time ON call_attempts(account_id, started_at);
CREATE INDEX calls_model ON calls(model);
CREATE INDEX calls_client ON calls(client);
CREATE INDEX calls_account_label ON calls(account_id, account_label) WHERE account_id IS NOT NULL;
