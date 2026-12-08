-- Timestamps are not revisions: edits and delete/recreate can share a clock tick.
ALTER TABLE providers ADD COLUMN config_revision TEXT NOT NULL DEFAULT '';

CREATE TRIGGER provider_config_on_insert AFTER INSERT ON providers BEGIN
	UPDATE providers SET config_revision = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;

CREATE TRIGGER provider_config_on_update AFTER UPDATE OF base_url, default_protocol ON providers
WHEN OLD.base_url IS NOT NEW.base_url OR OLD.default_protocol IS NOT NEW.default_protocol
BEGIN
	UPDATE providers SET config_revision = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;

-- Legacy endpoint config only participates while there is no base URL in the row.
CREATE TRIGGER provider_config_on_legacy_insert AFTER INSERT ON settings
WHEN NEW.key GLOB 'provider_config.*'
BEGIN
	UPDATE providers SET config_revision = lower(hex(randomblob(16)))
	WHERE id = substr(NEW.key, length('provider_config.') + 1) AND base_url IS NULL;
END;

CREATE TRIGGER provider_config_on_legacy_update AFTER UPDATE OF value ON settings
WHEN NEW.key GLOB 'provider_config.*' AND OLD.value IS NOT NEW.value
BEGIN
	UPDATE providers SET config_revision = lower(hex(randomblob(16)))
	WHERE id = substr(NEW.key, length('provider_config.') + 1) AND base_url IS NULL;
END;

CREATE TRIGGER provider_config_on_legacy_delete AFTER DELETE ON settings
WHEN OLD.key GLOB 'provider_config.*'
BEGIN
	UPDATE providers SET config_revision = lower(hex(randomblob(16)))
	WHERE id = substr(OLD.key, length('provider_config.') + 1) AND base_url IS NULL;
END;

CREATE TRIGGER provider_config_invalidate_models AFTER UPDATE OF config_revision ON providers
WHEN OLD.config_revision IS NOT NEW.config_revision
BEGIN
	-- Explicit disables are policy, not discovery results.
	DELETE FROM provider_models WHERE provider_id = NEW.id AND enabled = 1;
END;
