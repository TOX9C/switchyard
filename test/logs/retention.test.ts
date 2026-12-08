import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { insertCall, setArtifact } from "../../src/logs/rows.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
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

test("idle recorder startup enforces the disk cap without deleting recent metadata", async (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "startup-failed", NOW - DAY, "failed", 100);
	const path = join(dataDir, "calls/2026-01-01/startup-failed.json.zst");
	const recorder = createCallRecorder({ db, dataDir, now: () => NOW, retention: { bytes: 0 } });
	try {
		assert.equal(existsSync(path), true, "startup only queues retention");
		await recorder.flush();
		assert.equal(existsSync(path), false);
		const row = db.prepare("SELECT state, artifact_path FROM calls WHERE id = 'startup-failed'").get();
		assert.equal(row?.state, "failed");
		assert.equal(row?.artifact_path, null);
	} finally {
		await recorder.close();
		db.close();
	}
});

test("age retention deletes old calls, keeps failed calls longer", async (t) => {
	const { db, dataDir } = tempSeed(t);
	// 10 days old: done -> deleted (window 7d), failed -> kept (window 30d)
	seed(db, dataDir, "old-done", NOW - 10 * DAY, "done", 100);
	seed(db, dataDir, "old-failed", NOW - 10 * DAY, "failed", 100);
	seed(db, dataDir, "very-old-failed", NOW - 40 * DAY, "failed", 100);
	seed(db, dataDir, "fresh", NOW - DAY, "done", 100);

	const result = await runRetention(db, dataDir, { days: 7, bytes: 1 << 30, failedDays: 30 }, NOW);
	assert.deepEqual(result.deletedIds.sort(), ["old-done", "very-old-failed"]);
	assert.equal(count(db), 2);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/old-done.json.zst")), false);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/old-failed.json.zst")), true);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/fresh.json.zst")), true);
	db.close();
});

test("byte budget removes oldest payloads without deleting call rows", async (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "a-oldest", NOW - 5 * DAY, "done", 300);
	seed(db, dataDir, "b-mid", NOW - 4 * DAY, "done", 300);
	seed(db, dataDir, "c-new", NOW - 3 * DAY, "done", 300);
	seed(db, dataDir, "d-no-artifact", NOW - 6 * DAY, "done", 0);

	const result = await runRetention(db, dataDir, { days: 7, bytes: 400, failedDays: 30 }, NOW);
	// Total 900 > 400: the first two payloads are enough to get under the cap.
	assert.deepEqual(result.deletedIds, []);
	assert.equal(count(db), 4);
	assert.equal(result.freedArtifactBytes, 600);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/a-oldest.json.zst")), false);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/b-mid.json.zst")), false);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/c-new.json.zst")), true);
	db.close();
});

test("hard byte cap evicts even recent failures without deleting their metadata", async (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "old-failed", NOW - 10 * DAY, "failed", 500);
	seed(db, dataDir, "new-failed", NOW - DAY, "failed", 100);
	seed(db, dataDir, "new-done", NOW - DAY, "done", 100);

	const result = await runRetention(db, dataDir, { days: 7, bytes: 50, failedDays: 30 }, NOW);
	assert.deepEqual(result.deletedIds, []);
	assert.equal(count(db), 3);
	assert.equal(result.freedArtifactBytes, 700);
	assert.deepEqual(db.prepare("SELECT id FROM calls WHERE artifact_path IS NOT NULL").all(), []);
	for (const id of ["old-failed", "new-failed", "new-done"]) {
		assert.equal(existsSync(join(dataDir, `calls/2026-01-01/${id}.json.zst`)), false);
	}
	assert.equal(queryUsage(db, "24h", { now: NOW }).totals.requests, 2);
	db.close();
});

test("byte budget leaves metadata intact when removing the payload fails", async (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "unremovable", NOW - 2 * DAY, "done", 100);
	seed(db, dataDir, "other", NOW - DAY, "done", 100);
	const path = join(dataDir, "calls/2026-01-01/unremovable.json.zst");
	rmSync(path);
	mkdirSync(path);
	writeFileSync(join(path, "child"), "fixture");
	const result = await runRetention(db, dataDir, { bytes: 50 }, NOW);
	assert.equal(result.freedArtifactBytes, 100);
	assert.equal(db.prepare("SELECT artifact_bytes FROM calls WHERE id = 'unremovable'").get()?.artifact_bytes, 100);
	assert.equal(db.prepare("SELECT artifact_bytes FROM calls WHERE id = 'other'").get()?.artifact_bytes, null);
	db.close();
});

test("recent orphan files count against the hard ceiling, including a zero cap", async (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "failure", NOW - DAY, "failed", 20);
	const orphan = join(dataDir, "calls/2026-01-01/orphan.json.zst");
	writeFileSync(orphan, Buffer.alloc(10));
	await runRetention(db, dataDir, { bytes: 0 }, NOW);
	assert.equal(existsSync(orphan), false);
	assert.equal(existsSync(join(dataDir, "calls/2026-01-01/failure.json.zst")), false);
	assert.equal(db.prepare("SELECT state FROM calls WHERE id = 'failure'").get()?.state, "failed");
	db.close();
});

function tempSeed(t: TestContext): { db: DatabaseSync; dataDir: string } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-retention-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return { db: openDb(join(dir, "switchyard.sqlite")), dataDir: join(dir, "data") };
}
