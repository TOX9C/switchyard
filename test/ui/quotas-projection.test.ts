import assert from "node:assert/strict";
import { test } from "node:test";
import {
	forecastDrain,
	forecastPool,
	groupResets,
	recordedDrain,
	recordedPoints,
	recordedRises,
	type ProjAccount,
	type ProjPoint,
} from "../../ui/screens/quotas-projection.ts";

const H = 3_600_000;
const NOW = 1_800_000_000_000;

function at(hours: number): number {
	return NOW + hours * H;
}

function account(overrides: Partial<ProjAccount> & { accountId: string }): ProjAccount {
	return { used: 0, burnPerHour: null, resetAt: null, ...overrides };
}

// Points as [hours from now, remaining] pairs, rounded so float drift in the
// simulation does not decide the comparison.
function shape(points: readonly ProjPoint[]): Array<[number, number]> {
	return points.map((p) => [Math.round(((p.at - NOW) / H) * 1000) / 1000, Math.round(p.remaining * 1000) / 1000]);
}

test("periodic resets draw a sawtooth with a vertical jump at each reset", () => {
	const f = forecastPool({
		now: NOW,
		endAt: at(12),
		periodMs: 5 * H,
		future: "same",
		accounts: [account({ accountId: "a", used: 0.5, burnPerHour: 10, resetAt: at(2) })],
	});
	assert.deepEqual(shape(f.points), [
		[0, 0.5],
		[2, 0.3],
		[2, 1],
		[7, 0.5],
		[7, 1],
		[12, 0.5],
		[12, 1],
	]);
	assert.deepEqual(
		f.resets.map((r) => [r.accountId, (r.at - NOW) / H, Math.round(r.restored * 1000) / 1000]),
		[["a", 2, 0.7], ["a", 7, 0.5], ["a", 12, 0.5]],
	);
	assert.equal(f.nextReset?.at, at(2));
	assert.equal(f.poolEmptyAt, null);
	assert.equal(f.firstEmpty, null);
});

test("an account that fills clamps at used = 1 and bends the line there", () => {
	const f = forecastPool({
		now: NOW,
		endAt: at(5),
		periodMs: null,
		future: "same",
		accounts: [account({ accountId: "a", used: 0.8, burnPerHour: 20 }), account({ accountId: "b" })],
	});
	assert.deepEqual(shape(f.points), [
		[0, 1.2],
		[1, 1],
		[5, 1],
	]);
	assert.deepEqual(f.firstEmpty, { accountId: "a", at: at(1) });
	assert.equal(f.poolEmptyAt, null);
	assert.equal(f.nextReset, null);
});

test("the pool empties when every account fills before its reset, then recovers", () => {
	const f = forecastPool({
		now: NOW,
		endAt: at(8),
		periodMs: 24 * H,
		future: "same",
		accounts: [
			account({ accountId: "a", used: 0.5, burnPerHour: 50, resetAt: at(6) }),
			account({ accountId: "b", used: 0, burnPerHour: 25, resetAt: at(6) }),
		],
	});
	assert.deepEqual(shape(f.points), [
		[0, 1.5],
		[1, 0.75],
		[4, 0],
		[6, 0],
		[6, 2],
		[8, 0.5],
	]);
	assert.equal(f.poolEmptyAt, at(4));
	assert.deepEqual(f.firstEmpty, { accountId: "a", at: at(1) });
	assert.deepEqual(groupResets(f.resets), [{ at: at(6), restored: 2 }]);
	assert.deepEqual(f.nextReset, { at: at(6), accountId: "a", restored: 1 });
});

test("an already exhausted pool is empty now", () => {
	const f = forecastPool({
		now: NOW,
		endAt: at(3),
		periodMs: null,
		future: "same",
		accounts: [account({ accountId: "a", used: 1 }), account({ accountId: "b", used: 1.2 })],
	});
	assert.equal(f.poolEmptyAt, NOW);
	assert.deepEqual(f.firstEmpty, { accountId: "a", at: NOW });
	assert.deepEqual(shape(f.points), [
		[0, 0],
		[3, 0],
	]);
});

