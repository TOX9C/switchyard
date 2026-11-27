import assert from "node:assert/strict";
import { test } from "node:test";
import { createAccount } from "../../src/domain/account.ts";
import { modelId, providerId, type AccountId } from "../../src/domain/ids.ts";
import { createAccountState, createModelState, type AccountState } from "../../src/domain/state.ts";
import { createBindingCache, normalizeRebindOn, resolve, type BindingCache } from "../../src/routing/bindings.ts";
import { FillFirstSelector, type Candidate } from "../../src/routing/selector.ts";

const NOW = 1_700_000_000_000;
const PROVIDER = providerId("agy");
const MODEL = modelId("agy/gemini-3-pro");
const SESSION = "session:test-1";

function account(id: string, priority = 0): Candidate["account"] {
	return createAccount({ id, provider: "agy", label: id, priority, secret: "s" });
}

function clean(id: string, priority = 0): Candidate {
	return { account: account(id, priority), state: createAccountState() };
}

function benchedModel(id: string, until: number, reason: "quota" | "transient" | "not_found" = "quota"): Candidate {
	return {
		account: account(id),
		state: createAccountState({
			models: [[MODEL, createModelState({ reason, retryAfter: until })]],
		}),
	};
}

function benchedAccount(id: string, until: number): Candidate {
	return {
		account: account(id),
		state: createAccountState({ accountRetryAfter: until, accountReason: "unauthorized" }),
	};
}

function cache(ttlMs = 300_000, maxEntries = 100): BindingCache {
	return createBindingCache({ ttlMs: () => ttlMs, maxEntries });
}

function doResolve(
	candidates: Candidate[],
	bindings: BindingCache,
	rebindOn: "any" | "quota" | "never" = "any",
	now = NOW,
	sessionId: string | null = SESSION,
) {
	return resolve({
		sessionId,
		provider: PROVIDER,
		model: MODEL,
		candidates,
		now,
		rebindOn,
		selector: new FillFirstSelector(),
		bindings,
	});
}

test("normalizeRebindOn maps upstream values", () => {
	assert.equal(normalizeRebindOn("any"), "any");
	assert.equal(normalizeRebindOn("QUOTA"), "quota");
	assert.equal(normalizeRebindOn("never"), "never");
	assert.equal(normalizeRebindOn("bogus"), "any");
	assert.equal(normalizeRebindOn(null), "any");
});

test("first request binds (new), second keeps the binding", () => {
	const bindings = cache();
	const candidates = [clean("a"), clean("b")];
	const first = doResolve(candidates, bindings);
	assert.deepEqual(first, { tag: "new", accountId: "a", boundAccountId: "a", retryAfterMs: null });
	const second = doResolve(candidates, bindings, "any", NOW + 1);
	assert.equal(second.tag, "kept");
	assert.equal(second.accountId, "a");
});

test("binding expires with the TTL", () => {
	const bindings = cache(1_000);
	const candidates = [clean("a"), clean("b")];
	doResolve(candidates, bindings, "any", NOW);
	// Reads slide the TTL forward, so expiry is measured from the last touch.
	assert.equal(doResolve(candidates, bindings, "any", NOW + 999).tag, "kept");
	const after = doResolve(candidates, bindings, "any", NOW + 2_000);
	assert.equal(after.tag, "new");
	assert.equal(after.accountId, "a");
});

test("TTL is read through the function so Settings can change it", () => {
	let ttl = 1_000;
	const bindings = createBindingCache({ ttlMs: () => ttl });
	const candidates = [clean("a")];
	doResolve(candidates, bindings, "any", NOW);
	ttl = 100_000;
	// The binding was written with the old TTL; it still expires on schedule.
	assert.equal(doResolve(candidates, bindings, "any", NOW + 2_000).tag, "new");
});

test("bindings evict oldest entries past maxEntries", () => {
	const bindings = cache(300_000, 2);
	const candidates = [clean("a")];
	doResolve(candidates, bindings, "any", NOW, "s1");
	doResolve(candidates, bindings, "any", NOW, "s2");
	doResolve(candidates, bindings, "any", NOW, "s3");
	assert.equal(bindings.size, 2);
	assert.equal(doResolve(candidates, bindings, "any", NOW + 1, "s2").tag, "kept");
	assert.equal(doResolve(candidates, bindings, "any", NOW + 1, "s1").tag, "new");
});

