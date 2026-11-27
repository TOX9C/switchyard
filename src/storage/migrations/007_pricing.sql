-- Price overrides and refresh results. Rows with source 'manual' are written
-- by PUT /api/pricing/:model and are never touched by POST /api/pricing/refresh;
-- 'refresh' rows come from the models.dev snapshot fetch. Rates are USD per 1M
-- tokens; NULL means "no rate for that bucket" (callers apply defaults).
CREATE TABLE pricing_overrides (
	model TEXT PRIMARY KEY,
	input REAL,
	cache_read REAL,
	cache_write REAL,
	output REAL,
	reasoning REAL,
	source TEXT NOT NULL CHECK (source IN ('manual', 'refresh')),
	updated_at INTEGER NOT NULL
);
