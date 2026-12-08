-- Timestamps are not revisions: edits and delete/recreate can share a clock tick.
ALTER TABLE providers ADD COLUMN config_revision TEXT NOT NULL DEFAULT '';
ALTER TABLE providers ADD COLUMN config_route TEXT;

-- The revision changes only when the wire route changes. Mirror the adapter
-- defaults in providers/{config,compatible,nvidia,opencode}.ts; the fixed
-- adapters registered in main.ts never consume these endpoint overrides.
CREATE VIEW provider_config_routes AS
WITH configured AS (
	SELECT p.id, p.base_url, p.default_protocol,
		CASE WHEN p.base_url IS NULL AND json_valid(s.value) THEN s.value END AS legacy
	FROM providers p LEFT JOIN settings s ON s.key = 'provider_config.' || p.id
), resolved AS (
	SELECT id, coalesce(base_url,
		CASE WHEN json_type(legacy, '$.baseUrl') = 'text'
			AND trim(json_extract(legacy, '$.baseUrl'), char(9,10,11,12,13,32)) <> ''
			THEN json_extract(legacy, '$.baseUrl') END,
		CASE id
			WHEN 'nvidia' THEN 'https://integrate.api.nvidia.com/v1'
			WHEN 'opencode-go' THEN 'https://opencode.ai/zen/go/v1'
			WHEN 'opencode-zen' THEN 'https://opencode.ai/zen/v1'
		END) AS endpoint,
		coalesce(default_protocol, CASE WHEN json_extract(legacy, '$.protocol') IN
			('openai-chat', 'openai-responses', 'anthropic', 'gemini') THEN json_extract(legacy, '$.protocol') END,
			'openai-chat') AS protocol
	FROM configured
)
SELECT id, CASE WHEN endpoint IS NOT NULL
	AND id NOT IN ('antigravity', 'claude-code', 'codex', 'copilot', 'devin', 'kimi', 'xai')
	THEN json_array(rtrim(endpoint, '/'), protocol) END AS route
FROM resolved;

-- Most existing rows can keep their cooldowns. Older builds gave a legacy
-- protocol precedence when the provider row had no base URL; clear state
-- only where adopting the row protocol changes this effective route.
CREATE TEMP VIEW provider_config_upgrade_accounts AS
SELECT a.id FROM accounts a
JOIN providers p ON p.id = a.provider_id
JOIN provider_config_routes r ON r.id = p.id AND r.route IS NOT NULL
JOIN settings s ON s.key = 'provider_config.' || p.id
WHERE p.base_url IS NULL AND p.default_protocol IS NOT NULL
	AND CASE WHEN json_valid(s.value) THEN json_extract(s.value, '$.protocol') END
		IN ('openai-chat', 'openai-responses', 'anthropic', 'gemini')
	AND CASE WHEN json_valid(s.value) THEN json_extract(s.value, '$.protocol') END <> p.default_protocol;
DELETE FROM account_state WHERE account_id IN (SELECT id FROM provider_config_upgrade_accounts);
DELETE FROM account_model_state WHERE account_id IN (SELECT id FROM provider_config_upgrade_accounts);
DROP VIEW provider_config_upgrade_accounts;
UPDATE providers SET config_route = (SELECT route FROM provider_config_routes WHERE id = providers.id);

CREATE TRIGGER provider_config_on_insert AFTER INSERT ON providers BEGIN
	UPDATE providers SET config_revision = lower(hex(randomblob(16))),
		config_route = (SELECT route FROM provider_config_routes WHERE id = NEW.id)
	WHERE id = NEW.id;
END;

CREATE TRIGGER provider_config_on_update AFTER UPDATE OF base_url, default_protocol ON providers
WHEN OLD.config_route IS NOT (SELECT route FROM provider_config_routes WHERE id = NEW.id)
BEGIN
	UPDATE providers SET config_revision = lower(hex(randomblob(16))),
		config_route = (SELECT route FROM provider_config_routes WHERE id = NEW.id)
	WHERE id = NEW.id;
END;

-- Legacy endpoint config only participates while there is no base URL in the row.
-- Reuse the endpoint update trigger to compare the resolved route, not raw JSON.
CREATE TRIGGER provider_config_on_legacy_insert AFTER INSERT ON settings
WHEN NEW.key GLOB 'provider_config.*'
BEGIN
	UPDATE providers SET base_url = base_url
	WHERE id = substr(NEW.key, length('provider_config.') + 1) AND base_url IS NULL;
END;

CREATE TRIGGER provider_config_on_legacy_update AFTER UPDATE OF value ON settings
WHEN NEW.key GLOB 'provider_config.*' AND OLD.value IS NOT NEW.value
BEGIN
	UPDATE providers SET base_url = base_url
	WHERE id = substr(NEW.key, length('provider_config.') + 1) AND base_url IS NULL;
END;

CREATE TRIGGER provider_config_on_legacy_delete AFTER DELETE ON settings
WHEN OLD.key GLOB 'provider_config.*'
BEGIN
	UPDATE providers SET base_url = base_url
	WHERE id = substr(OLD.key, length('provider_config.') + 1) AND base_url IS NULL;
END;

CREATE TRIGGER provider_config_invalidate_route_state AFTER UPDATE OF config_route ON providers
WHEN OLD.config_route IS NOT NEW.config_route
BEGIN
	-- Explicit disables are policy, not discovery results.
	DELETE FROM provider_models WHERE provider_id = NEW.id AND enabled = 1;
	DELETE FROM account_state WHERE account_id IN (SELECT id FROM accounts WHERE provider_id = NEW.id);
	DELETE FROM account_model_state WHERE account_id IN (SELECT id FROM accounts WHERE provider_id = NEW.id);
END;
