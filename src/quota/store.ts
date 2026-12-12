import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "../storage/db.ts";
import { nullableNumberValue, numberValue, stringValue } from "../storage/rows.ts";
import { QUOTA_FRESH_MS, type QuotaWindow } from "./types.ts";

export const QUOTA_RETENTION_MS = 30 * 24 * 3_600_000;

export type QuotaSample = {
	at: number;
	providerId: string;
	accountId: string;
	pool: string;
	model: string;
	usedFraction: number | null;
	remaining: number | null;
	limit: number | null;
	resetAt: number | null;
};

type Row = Record<string, unknown>;

function sampleFromRow(row: Row): QuotaSample {
	return {
		at: numberValue(row.at, "at"),
		providerId: stringValue(row.provider_id, "provider_id"),
		accountId: stringValue(row.account_id, "account_id"),
		pool: stringValue(row.pool, "pool"),
		model: stringValue(row.model, "model"),
		usedFraction: nullableNumberValue(row.used_fraction, "used_fraction"),
		remaining: nullableNumberValue(row.remaining, "remaining"),
		limit: nullableNumberValue(row.limit, "limit"),
		resetAt: nullableNumberValue(row.reset_at, "reset_at"),
	};
}

export function insertQuotaSamples(
	db: DatabaseSync,
	providerId: string,
	accountId: string,
	at: number,
	windows: readonly QuotaWindow[],
): number {
	const insert = db.prepare(`
		INSERT OR IGNORE INTO quota_samples
			(at, provider_id, account_id, pool, model, used_fraction, remaining, "limit", reset_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
	`);
	let written = 0;
	withTransaction(db, () => {
		for (const w of windows) {
			if (w.usedFraction === null && w.remaining === null) continue;
			const result = insert.run(
				at,
				providerId,
				accountId,
				w.pool,
				w.model ?? "",
				w.usedFraction,
				w.remaining,
				w.limit,
				w.resetAt,
			);
			written += Number(result.changes);
		}
	});
	return written;
}

// Latest observation as of now per window, only for enabled accounts on
// enabled providers. Use only these samples to compute live capacity.
export function latestQuotaSamples(
	db: DatabaseSync, now: number, accountId?: string, options: { liveOnly?: boolean; provider?: string } = {},
): QuotaSample[] {
	// Discover window identities from the covering index, then seek one
	// predecessor per identity. Live-only readers use the shorter time range.
	if (!options.liveOnly && accountId === undefined && options.provider === undefined) {
		return db.prepare(`
			WITH windows AS (
				SELECT DISTINCT provider_id, account_id, pool, model FROM quota_samples
			)
			SELECT q.* FROM windows w
			JOIN accounts a ON a.id = w.account_id AND a.provider_id = w.provider_id
			JOIN providers p ON p.id = w.provider_id
			JOIN quota_samples q ON q.rowid = (
				SELECT rowid FROM quota_samples
				WHERE provider_id = w.provider_id AND account_id = w.account_id AND pool = w.pool AND model = w.model
					AND at <= ? ORDER BY at DESC LIMIT 1
			)
			WHERE a.enabled AND p.enabled
			ORDER BY q.provider_id, q.account_id, q.pool, q.model
		`).all(now).map(sampleFromRow);
	}
	const scope = [
		accountId === undefined ? "" : "AND a.id = ?",
		options.provider === undefined ? "" : "AND p.id = ?",
		options.liveOnly ? "AND q.at > ?" : "",
	].join(" ");
	const params = [accountId, options.provider, options.liveOnly ? now - QUOTA_FRESH_MS : undefined]
		.filter((v) => v !== undefined);
	const rows = db.prepare(`
		WITH latest AS (
			SELECT q.provider_id, q.account_id, q.pool, q.model, MAX(q.at) AS at
			FROM quota_samples q ${options.liveOnly ? "INDEXED BY quota_samples_at" : ""}
			JOIN accounts a ON a.id = q.account_id AND a.provider_id = q.provider_id
			JOIN providers p ON p.id = q.provider_id
			WHERE a.enabled = 1 AND p.enabled = 1 AND q.at <= ? ${scope}
			GROUP BY q.provider_id, q.account_id, q.pool, q.model
		)
		SELECT q.* FROM latest JOIN quota_samples q USING (provider_id, account_id, pool, model, at)
		ORDER BY q.provider_id, q.account_id, q.pool, q.model
	`).all(now, ...params);
	return rows.map(sampleFromRow);
}

