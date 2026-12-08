import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { insertCall, setArtifact } from "../../src/logs/rows.ts";
import { runRetention } from "../../src/logs/retention.ts";
import { queryUsage } from "../../src/usage/query.ts";
import { accountId } from "../../src/domain/ids.ts";
import { openDb } from "../../src/storage/db.ts";
import { makeCall } from "./helpers.ts";
import type { CallState } from "../../src/domain/call.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function seed(
	db: DatabaseSync,
	dataDir: string,
	id: string,
	startedAt: number,
	state: CallState,
	artifactBytes = 0,
) {
	insertCall(db, makeCall({ id, startedAt, state, endedAt: state === "done" || state === "failed" ? startedAt + 10 : null, accountId: accountId("fixture") }));
	if (artifactBytes > 0) {
		const rel = `calls/2026-01-01/${id}.json.zst`;
		const abs = join(dataDir, rel);
		mkdirSync(join(dataDir, "calls", "2026-01-01"), { recursive: true });
		writeFileSync(abs, Buffer.alloc(artifactBytes, 1));
		setArtifact(db, id, rel, artifactBytes, "sha");
	}
}

function count(db: DatabaseSync): number {
	return (db.prepare("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n;
}

test("age retention deletes old calls, keeps failed calls longer", (t) => {
	const { db, dataDir } = tempSeed(t);
	// 10 days old: done -> deleted (window 7d), failed -> kept (window 30d)
	seed(db, dataDir, "old-done", NOW - 10 * DAY, "done", 100);
	seed(db, dataDir, "old-failed", NOW - 10 * DAY, "failed", 100);
	seed(db, dataDir, "very-old-failed", NOW - 40 * DAY, "failed", 100);
	seed(db, dataDir, "fresh", NOW - DAY, "done", 100);

	const result = runRetention(db, dataDir, { days: 7, bytes: 1 << 30, failedDays: 30 }, NOW);
	assert.deepEqual(result.deletedIds.sort(), ["old-done", "very-old-failed"]);
	assert.equal(count(db), 2);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/old-done.json.zst")), false);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/old-failed.json.zst")), true);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/fresh.json.zst")), true);
	db.close();
});

test("byte budget removes oldest payloads without deleting call rows", (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "a-oldest", NOW - 5 * DAY, "done", 300);
	seed(db, dataDir, "b-mid", NOW - 4 * DAY, "done", 300);
	seed(db, dataDir, "c-new", NOW - 3 * DAY, "done", 300);
	seed(db, dataDir, "d-no-artifact", NOW - 6 * DAY, "done", 0);

	const result = runRetention(db, dataDir, { days: 7, bytes: 400, failedDays: 30 }, NOW);
	// Total 900 > 400: the first two payloads are enough to get under the cap.
	assert.deepEqual(result.deletedIds, []);
	assert.equal(count(db), 4);
	assert.equal(result.freedArtifactBytes, 600);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/a-oldest.json.zst")), false);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/b-mid.json.zst")), false);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/c-new.json.zst")), true);
	db.close();
});

test("budget keeps failed calls until their longer window", (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "old-failed", NOW - 10 * DAY, "failed", 500);
	seed(db, dataDir, "new-done", NOW - DAY, "done", 100);

	// Budget 50 < 600 total. Oldest is the failed call, but it is inside its
	// 30-day window, so only the done call's artifact is eligible.
	const result = runRetention(db, dataDir, { days: 7, bytes: 50, failedDays: 30 }, NOW);
	assert.deepEqual(result.deletedIds, []);
	assert.equal(count(db), 2);
	assert.equal(result.freedArtifactBytes, 100);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/new-done.json.zst")), false);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/old-failed.json.zst")), true);
	assert.equal(queryUsage(db, "24h", { now: NOW }).totals.requests, 1);
	assert.equal(db.prepare("SELECT artifact_path FROM calls WHERE id = 'new-done'").get()?.artifact_path, null);
	db.close();
});

test("byte budget leaves metadata intact when removing the payload fails", (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "unremovable", NOW - 2 * DAY, "done", 100);
	seed(db, dataDir, "other", NOW - DAY, "done", 100);
	const path = join(dataDir, "calls/2026-01-01/unremovable.json.zst");
	rmSync(path);
	mkdirSync(path);
	writeFileSync(join(path, "child"), "fixture");
	const result = runRetention(db, dataDir, { bytes: 50 }, NOW);
	assert.equal(result.freedArtifactBytes, 100);
	assert.equal(db.prepare("SELECT artifact_bytes FROM calls WHERE id = 'unremovable'").get()?.artifact_bytes, 100);
	assert.equal(db.prepare("SELECT artifact_bytes FROM calls WHERE id = 'other'").get()?.artifact_bytes, null);
	db.close();
});

function tempSeed(t: TestContext): { db: DatabaseSync; dataDir: string } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-retention-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return { db: openDb(join(dir, "switchyard.sqlite")), dataDir: join(dir, "data") };
}
