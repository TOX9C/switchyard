// Ported from omniroute/src/lib/usage/callLogRotation.ts and
// callLogRetention.ts @ d3f06ea6 (oldest-first deletion, orphan artifact
// sweep), extended with a total byte budget and a longer window for failures.
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { getSetting } from "../storage/settings.ts";

export const RETENTION_DAYS_KEY = "logs.retentionDays";
export const RETENTION_BYTES_KEY = "logs.retentionBytes";
export const RETENTION_FAILED_DAYS_KEY = "logs.retentionFailedDays";

export const DEFAULT_RETENTION_DAYS = 7;
export const DEFAULT_RETENTION_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_RETENTION_FAILED_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;
const DELETE_BATCH = 500;
const ORPHAN_MIN_AGE_MS = 5 * 60 * 1000;

export type RetentionSettings = {
	days: number;
	bytes: number;
	failedDays: number;
};

export type RetentionOverrides = Partial<RetentionSettings>;

export type RetentionResult = {
	deletedCalls: number;
	deletedArtifacts: number;
	freedArtifactBytes: number;
	deletedIds: string[];
};

type CallAgeRow = { id: string; started_at: number; state: string; artifact_path: string | null; artifact_bytes: number | null };

function settingNumber(db: DatabaseSync, key: string, fallback: number): number {
	const value = getSetting<unknown>(db, key);
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function resolveRetention(db: DatabaseSync, overrides: RetentionOverrides = {}): RetentionSettings {
	return {
		days: overrides.days ?? settingNumber(db, RETENTION_DAYS_KEY, DEFAULT_RETENTION_DAYS),
		bytes: overrides.bytes ?? settingNumber(db, RETENTION_BYTES_KEY, DEFAULT_RETENTION_BYTES),
		failedDays: overrides.failedDays ?? settingNumber(db, RETENTION_FAILED_DAYS_KEY, DEFAULT_RETENTION_FAILED_DAYS),
	};
}

function deleteArtifactFile(dataDir: string, relativePath: string | null): number {
	if (relativePath === null) return 0;
	try {
		rmSync(join(dataDir, relativePath), { force: true });
		return 1;
	} catch {
		return 0;
	}
}

function removeEmptyDirs(dataDir: string): void {
	const callsDir = join(dataDir, "calls");
	if (!existsSync(callsDir)) return;
	for (const day of readdirSync(callsDir)) {
		const dir = join(callsDir, day);
		try {
			if (statSync(dir).isDirectory() && readdirSync(dir).length === 0) rmSync(dir, { recursive: true, force: true });
		} catch {
			// Best effort cleanup only.
		}
	}
}

function deleteCallRows(db: DatabaseSync, dataDir: string, ids: string[]): { calls: number; artifacts: number; bytes: number } {
	let artifacts = 0;
	let bytes = 0;
	for (let i = 0; i < ids.length; i += DELETE_BATCH) {
		const chunk = ids.slice(i, i + DELETE_BATCH);
		const placeholders = chunk.map(() => "?").join(", ");
		const rows = db
			.prepare(`SELECT artifact_path, artifact_bytes FROM calls WHERE id IN (${placeholders})`)
			.all(...chunk) as Array<{ artifact_path: string | null; artifact_bytes: number | null }>;
		for (const row of rows) {
			artifacts += deleteArtifactFile(dataDir, row.artifact_path);
			bytes += row.artifact_bytes ?? 0;
		}
		db.prepare(`DELETE FROM call_attempts WHERE call_id IN (${placeholders})`).run(...chunk);
		db.prepare(`DELETE FROM calls WHERE id IN (${placeholders})`).run(...chunk);
	}
	return { calls: ids.length, artifacts, bytes };
}

function totalArtifactBytes(db: DatabaseSync): number {
	const row = db.prepare("SELECT COALESCE(SUM(artifact_bytes), 0) AS total FROM calls").get() as { total: number };
	return row.total;
}

// Evict payload files oldest-first, independently of call and attempt retention.
// Failed payloads remain protected by their longer age window.
function enforceByteBudget(
	db: DatabaseSync,
	dataDir: string,
	settings: RetentionSettings,
	now: number,
	result: RetentionResult,
): void {
	if (settings.bytes <= 0) return;
	const failedCutoff = now - settings.failedDays * DAY_MS;
	let excess = totalArtifactBytes(db) - settings.bytes;
	if (excess <= 0) return;
	let afterTime = Number.MIN_SAFE_INTEGER;
	let afterId = "";
	const next = db.prepare(`
		SELECT id, started_at, artifact_path, artifact_bytes FROM calls
		WHERE artifact_path IS NOT NULL AND (state <> 'failed' OR started_at < ?)
		  AND (started_at, id) > (?, ?)
		ORDER BY started_at, id LIMIT ?
	`);
	const clear = db.prepare("UPDATE calls SET artifact_path = NULL, artifact_bytes = NULL, artifact_sha256 = NULL WHERE id = ?");
	while (excess > 0) {
		const rows = next.all(failedCutoff, afterTime, afterId, DELETE_BATCH) as CallAgeRow[];
		for (const row of rows) {
			afterTime = row.started_at;
			afterId = row.id;
			if (deleteArtifactFile(dataDir, row.artifact_path) === 0) continue;
			clear.run(row.id);
			const bytes = row.artifact_bytes ?? 0;
			result.deletedArtifacts += 1;
			result.freedArtifactBytes += bytes;
			excess -= bytes;
			if (excess <= 0) return;
		}
		if (rows.length < DELETE_BATCH) return;
	}
}

function sweepOrphanArtifacts(db: DatabaseSync, dataDir: string, now: number, result: RetentionResult): void {
	const callsDir = join(dataDir, "calls");
	if (!existsSync(callsDir)) return;
	const referenced = new Set<string>();
	const rows = db.prepare("SELECT artifact_path FROM calls WHERE artifact_path IS NOT NULL").all() as Array<{ artifact_path: string }>;
	for (const row of rows) referenced.add(row.artifact_path);
	for (const day of readdirSync(callsDir)) {
		const dir = join(callsDir, day);
		let entries: string[];
		try {
			if (!statSync(dir).isDirectory()) continue;
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const file of entries) {
			if (!file.endsWith(".json.zst")) continue;
			const rel = `calls/${day}/${file}`;
			if (referenced.has(rel)) continue;
			const abs = join(dataDir, rel);
			try {
				if (now - statSync(abs).mtimeMs < ORPHAN_MIN_AGE_MS) continue;
				rmSync(abs, { force: true });
				result.deletedArtifacts += 1;
			} catch {
				// Best effort cleanup only.
			}
		}
	}
	removeEmptyDirs(dataDir);
}

export function runRetention(
	db: DatabaseSync,
	dataDir: string,
	overrides: RetentionOverrides = {},
	now: number = Date.now(),
): RetentionResult {
	const settings = resolveRetention(db, overrides);
	const result: RetentionResult = { deletedCalls: 0, deletedArtifacts: 0, freedArtifactBytes: 0, deletedIds: [] };
	const cutoff = now - settings.days * DAY_MS;
	const failedCutoff = now - settings.failedDays * DAY_MS;

	for (;;) {
		const rows = db
			.prepare(
				`SELECT id, started_at, state, artifact_path, artifact_bytes FROM calls
				 WHERE (state <> 'failed' AND started_at < ?) OR (state = 'failed' AND started_at < ?)
				 ORDER BY started_at ASC LIMIT ?`,
			)
			.all(cutoff, failedCutoff, DELETE_BATCH) as CallAgeRow[];
		if (rows.length === 0) break;
		const deleted = deleteCallRows(db, dataDir, rows.map((row) => row.id));
		result.deletedCalls += deleted.calls;
		result.deletedArtifacts += deleted.artifacts;
		result.freedArtifactBytes += deleted.bytes;
		result.deletedIds.push(...rows.map((row) => row.id));
		if (rows.length < DELETE_BATCH) break;
	}

	enforceByteBudget(db, dataDir, settings, now, result);
	sweepOrphanArtifacts(db, dataDir, now, result);
	return result;
}

