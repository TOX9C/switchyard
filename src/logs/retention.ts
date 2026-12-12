// Ported from omniroute/src/lib/usage/callLogRotation.ts and
// callLogRetention.ts @ d3f06ea6 (oldest-first deletion, orphan artifact
// sweep), extended with a total byte budget and a longer window for failures.
import { readdir, rmdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { withTransaction } from "../storage/db.ts";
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
	evictedIds: string[];
	orphanBytes: number;
	indexedBytes: number;
};

type ArtifactRow = { id: string; started_at: number; artifact_path: string | null; artifact_bytes: number | null };

function settingNumber(db: DatabaseSync, key: string, fallback: number): number {
	const value = getSetting<unknown>(db, key);
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : fallback;
}

export function retentionBytes(db: DatabaseSync, overrides: RetentionOverrides = {}): number {
	return overrides.bytes ?? settingNumber(db, RETENTION_BYTES_KEY, DEFAULT_RETENTION_BYTES);
}

export function resolveRetention(db: DatabaseSync, overrides: RetentionOverrides = {}): RetentionSettings {
	return {
		days: overrides.days ?? settingNumber(db, RETENTION_DAYS_KEY, DEFAULT_RETENTION_DAYS),
		bytes: retentionBytes(db, overrides),
		failedDays: overrides.failedDays ?? settingNumber(db, RETENTION_FAILED_DAYS_KEY, DEFAULT_RETENTION_FAILED_DAYS),
	};
}

async function deleteArtifactFile(dataDir: string, relativePath: string | null): Promise<boolean> {
	if (relativePath === null) return false;
	try {
		await unlink(join(dataDir, relativePath));
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

// Byte eviction is independent of call age and state, including failures.
export async function evictArtifactBytes(db: DatabaseSync, dataDir: string, excess: number, onEvict?: (id: string) => void) {
	const evictedIds: string[] = [];
	let freedBytes = 0;
	if (excess <= 0) return { evictedIds, freedBytes };
	let afterTime = Number.MIN_SAFE_INTEGER;
	let afterId = "";
	const next = db.prepare(`
		SELECT id, started_at, artifact_path, artifact_bytes FROM calls
		WHERE artifact_path IS NOT NULL AND (started_at, id) > (?, ?)
		ORDER BY started_at, id LIMIT ?
	`);
	const clear = db.prepare("UPDATE calls SET artifact_path = NULL, artifact_bytes = NULL, artifact_sha256 = NULL WHERE id = ?");
	while (freedBytes < excess) {
		const rows = next.all(afterTime, afterId, DELETE_BATCH) as ArtifactRow[];
		for (const row of rows) {
			afterTime = row.started_at;
			afterId = row.id;
			if (!await deleteArtifactFile(dataDir, row.artifact_path)) continue;
			clear.run(row.id);
			freedBytes += row.artifact_bytes ?? 0;
			evictedIds.push(row.id);
			onEvict?.(row.id);
			if (freedBytes >= excess) break;
		}
		if (rows.length < DELETE_BATCH) break;
	}
	return { evictedIds, freedBytes };
}

async function sweepOrphanArtifacts(db: DatabaseSync, dataDir: string, now: number, orphanCap: number, result: RetentionResult): Promise<void> {
	const callsDir = join(dataDir, "calls");
	const days = await readdir(callsDir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	const referenced = db.prepare("SELECT 1 FROM calls WHERE artifact_path = ?");
	for (const day of days) {
		if (!day.isDirectory()) continue;
		const dir = join(callsDir, day.name);
		const entries = await readdir(dir, { withFileTypes: true });
		let remaining = entries.length;
		for (let i = 0; i < entries.length; i++) {
			if (i > 0 && i % DELETE_BATCH === 0) await setImmediate();
			const file = entries[i]!;
			if (!file.isFile() || !/\.json\.zst(?:\.[\w.-]+\.tmp)?$/.test(file.name)) continue;
			const rel = `calls/${day.name}/${file.name}`;
			if (referenced.get(rel) !== undefined) continue;
			const info = await stat(join(dataDir, rel));
			const canDelete = now - info.mtimeMs >= ORPHAN_MIN_AGE_MS || result.orphanBytes + info.size > orphanCap;
			if (canDelete && await deleteArtifactFile(dataDir, rel)) {
				result.deletedArtifacts += 1;
				remaining -= 1;
			} else {
				result.orphanBytes += info.size;
			}
		}
		if (remaining === 0) await rmdir(dir).catch(() => {});
	}
}

export async function runRetention(
	db: DatabaseSync,
	dataDir: string,
	overrides: RetentionOverrides = {},
	now: number = Date.now(),
	changes?: { onDelete(ids: string[]): void; onEvict(id: string): void },
): Promise<RetentionResult> {
	const settings = resolveRetention(db, overrides);
	const result: RetentionResult = {
		deletedCalls: 0, deletedArtifacts: 0, freedArtifactBytes: 0,
		deletedIds: [], evictedIds: [], orphanBytes: 0, indexedBytes: 0,
	};
	const cutoff = now - settings.days * DAY_MS;
	const failedCutoff = now - settings.failedDays * DAY_MS;
	const expired = db.prepare(`
		SELECT id, artifact_path, artifact_bytes FROM calls
		WHERE (state NOT IN ('pending', 'streaming', 'failed') AND started_at < ?)
		   OR (state = 'failed' AND started_at < ?)
		ORDER BY started_at LIMIT ?
	`);
	const deleteCall = db.prepare("DELETE FROM calls WHERE id = ?");
	for (;;) {
		const rows = expired.all(cutoff, failedCutoff, DELETE_BATCH) as ArtifactRow[];
		if (rows.length === 0) break;
		for (const row of rows) {
			if (row.artifact_path !== null && await deleteArtifactFile(dataDir, row.artifact_path)) {
				result.deletedArtifacts += 1;
				result.freedArtifactBytes += row.artifact_bytes ?? 0;
			}
		}
		const batch: string[] = [];
		withTransaction(db, () => {
			for (const { id } of rows) {
				deleteCall.run(id);
				result.deletedIds.push(id);
				batch.push(id);
			}
		});
		changes?.onDelete(batch);
		result.deletedCalls += rows.length;
		if (rows.length < DELETE_BATCH) break;
		await setImmediate();
	}

	await sweepOrphanArtifacts(db, dataDir, now, settings.bytes, result);
	const { total } = db.prepare("SELECT COALESCE(SUM(artifact_bytes), 0) AS total FROM calls WHERE artifact_path IS NOT NULL").get() as { total: number };
	const evicted = await evictArtifactBytes(db, dataDir, total + result.orphanBytes - settings.bytes, changes?.onEvict);
	result.evictedIds = evicted.evictedIds;
	result.indexedBytes = total - evicted.freedBytes;
	result.deletedArtifacts += evicted.evictedIds.length;
	result.freedArtifactBytes += evicted.freedBytes;
	return result;
}

