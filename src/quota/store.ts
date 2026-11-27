import type { DatabaseSync } from "node:sqlite";
import { withTransaction } from "../storage/db.ts";
import { nullableNumberValue, numberValue, stringValue } from "../storage/rows.ts";
import type { QuotaWindow } from "./types.ts";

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

// Latest sample per (account, pool, model) — the current quota picture.
export function latestQuotaSamples(db: DatabaseSync, accountId?: string): QuotaSample[] {
	const rows = (
		accountId === undefined
			? db.prepare(`
				SELECT s.* FROM quota_samples s
				JOIN (SELECT provider_id, account_id, pool, model, MAX(at) AS at
				      FROM quota_samples GROUP BY provider_id, account_id, pool, model) latest
				  ON latest.provider_id = s.provider_id AND latest.account_id = s.account_id
				 AND latest.pool = s.pool AND latest.model = s.model AND latest.at = s.at
				ORDER BY s.provider_id, s.account_id, s.pool, s.model
			`).all()
			: db.prepare(`
				SELECT s.* FROM quota_samples s
				JOIN (SELECT provider_id, account_id, pool, model, MAX(at) AS at
				      FROM quota_samples WHERE account_id = ?
				      GROUP BY provider_id, account_id, pool, model) latest
				  ON latest.provider_id = s.provider_id AND latest.account_id = s.account_id
				 AND latest.pool = s.pool AND latest.model = s.model AND latest.at = s.at
				WHERE s.account_id = ?
				ORDER BY s.provider_id, s.account_id, s.pool, s.model
			`).all(accountId, accountId)
	) as Row[];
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

