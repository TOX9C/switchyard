import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createAccount } from "../../src/domain/account.ts";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { createAccountState, createModelState } from "../../src/domain/state.ts";
import { createSelectorCache } from "../../src/pipeline/deps.ts";
import { insertQuotaSamples } from "../../src/quota/store.ts";
import { upsertAccount } from "../../src/storage/accounts.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { ExpiryFirstSelector } from "../../src/routing/expiry-first.ts";
import { LeastUsedSelector } from "../../src/routing/least-used.ts";
import { P2CSelector } from "../../src/routing/p2c.ts";
import { RandomSelector, StrictRandomSelector } from "../../src/routing/random.ts";
import { createSelectorFor, STRATEGIES, STRATEGY_NAMES } from "../../src/routing/strategies.ts";
import { createUsageTracker } from "../../src/routing/usage.ts";
import type { Candidate, Selector } from "../../src/routing/selector.ts";

const NOW = 1_700_000_000_000;
const PROVIDER = providerId("agy");
const MODEL = modelId("agy/gemini-3-pro");

function candidate(id: string, priority = 1, backoffLevel = 0): Candidate {
	return {
		account: createAccount({ id, provider: "agy", label: id, priority, enabled: true, secret: "s" }),
		state: createAccountState({
			models: [[MODEL, createModelState({ backoffLevel })]],
		}),
	};
}

function pickedId(selector: Selector, candidates: Candidate[], at = NOW): string {
	const result = selector.pick(PROVIDER, MODEL, candidates, at);
	assert.equal(result.kind, "picked");
	return result.kind === "picked" ? result.account.id : "";
}

// A scripted rng: each call returns the next queued value (clamped), then
// repeats the last one.
function scriptedRng(values: readonly number[]): () => number {
	let i = 0;
	return () => values[Math.min(i++, values.length - 1)]!;
}

test("createSelectorFor covers every strategy and rejects unknown names", () => {
	const db = new DatabaseSync(":memory:");
	const usage = createUsageTracker();
	const ctx = {
		db,
		now: () => NOW,
		usage,
		credentialExpiry: () => null,
		quotaHeadroom: () => null,
		rng: scriptedRng([0.5]),
	};
	for (const { name } of STRATEGIES) {
		const selector = createSelectorFor(name, ctx);
		assert.ok(selector !== null, name);
		assert.equal(typeof selector.pick, "function", name);
		assert.ok(STRATEGY_NAMES.has(name));
	}
	assert.equal(createSelectorFor("bogus", ctx), null);
	db.close();
});

test("p2c ignores stale quota headroom instead of favoring a formerly full account", () => {
	using db = openDb(":memory:");
	upsertProvider(db, { id: PROVIDER });
	putSetting(db, `routing.strategy.${PROVIDER}`, "p2c", NOW);
	const candidates = [candidate("a"), candidate("z")];
	for (const { account } of candidates) upsertAccount(db, account, NOW);
	const window = { pool: "antigravity:gemini", model: MODEL, usedFraction: 0, remaining: 1, limit: null, resetAt: NOW + 600_000 };
	insertQuotaSamples(db, PROVIDER, "z", NOW - 2 * 3_600_000, [window]);
	const selector = createSelectorCache(db, () => NOW, { usage: createUsageTracker() }).for(PROVIDER);
	assert.equal(pickedId(selector, candidates), "a");
	insertQuotaSamples(db, PROVIDER, "z", NOW - 1, [window]);
	assert.equal(pickedId(selector, candidates), "z");
});

test("random picks uniformly from the tier via the injected rng", () => {
	const candidates = [candidate("a"), candidate("b"), candidate("c")];
	assert.equal(pickedId(new RandomSelector(scriptedRng([0])), candidates), "a");
	assert.equal(pickedId(new RandomSelector(scriptedRng([0.99])), candidates), "c");
	assert.equal(pickedId(new RandomSelector(scriptedRng([0.5])), candidates), "b");
});

test("random stays inside the lowest priority tier", () => {
	const selector = new RandomSelector(scriptedRng([0.99]));
	const candidates = [candidate("p0-a", 1), candidate("p0-b", 1), candidate("p1-a", 5)];
	assert.equal(pickedId(selector, candidates), "p0-b");
});

test("strict-random serves each account once per shuffled cycle", () => {
	const selector = new StrictRandomSelector(scriptedRng([0.5]));
	const candidates = [candidate("a"), candidate("b"), candidate("c")];
	const picks = Array.from({ length: 6 }, (_, i) => pickedId(selector, candidates, NOW + i));
	// Fisher-Yates with rng 0.5 over [a,b,c] yields [a,c,b]; the reshuffle
	// repeats it because the anti-repeat swap only fires on a collision.
	assert.deepEqual(picks, ["a", "c", "b", "a", "c", "b"]);
});

test("least-used prefers never-used, then least recently used", () => {
	const usage = createUsageTracker();
	const selector = new LeastUsedSelector(usage);
	const candidates = [candidate("a"), candidate("b"), candidate("c")];
	assert.equal(pickedId(selector, candidates, NOW), "a");
	usage.notePick(accountId("a"), NOW);
	// "b" and "c" were never used; "a" now has a lastUsedAt.
	assert.equal(pickedId(selector, candidates, NOW + 1), "b");
	usage.notePick(accountId("b"), NOW + 1);
	assert.equal(pickedId(selector, candidates, NOW + 2), "c");
	usage.notePick(accountId("c"), NOW + 2);
	// All used: "a" is least recently used.
	assert.equal(pickedId(selector, candidates, NOW + 3), "a");
});

