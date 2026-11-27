import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import { insertCall, setArtifact } from "../../src/logs/rows.ts";
import { runRetention } from "../../src/logs/retention.ts";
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
	insertCall(db, makeCall({ id, startedAt, state, endedAt: state === "done" || state === "failed" ? startedAt + 10 : null }));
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

test("byte budget deletes oldest artifact-carrying calls first", (t) => {
	const { db, dataDir } = tempSeed(t);
	seed(db, dataDir, "a-oldest", NOW - 5 * DAY, "done", 300);
	seed(db, dataDir, "b-mid", NOW - 4 * DAY, "done", 300);
	seed(db, dataDir, "c-new", NOW - 3 * DAY, "done", 300);
	seed(db, dataDir, "d-no-artifact", NOW - 6 * DAY, "done", 0);

	const result = runRetention(db, dataDir, { days: 7, bytes: 400, failedDays: 30 }, NOW);
	// total 900 > 400: delete a (300) -> 600 > 400: delete b (300) -> 300 <= 400.
	// The artifact-less oldest row d is untouched by the budget pass.
	assert.deepEqual(result.deletedIds.sort(), ["a-oldest", "b-mid"]);
	assert.equal(count(db), 2);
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
	// 30-day window, so only the done call is eligible and removed.
	const result = runRetention(db, dataDir, { days: 7, bytes: 50, failedDays: 30 }, NOW);
	assert.deepEqual(result.deletedIds, ["new-done"]);
	assert.equal(count(db), 1);
	db.close();
});

function tempSeed(t: TestContext): { db: DatabaseSync; dataDir: string } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-retention-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return { db: openDb(join(dir, "switchyard.sqlite")), dataDir: join(dir, "data") };
}
