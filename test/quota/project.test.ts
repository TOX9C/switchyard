import assert from "node:assert/strict";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openDb } from "../../src/storage/db.ts";
import { createQuotaSnapshotReader, insertQuotaSamples } from "../../src/quota/store.ts";
import { projectPools } from "../../src/quota/project.ts";
import type { QuotaWindow } from "../../src/quota/types.ts";
import { upsertAccount, upsertProviderForTest } from "./helpers.ts";

const H = 3_600_000;
const NOW = 1_800_000_000_000;

function windowAt(used: number, resetAt: number | null): QuotaWindow {
	return { pool: "claude-code:weekly", model: null, usedFraction: used, remaining: 1 - used, limit: null, resetAt };
}

function seed(db: DatabaseSync, samples: Array<{ at: number; used: number }>, resetAt: number | null): void {
	upsertProviderForTest(db, "claude-code");
	upsertAccount(db, { id: "acc-1", provider: "claude-code", label: "Account", secret: "sealed" });
	for (const s of samples) {
		insertQuotaSamples(db, "claude-code", "acc-1", s.at, [windowAt(s.used, resetAt)]);
	}
}

test("projectPools computes burn rate, emptyAt and nextReset", () => {
	const db = openDb(":memory:");
	const resetAt = NOW + 8 * H;
	// 0.30 -> 0.35 -> 0.40 used over two hours: burn 0.05/h = 5%/h.
	seed(db, [
		{ at: NOW - 2 * H, used: 0.3 },
		{ at: NOW - H, used: 0.35 },
		{ at: NOW, used: 0.4 },
	], resetAt);

	const [pool] = projectPools(db, NOW);
	assert.ok(pool !== undefined);
	assert.equal(pool.providerId, "claude-code");
	assert.equal(pool.pool, "claude-code:weekly");
	assert.equal(pool.accountCount, 1);
	assert.ok(Math.abs(pool.burnPerHour! - 5) < 0.01);
	assert.equal(pool.nextResetAt, resetAt);
	assert.equal(pool.latestAt, NOW);
	// The reset zeroes usage, so the second cycle needs a full 1.0 at 5%/h:
	// empty 20h after the reset.
	assert.ok(pool.emptyAt !== null);
	assert.ok(pool.emptyAt! > resetAt);
	assert.ok(Math.abs(pool.emptyAt! - (resetAt + 20 * H)) < 2 * 60_000);
	db.close();
});

test("projectPools returns null emptyAt when burn is unknown or reset saves the pool", () => {
	const db = openDb(":memory:");
	// Single sample: no rate, no projection.
	seed(db, [{ at: NOW, used: 0.5 }], NOW + H);
	const [pool] = projectPools(db, NOW);
	assert.equal(pool!.burnPerHour, null);
	assert.equal(pool!.emptyAt, null);
	assert.equal(pool!.nextResetAt, NOW + H);
	db.close();
});

test("projectPools empties before reset when burn is fast", () => {
	const db = openDb(":memory:");
	const resetAt = NOW + 10 * H;
	seed(db, [
		{ at: NOW - 2 * H, used: 0.5 },
		{ at: NOW - H, used: 0.7 },
		{ at: NOW, used: 0.9 },
	], resetAt);
	const [pool] = projectPools(db, NOW);
	// 0.1 remaining at 0.2/h -> empty in 0.5h, well before the 10h reset.
	assert.ok(Math.abs(pool!.emptyAt! - (NOW + 30 * 60_000)) < 2 * 60_000);
	db.close();
});

test("projectPools aggregates accounts in one pool", () => {
	const db = openDb(":memory:");
	upsertProviderForTest(db, "claude-code");
	for (const [account, used] of [["a1", 0.2], ["a2", 0.4]] as const) {
		upsertAccount(db, { id: account, provider: "claude-code", label: account, secret: "sealed" });
		insertQuotaSamples(db, "claude-code", account, NOW - H, [windowAt(0.1, null)]);
		insertQuotaSamples(db, "claude-code", account, NOW, [windowAt(used, null)]);
	}
	const [pool] = projectPools(db, NOW);
	assert.equal(pool!.accountCount, 2);
	assert.ok(Math.abs(pool!.usedFraction - 0.6) < 1e-9);
	assert.ok(Math.abs(pool!.remainingFraction - 1.4) < 1e-9);
	db.close();
});

test("burn window ignores drops inside the window", () => {
	const db = openDb(":memory:");
	// A mid-window reset (used drops 0.9 -> 0.1) must not count as negative
	// burn; only the rise after it counts: 0.1 -> 0.2 over 2h = 5%/h.
	seed(db, [
		{ at: NOW - 2 * H, used: 0.9 },
		{ at: NOW - H, used: 0.1 },
		{ at: NOW, used: 0.2 },
	], null);
	const [pool] = projectPools(db, NOW);
	assert.ok(pool!.burnPerHour !== null);
	assert.ok(Math.abs(pool!.burnPerHour - 5) < 0.5);
	db.close();
});

test("burn uses the latest account baseline with ties across active models only", () => {
	using db = openDb(":memory:");
	seed(db, [], null);
	const add = (hours: number, model: string, used: number, resetAt: number | null = null) =>
		insertQuotaSamples(db, "claude-code", "acc-1", NOW - hours * H, [{ ...windowAt(used, resetAt), model }]);
	add(10, "old", 0.95);
	add(4, "one", 0.1);
	add(4, "two", 0.4);
	add(3, "expired", 1, NOW);
	for (const model of ["old", "one", "two"]) add(0, model, 0.7);
	add(-1, "two", 1);
	assert.equal(projectPools(db, NOW, 3 * H)[0].burnPerHour, 10);
	assert.equal(projectPools(db, NOW, 6 * H)[0].burnPerHour, 5);
});

test("raw quota snapshots invalidate on new writes, clock changes and scheduled observations", () => {
	using db = openDb(":memory:");
	seed(db, [{ at: NOW, used: 0.1 }, { at: NOW + H, used: 0.8 }], NOW + H / 2);
	const read = createQuotaSnapshotReader(db);
	const first = read(NOW);
	const expired = read(NOW + H / 2);
	assert.equal(expired.latest, first.latest);
	assert.equal(projectPools(db, NOW + H / 2, H, expired.latest, expired.pools)[0].accountCount, 0);
	assert.equal(read(NOW + H).latest[0].usedFraction, 0.8);
	assert.equal(read(NOW).latest[0].usedFraction, 0.1);
	insertQuotaSamples(db, "claude-code", "acc-1", NOW + 1, [windowAt(0.5, null)]);
	assert.equal(read(NOW + 1).latest[0].usedFraction, 0.5);
	db.exec("UPDATE accounts SET enabled = 0");
	assert.deepEqual(read(NOW + 1).latest, []);
	db.exec("DELETE FROM accounts");
	assert.equal(read(NOW + 1).pools.length, 1);
	assert.equal(read(NOW + 32 * 24 * H).pools.length, 0);
});