test("least-used orders by backoff level before recency", () => {
	const usage = createUsageTracker();
	const selector = new LeastUsedSelector(usage);
	const candidates = [candidate("a", 1, 4), candidate("b", 1, 0), candidate("c", 1, 1)];
	assert.equal(pickedId(selector, candidates, NOW), "b");
});

test("p2c with two candidates serves the healthier score", () => {
	const usage = createUsageTracker();
	// backoffLevel 5 adds min(40, 5*8)=40 to "a"; "b" is clean.
	const selector = new P2CSelector(usage, () => null, scriptedRng([0]));
	const candidates = [candidate("a", 1, 5), candidate("b", 1, 0)];
	assert.equal(pickedId(selector, candidates, NOW), "b");
});

test("p2c samples two of three candidates via the injected rng", () => {
	const usage = createUsageTracker();
	// rng 0,0 -> i=0, j=0->1: compares tier[0] ("a") vs tier[1] ("b").
	const selector = new P2CSelector(usage, () => null, scriptedRng([0, 0]));
	const candidates = [candidate("a", 1, 9), candidate("b", 1, 0), candidate("c", 1, 0)];
	assert.equal(pickedId(selector, candidates, NOW), "b");
});

test("expiry-first spends the soonest-expiring credential", () => {
	const usage = createUsageTracker();
	const expiry = new Map([
		["a", NOW + 60_000],
		["b", NOW + 10_000],
		["c", null],
	]);
	const selector = new ExpiryFirstSelector(usage, (account) => expiry.get(account.id) ?? null);
	const candidates = [candidate("a"), candidate("b"), candidate("c")];
	assert.equal(pickedId(selector, candidates, NOW), "b");
	// "c" has no expiry: it only wins once the expiring accounts are gone.
	assert.equal(pickedId(selector, [candidate("c")], NOW), "c");
});

test("expiry-first breaks equal expiries by least recently used", () => {
	const usage = createUsageTracker();
	const expiry = () => NOW + 10_000;
	const selector = new ExpiryFirstSelector(usage, expiry);
	const candidates = [candidate("a"), candidate("b")];
	assert.equal(pickedId(selector, candidates, NOW), "a");
	usage.notePick(accountId("a"), NOW);
	assert.equal(pickedId(selector, candidates, NOW + 1), "b");
});

test("expiry-first reads each eligible credential expiry once per pick", () => {
	const usage = createUsageTracker();
	const calls = new Map<string, number>();
	const selector = new ExpiryFirstSelector(usage, (account) => {
		calls.set(account.id, (calls.get(account.id) ?? 0) + 1);
		return NOW + 10_000;
	});
	const candidates = [candidate("c"), candidate("a"), candidate("b"), candidate("other-tier", 2)];
	assert.equal(pickedId(selector, candidates), "a");
	assert.deepEqual([...calls.entries()].sort(), [["a", 1], ["b", 1], ["c", 1]]);
});

test("usage tracker counts picks, finishes and the consecutive streak", () => {
	const usage = createUsageTracker();
	assert.deepEqual(usage.stats(accountId("a")), { lastUsedAt: null, inFlight: 0, requests: 0, consecutive: 0 });
	usage.notePick(accountId("a"), 100);
	usage.notePick(accountId("a"), 200);
	usage.notePick(accountId("b"), 300);
	assert.deepEqual(usage.stats(accountId("a")), { lastUsedAt: 200, inFlight: 2, requests: 2, consecutive: 2 });
	assert.deepEqual(usage.stats(accountId("b")), { lastUsedAt: 300, inFlight: 1, requests: 1, consecutive: 1 });
	usage.noteFinish(accountId("a"));
	assert.equal(usage.stats(accountId("a")).inFlight, 1);
	usage.noteFinish(accountId("a"));
	usage.noteFinish(accountId("a"));
	assert.equal(usage.stats(accountId("a")).inFlight, 0);
});

test("soonest reset ranks fresh usable, unknown, then exhausted across overlapping limits", () => {
	using db = openDb(":memory:");
	upsertProvider(db, { id: PROVIDER });
	putSetting(db, "routing.strategy.agy", "soonest-reset");
	const candidates = [candidate("a"), candidate("b"), candidate("c")];
	for (const { account } of candidates) upsertAccount(db, account, NOW);
	const window = { pool: "antigravity:gemini", model: MODEL, usedFraction: 0, remaining: 1, limit: null, resetAt: NOW + 60_000 };
	const empty = { ...window, pool: "weekly", usedFraction: 1, remaining: 0, resetAt: NOW + 120_000 };
	insertQuotaSamples(db, PROVIDER, "a", NOW, [window, empty]);
	insertQuotaSamples(db, PROVIDER, "b", NOW, [{ ...window, resetAt: NOW + 600_000 }]);
	insertQuotaSamples(db, PROVIDER, "c", NOW - 2 * 3_600_000, [empty]);
	const selector = createSelectorCache(db, () => NOW, { usage: createUsageTracker() }).for(PROVIDER);
	assert.equal(pickedId(selector, candidates), "b");
	assert.equal(pickedId(selector, [candidates[0], candidates[2]]), "c");
	insertQuotaSamples(db, PROVIDER, "b", NOW + 1, [{ ...empty, resetAt: NOW + 180_000 }]);
	assert.equal(pickedId(selector, candidates.slice(0, 2), NOW + 1), "a");
	// At the reset boundary the blocked window has expired.
	assert.equal(pickedId(selector, candidates.slice(0, 2), NOW + 120_000), "a");
});
