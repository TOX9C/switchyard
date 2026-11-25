import { test } from "node:test";
import assert from "node:assert/strict";
import { orderPool } from "../../src/routing/pool.ts";
import { DEFAULT_KEY_POLICY, type Connection } from "../../src/domain/types.ts";

function conn(id: string): Connection {
	return {
		id,
		providerId: "p",
		label: id,
		keyPolicy: { ...DEFAULT_KEY_POLICY },
		proxy: "direct",
	};
}

const ids = (cs: Connection[]) => cs.map((c) => c.id);

test("orderPool: bound connection goes first", () => {
	const pool = orderPool([conn("a"), conn("b"), conn("c")], {
		boundId: "c",
		lastUsedAt: () => null,
	});
	assert.deepEqual(ids(pool), ["c", "a", "b"]);
});

test("orderPool: unknown boundId is ignored", () => {
	const pool = orderPool([conn("b"), conn("a")], {
		boundId: "zzz",
		lastUsedAt: () => null,
	});
	assert.deepEqual(ids(pool), ["a", "b"]);
});

test("orderPool: never-used connections come before used ones", () => {
	const lastUsedAt = (c: Connection) => (c.id === "a" ? 100 : c.id === "c" ? 50 : null);
	const pool = orderPool([conn("a"), conn("b"), conn("c")], {
		boundId: null,
		lastUsedAt,
	});
	assert.deepEqual(ids(pool), ["b", "c", "a"]);
});

test("orderPool: ties on lastUsedAt break by connection id", () => {
	const pool = orderPool([conn("b"), conn("a"), conn("c")], {
		boundId: null,
		lastUsedAt: (c) => (c.id === "c" ? 10 : 20),
	});
	assert.deepEqual(ids(pool), ["c", "a", "b"]);
});

test("orderPool: bound connection stays first even when most recently used", () => {
	const lastUsedAt = (c: Connection) => (c.id === "bound" ? 999 : c.id === "other" ? 1 : null);
	const pool = orderPool([conn("other"), conn("bound"), conn("fresh")], {
		boundId: "bound",
		lastUsedAt,
	});
	assert.deepEqual(ids(pool), ["bound", "fresh", "other"]);
});

test("orderPool: soonest reset first, unknown resets after, bound and exhausted rules unchanged", () => {
	const conns = ["a", "b", "c", "d"].map((id) => conn(id));
	const reset: Record<string, number | null> = { a: 5_000, b: 1_000, c: null, d: 3_000 };
	const order = (boundId: string | null, exhausted: string[] = []) =>
		orderPool(conns, {
			boundId,
			lastUsedAt: () => null,
			resetAt: (c) => reset[c.id] ?? null,
			exhausted: (c) => exhausted.includes(c.id),
		}).map((c) => c.id);
	assert.deepEqual(order(null), ["b", "d", "a", "c"]);
	assert.deepEqual(order("a"), ["a", "b", "d", "c"]);
	assert.deepEqual(order(null, ["b"]), ["d", "a", "c", "b"]);
});
