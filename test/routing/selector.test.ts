import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { createAccount } from "../../src/domain/account.ts";
import { accountId, modelId, providerId, type AccountId } from "../../src/domain/ids.ts";
import { createAccountState, createModelState } from "../../src/domain/state.ts";
import type { Candidate } from "../../src/routing/selector.ts";
import { FillFirstSelector, RoundRobinSelector, SoonestResetSelector } from "../../src/routing/selector.ts";

const NOW = 1_700_000_000_000;
const PROVIDER = providerId("agy");
const MODEL = modelId("agy/gemini-3-pro");

function candidate(id: string, priority = 0, enabled = true): Candidate {
	return {
		account: createAccount({ id, provider: "agy", label: id, priority, enabled, secret: "s" }),
		state: createAccountState(),
	};
}

function benched(id: string, until: number, priority = 0): Candidate {
	const base = candidate(id, priority);
	return {
		account: base.account,
		state: createAccountState({
			models: [[MODEL, createModelState({ reason: "quota", retryAfter: until })]],
		}),
	};
}

function pickedIds(selector: RoundRobinSelector | FillFirstSelector | SoonestResetSelector, candidates: Candidate[], picks: number): string[] {
	const ids: string[] = [];
	for (let i = 0; i < picks; i++) {
		const result = selector.pick(PROVIDER, MODEL, candidates, NOW + i);
		assert.equal(result.kind, "picked");
		if (result.kind === "picked") ids.push(result.account.id);
	}
	return ids;
}

test("round-robin rotates through ID-sorted accounts and wraps", () => {
	const selector = new RoundRobinSelector();
	const candidates = [candidate("c"), candidate("a"), candidate("b")];
	assert.deepEqual(pickedIds(selector, candidates, 7), ["a", "b", "c", "a", "b", "c", "a"]);
});

test("round-robin ring order survives filtered accounts", () => {
	const selector = new RoundRobinSelector();
	const all = [candidate("a"), candidate("b"), candidate("c")];
	assert.deepEqual(pickedIds(selector, all, 3), ["a", "b", "c"]);
	// "b" is benched; the ring resumes at the successor of "c" among survivors.
	const filtered = [all[0]!, benched("b", NOW + 60_000), all[2]!];
	assert.deepEqual(pickedIds(selector, filtered, 4), ["a", "c", "a", "c"]);
});

test("fill-first always picks the first ID in the tier", () => {
	const selector = new FillFirstSelector();
	const candidates = [candidate("c"), candidate("a"), candidate("b")];
	assert.deepEqual(pickedIds(selector, candidates, 3), ["a", "a", "a"]);
});

test("lowest priority tier wins over strategy order", () => {
	const selector = new FillFirstSelector();
	const candidates = [candidate("z-low", 5), candidate("a-high", 1), candidate("m-mid", 3)];
	assert.equal(selector.pick(PROVIDER, MODEL, candidates, NOW).kind, "picked");
	const result = selector.pick(PROVIDER, MODEL, candidates, NOW);
	assert.equal(result.kind === "picked" && result.account.id, "a-high");
});

test("round-robin only rotates inside the winning tier", () => {
	const selector = new RoundRobinSelector();
	const candidates = [
		candidate("p0-a", 0),
		candidate("p0-b", 0),
		candidate("p1-a", 1),
		candidate("p1-b", 1),
	];
	assert.deepEqual(pickedIds(selector, candidates, 4), ["p0-a", "p0-b", "p0-a", "p0-b"]);
});

test("all accounts blocked returns the earliest retry", () => {
	const selector = new FillFirstSelector();
	const candidates = [
		benched("a", NOW + 5_000),
		benched("b", NOW + 1_500),
		benched("c", NOW + 9_000),
	];
	const result = selector.pick(PROVIDER, MODEL, candidates, NOW);
	assert.equal(result.kind, "blocked");
	if (result.kind === "blocked") {
		assert.equal(result.retryAfterMs, 1_500);
		assert.equal(result.byAccount.length, 3);
		assert.equal(result.byAccount[0]?.block.reason, "quota");
	}
});

test("soonest-reset picks the account whose quota resets soonest", () => {
	const resets = new Map<string, number | null>([
		["a", NOW + 30_000],
		["b", NOW + 10_000],
		["c", null],
	]);
	const selector = new SoonestResetSelector((id: AccountId) => resets.get(id) ?? null);
	const candidates = [candidate("a"), candidate("b"), candidate("c")];
	const first = selector.pick(PROVIDER, MODEL, candidates, NOW);
	assert.equal(first.kind === "picked" && first.account.id, "b");
	// "b" was just used; with resets unchanged it still resets soonest.
	const second = selector.pick(PROVIDER, MODEL, candidates, NOW + 1);
	assert.equal(second.kind === "picked" && second.account.id, "b");
});

test("soonest-reset breaks reset ties by least recently used, unknown last", () => {
	const resets = new Map<string, number | null>([
		["a", NOW + 10_000],
		["b", NOW + 10_000],
		["c", null],
	]);
	const selector = new SoonestResetSelector((id: AccountId) => resets.get(id) ?? null);
	const candidates = [candidate("a"), candidate("b"), candidate("c")];
	// Never-used "a" and "b" tie on reset; "a" wins on ID after LRU tie.
	const r1 = selector.pick(PROVIDER, MODEL, candidates, NOW);
	assert.equal(r1.kind === "picked" && r1.account.id, "a");
	// "a" was just used, so the tied "b" is now least recently used.
	const r2 = selector.pick(PROVIDER, MODEL, candidates, NOW + 1);
	assert.equal(r2.kind === "picked" && r2.account.id, "b");
	// Unknown reset "c" only wins once both known accounts are benched.
	const blocked = [benched("a", NOW + 60_000), benched("b", NOW + 60_000), candidate("c")];
	const r3 = selector.pick(PROVIDER, MODEL, blocked, NOW + 2);
	assert.equal(r3.kind === "picked" && r3.account.id, "c");
});

test("soonest-reset reads each eligible reset once per pick", () => {
	const calls = new Map<AccountId, number>();
	const selector = new SoonestResetSelector((id: AccountId) => {
		calls.set(id, (calls.get(id) ?? 0) + 1);
		return NOW + 10_000;
	});
	const candidates = [
		candidate("c"),
		candidate("a"),
		candidate("b"),
		benched("blocked", NOW + 60_000),
		candidate("other-tier", 1),
	];
	const result = selector.pick(PROVIDER, MODEL, candidates, NOW);
	assert.equal(result.kind === "picked" && result.account.id, "a");
	assert.deepEqual([...calls.entries()].sort(), [["a", 1], ["b", 1], ["c", 1]]);
});

test("pick over 168 accounts stays under 0.2 ms p95", () => {
	const selector = new RoundRobinSelector();
	const candidates = Array.from({ length: 168 }, (_, i) => candidate(`acct-${String(i).padStart(3, "0")}`));
	for (let i = 0; i < 500; i++) selector.pick(PROVIDER, MODEL, candidates, NOW + i);
	const durations: number[] = [];
	for (let i = 0; i < 3000; i++) {
		const start = performance.now();
		selector.pick(PROVIDER, MODEL, candidates, NOW + 10_000 + i);
		durations.push(performance.now() - start);
	}
	durations.sort((a, b) => a - b);
	const p95 = durations[Math.floor(durations.length * 0.95)]!;
	assert.ok(p95 < 0.2, `p95 ${p95.toFixed(3)} ms`);
});
