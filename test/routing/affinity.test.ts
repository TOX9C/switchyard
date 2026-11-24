import { test } from "node:test";
import assert from "node:assert/strict";
import { createAffinityStore } from "../../src/routing/affinity.ts";

test("affinity store: bind then get returns the connection", () => {
	const store = createAffinityStore({ ttlMs: 1000, maxEntries: 10, now: () => 0 });
	assert.equal(store.get("k"), null);
	store.bind("k", "conn-a");
	assert.equal(store.get("k"), "conn-a");
});

test("affinity store: entry expires at exactly ttl", () => {
	let now = 0;
	const store = createAffinityStore({ ttlMs: 1000, maxEntries: 10, now: () => now });
	store.bind("k", "conn-a");
	now = 999;
	assert.equal(store.get("k"), "conn-a");
	now = 1000;
	assert.equal(store.get("k"), null);
	now = 1001;
	assert.equal(store.get("k"), null);
});

test("affinity store: re-binding refreshes the expiry", () => {
	let now = 0;
	const store = createAffinityStore({ ttlMs: 1000, maxEntries: 10, now: () => now });
	store.bind("k", "conn-a");
	now = 900;
	store.bind("k", "conn-b");
	now = 1899;
	assert.equal(store.get("k"), "conn-b");
	now = 1900;
	assert.equal(store.get("k"), null);
});

test("affinity store: evicts oldest inserted beyond maxEntries", () => {
	const store = createAffinityStore({ ttlMs: 60_000, maxEntries: 2, now: () => 0 });
	store.bind("a", "conn-1");
	store.bind("b", "conn-2");
	store.bind("c", "conn-3");
	assert.equal(store.get("a"), null);
	assert.equal(store.get("b"), "conn-2");
	assert.equal(store.get("c"), "conn-3");
});

test("affinity store: expired entries are dropped before oldest live ones", () => {
	let now = 0;
	const store = createAffinityStore({ ttlMs: 100, maxEntries: 2, now: () => now });
	store.bind("old", "conn-1");
	now = 150;
	store.bind("live", "conn-2");
	now = 200;
	store.bind("new", "conn-3");
	assert.equal(store.get("old"), null);
	assert.equal(store.get("live"), "conn-2");
	assert.equal(store.get("new"), "conn-3");
});