// Pool discovery for history includes samples detached from current accounts.
export function recordedQuotaPools(db: DatabaseSync, now: number): Array<{ providerId: string; pool: string; latestAt: number }> {
	return db.prepare(`
		WITH pools AS (SELECT DISTINCT provider_id, pool FROM quota_samples)
		SELECT p.provider_id AS providerId, p.pool, q.at AS latestAt FROM pools p
		JOIN quota_samples q ON q.rowid = (
			SELECT rowid FROM quota_samples WHERE provider_id = p.provider_id AND pool = p.pool
				AND at BETWEEN ? AND ? AND (used_fraction IS NOT NULL OR remaining IS NOT NULL)
			ORDER BY at DESC LIMIT 1
		)
	`).all(now - QUOTA_RETENTION_MS, now) as Array<{ providerId: string; pool: string; latestAt: number }>;
}

// Share the dashboard's raw observations across burn-window changes. Any
// local write or external commit invalidates the snapshot. Future samples
// becoming visible and a clock moving backwards also require a new read.
// Projections still evaluate reset, staleness, retention and burn at request time.
export function createQuotaSnapshotReader(db: DatabaseSync) {
	const revision = db.prepare("SELECT total_changes() AS local, data_version AS external FROM pragma_data_version");
	const next = db.prepare("SELECT MIN(at) AS at FROM quota_samples WHERE at > ?");
	let cached: {
		at: number; until: number; local: number; external: number;
		latest: QuotaSample[]; pools: ReturnType<typeof recordedQuotaPools>;
	} | undefined;
	return (now: number) => {
		const { local, external } = revision.get() as { local: number; external: number };
		if (!cached || now < cached.at || now >= cached.until || cached.local !== local || cached.external !== external) {
			const until = next.get(now)?.at;
			cached = {
				at: now, until: typeof until === "number" ? until : Infinity, local, external,
				latest: latestQuotaSamples(db, now), pools: recordedQuotaPools(db, now),
			};
		}
		return { latest: cached.latest, pools: cached.pools.filter(p => p.latestAt >= now - QUOTA_RETENTION_MS) };
	};
}

// Read only contributing windows. A single indexed predecessor per model
// suffices: burnPerHour uses only the newest timestamp across the account,
// including all ties at that timestamp for the worst-usage reduction.
export function quotaBurnSamples(
	db: DatabaseSync, provider: string, pool: string, current: ReadonlyMap<string, ReadonlyMap<string, QuotaSample>>,
	now: number, burnMs: number,
): QuotaSample[] {
	const keys = [...current].flatMap(([id, models]) => [...models.keys()].map(model => [id, model]));
	const rows = db.prepare(`
		WITH windows AS (
			SELECT value ->> 0 AS account_id, value ->> 1 AS model FROM json_each(?)
		)
		SELECT q.* FROM windows w CROSS JOIN quota_samples q
		WHERE q.provider_id = ? AND q.account_id = w.account_id AND q.pool = ? AND q.model = w.model
			AND q.at > ? AND q.at <= ?
		UNION ALL
		SELECT q.* FROM windows w CROSS JOIN quota_samples q
		WHERE q.rowid = (
			SELECT rowid FROM quota_samples
			WHERE provider_id = ? AND account_id = w.account_id AND pool = ? AND model = w.model
				AND at BETWEEN ? AND ? AND (used_fraction IS NOT NULL OR remaining IS NOT NULL)
			ORDER BY at DESC LIMIT 1
		)
	`).all(JSON.stringify(keys), provider, pool, now - burnMs, now, provider, pool, now - QUOTA_RETENTION_MS, now - burnMs);
	return rows.map(sampleFromRow);
}

// All samples for one pool of one provider since `fromAt`, oldest first.
export function quotaSamplesForPool(
	db: DatabaseSync,
	providerId: string,
	pool: string,
	fromAt: number,
): QuotaSample[] {
	const rows = db.prepare(`
		SELECT * FROM quota_samples
		WHERE provider_id = ? AND pool = ? AND at >= ?
		ORDER BY account_id, at
	`).all(providerId, pool, fromAt) as Row[];
	return rows.map(sampleFromRow);
}

export function pruneQuotaSamples(db: DatabaseSync, before: number): number {
	const result = db.prepare("DELETE FROM quota_samples WHERE at < ?").run(before);
	return Number(result.changes);
}

export function pruneQuotaSamplesIfDue(db: DatabaseSync, now: number, lastPrune: number): number {
	if (now - lastPrune < 3_600_000) return lastPrune;
	pruneQuotaSamples(db, now - QUOTA_RETENTION_MS);
	return now;
}

export function latestSampleAt(db: DatabaseSync): number | null {
	const row = db.prepare("SELECT MAX(at) AS at FROM quota_samples").get() as Row | undefined;
	const at = row === undefined ? null : nullableNumberValue(row.at, "at");
	return at;
}

