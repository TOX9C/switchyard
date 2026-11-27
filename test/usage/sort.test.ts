import { test } from "node:test";
import assert from "node:assert/strict";
import { compareNodes } from "../../src/usage/aggregate.ts";
import type { UsageGroupNode } from "../../src/usage/query.ts";

function node(key: string, usd: number | null): UsageGroupNode {
	return { key, cost: { usd, unpricedTokens: 0 } } as unknown as UsageGroupNode;
}

test("unpriced groups sort last whichever way cost is sorted", () => {
	const nodes = [node("a", null), node("b", 5), node("c", 1)];
	const desc = [...nodes].sort((x, y) => compareNodes(x, y, "cost", "desc")).map((n) => n.key);
	const asc = [...nodes].sort((x, y) => compareNodes(x, y, "cost", "asc")).map((n) => n.key);
	assert.deepEqual(desc, ["b", "c", "a"]);
	assert.deepEqual(asc, ["c", "b", "a"]);
});