test("future usage none keeps the line flat and resets restore only what was used", () => {
	const f = forecastPool({
		now: NOW,
		endAt: at(10),
		periodMs: 5 * H,
		future: "none",
		accounts: [account({ accountId: "a", used: 0.4, burnPerHour: 30, resetAt: at(3) })],
	});
	assert.deepEqual(shape(f.points), [
		[0, 0.6],
		[3, 0.6],
		[3, 1],
		[8, 1],
		[10, 1],
	]);
	assert.deepEqual(f.resets, [{ at: at(3), accountId: "a", restored: 0.4 }]);
	assert.equal(f.poolEmptyAt, null);
	assert.equal(f.firstEmpty, null);
});

test("without a usable period only the known reset happens", () => {
	for (const periodMs of [null, 30 * 60_000]) {
		const f = forecastPool({
			now: NOW,
			endAt: at(20),
			periodMs,
			future: "same",
			accounts: [account({ accountId: "a", used: 0.5, burnPerHour: 10, resetAt: at(2) })],
		});
		assert.equal(f.resets.length, 1);
		assert.deepEqual(shape(f.points), [
			[0, 0.5],
			[2, 0.3],
			[2, 1],
			[12, 0],
			[20, 0],
		]);
		assert.equal(f.poolEmptyAt, at(12));
		assert.deepEqual(f.firstEmpty, { accountId: "a", at: at(12) });
	}
});

test("a reset that already passed restarts the account from zero now", () => {
	const f = forecastPool({
		now: NOW,
		endAt: at(6),
		periodMs: 5 * H,
		future: "none",
		accounts: [account({ accountId: "a", used: 0.9, resetAt: at(-1) })],
	});
	assert.deepEqual(shape(f.points), [
		[0, 1],
		[4, 1],
		[6, 1],
	]);
	assert.deepEqual(f.resets, []);
});

test("resets at the same instant group into one jump", () => {
	assert.deepEqual(
		groupResets([
			{ at: at(1), accountId: "a", restored: 0.5 },
			{ at: at(1), accountId: "b", restored: 0.25 },
			{ at: at(3), accountId: "a", restored: 1 },
		]),
		[
			{ at: at(1), restored: 0.75 },
			{ at: at(3), restored: 1 },
		],
	);
});

test("recorded share converts to the pool sum and rises merge into one jump", () => {
	const points = recordedPoints(
		[
			{ at: at(0), share: 0.5, accountCount: 2 },
			{ at: at(1), share: 0.75, accountCount: 2 },
			{ at: at(2), share: 1, accountCount: 2 },
			{ at: at(3), share: 0.9, accountCount: 1 },
			{ at: at(4), share: 0.91, accountCount: 1 },
		],
	);
	assert.deepEqual(shape(points), [
		[0, 1],
		[1, 1.5],
		[2, 2],
		[3, 0.9],
		[4, 0.91],
	]);
	assert.deepEqual(recordedRises(points, 0.05), [{ at: at(2), restored: 1 }]);
});

test("drain is the positive part of the decrease per hour, resets count as zero", () => {
	const drain = recordedDrain(
		[
			{ at: at(0), share: 1, accountCount: 2 },
			{ at: at(1), share: 0.9, accountCount: 2 },
			{ at: at(2), share: 1, accountCount: 2 },
			{ at: at(3), share: 0.8, accountCount: 2 },
		],
	);
	assert.deepEqual(
		drain.map((p) => [(p.at - NOW) / H, Math.round(p.drain * 1000) / 1000]),
		[
			[0, 20],
			[1, 20],
			[1, 0],
			[2, 0],
			[2, 40],
			[3, 40],
		],
	);
});

test("forecast drain follows the burn rate and skips the vertical reset jumps", () => {
	const f = forecastPool({
		now: NOW,
		endAt: at(12),
		periodMs: 5 * H,
		future: "same",
		accounts: [account({ accountId: "a", used: 0.5, burnPerHour: 10, resetAt: at(2) })],
	});
	const drain = forecastDrain(f);
	assert.equal(drain[0]?.at, NOW);
	assert.equal(drain.at(-1)?.at, at(12));
	for (const p of drain) assert.ok(Math.abs(p.drain - 10) < 1e-6, `drain ${p.drain} at ${p.at}`);
});
