-- Orphan cleanup probes one file at a time without scanning the call table.
CREATE INDEX calls_artifact_path_idx ON calls(artifact_path) WHERE artifact_path IS NOT NULL;