test("rebindOn any: a benched bound account rebinds the session", () => {
	const bindings = cache();
	const good = [clean("a"), clean("b")];
	doResolve(good, bindings);
	// "a" gets benched for the model; fill-first would now pick "b".
	const benched = [benchedModel("a", NOW + 60_000), clean("b")];
	const rebound = doResolve(benched, bindings, "any", NOW + 1);
	assert.equal(rebound.tag, "rebound");
	assert.equal(rebound.accountId, "b");
	assert.equal(rebound.boundAccountId, "b");
	// The binding moved: next request stays on "b" even if "a" recovers.
	const kept = doResolve(good, bindings, "any", NOW + 2);
	assert.equal(kept.tag, "kept");
	assert.equal(kept.accountId, "b");
});

test("rebindOn never: a benched bound account refuses failover", () => {
	const bindings = cache();
	const good = [clean("a"), clean("b")];
	doResolve(good, bindings);
	const benched = [benchedModel("a", NOW + 60_000), clean("b")];
	const result = doResolve(benched, bindings, "never", NOW + 1);
	assert.equal(result.tag, "kept");
	assert.equal(result.accountId, null);
	assert.equal(result.boundAccountId, "a");
	assert.equal(result.retryAfterMs, 59_999);
	// The binding itself is untouched.
	assert.equal(doResolve(good, bindings, "never", NOW + 2).accountId, "a");
});

test("rebindOn quota: transient failure fails over without rebinding", () => {
	const bindings = cache();
	const good = [clean("a"), clean("b")];
	doResolve(good, bindings);
	const transient = [benchedModel("a", NOW + 30_000, "transient"), clean("b")];
	const failover = doResolve(transient, bindings, "quota", NOW + 1);
	assert.equal(failover.tag, "kept");
	assert.equal(failover.accountId, "b");
	assert.equal(failover.boundAccountId, "a");
	// Binding stayed on "a": once the transient bench lifts, the session returns.
	const back = doResolve(good, bindings, "quota", NOW + 31_000);
	assert.equal(back.tag, "kept");
	assert.equal(back.accountId, "a");
});

test("rebindOn quota: quota failure rebinds like any", () => {
	const bindings = cache();
	doResolve([clean("a"), clean("b")], bindings);
	const quota = [benchedModel("a", NOW + 60_000, "quota"), clean("b")];
	const result = doResolve(quota, bindings, "quota", NOW + 1);
	assert.equal(result.tag, "rebound");
	assert.equal(result.accountId, "b");
	assert.equal(result.boundAccountId, "b");
});

test("rebindOn quota: account-level auth failure rebinds", () => {
	const bindings = cache();
	doResolve([clean("a"), clean("b")], bindings);
	const auth = [benchedAccount("a", NOW + 60_000), clean("b")];
	const result = doResolve(auth, bindings, "quota", NOW + 1);
	assert.equal(result.tag, "rebound");
	assert.equal(result.accountId, "b");
});

test("all accounts blocked returns the earliest retry", () => {
	const bindings = cache();
	const candidates = [benchedModel("a", NOW + 9_000), benchedModel("b", NOW + 4_000)];
	const result = doResolve(candidates, bindings);
	assert.equal(result.tag, null);
	assert.equal(result.accountId, null);
	assert.equal(result.retryAfterMs, 4_000);
});

test("binding is scoped per model", () => {
	const bindings = cache();
	const other = modelId("agy/gemini-3-flash");
	const candidates = [clean("a"), clean("b")];
	const first = resolve({
		sessionId: SESSION, provider: PROVIDER, model: MODEL,
		candidates, now: NOW, rebindOn: "any",
		selector: new FillFirstSelector(), bindings,
	});
	assert.equal(first.accountId, "a");
	// Same session on another model binds independently.
	const second = resolve({
		sessionId: SESSION, provider: PROVIDER, model: other,
		candidates: [clean("b"), clean("a")], now: NOW + 1, rebindOn: "any",
		selector: new FillFirstSelector(), bindings,
	});
	assert.equal(second.tag, "new");
	assert.equal(second.accountId, "a");
});
