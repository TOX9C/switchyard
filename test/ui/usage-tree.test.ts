import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCacheRate } from "../../ui/format.ts";
import {
	compareUsageNodes,
	costLabel,
	modelPart,
	providerOf,
	regroupByAccount,
	totalTokens,
} from "../../ui/screens/usage-tree.ts";
import type { UsageGroupNode } from "../../ui/api/types.ts";

function node(key: string, overrides: Partial<UsageGroupNode> = {}): UsageGroupNode {
	return {
		key,
		requests: 0,
		failures: 0,
		input: { total: 0, uncached: 0, cacheRead: 0, cacheWrite: 0 },
		output: { total: 0, nonReasoning: 0, reasoning: 0 },
		unclassified: 0,
		inconsistentRequests: 0,
		unknownUsageRequests: 0,
		tokensPerSecond: null,
		meanTtftMs: null,
		meanLatencyMs: null,
		cost: { usd: null, unpricedTokens: 0 },
		children: [],
		...overrides,
	};
}

function withTokens(key: string, tokens: number, requests = 1): UsageGroupNode {
	return node(key, {
		requests,
		input: { total: tokens, uncached: tokens, cacheRead: 0, cacheWrite: 0 },
		output: { total: 0, nonReasoning: 0, reasoning: 0 },
	});
}

test("totalTokens sums input, output and unclassified", () => {
	const n = node("x", {
		input: { total: 10, uncached: 4, cacheRead: 4, cacheWrite: 2 },
		output: { total: 5, nonReasoning: 3, reasoning: 2 },
		unclassified: 7,
	});
	assert.equal(totalTokens(n), 22);
});

test("modelPart/providerOf split provider/model keys", () => {
	assert.equal(modelPart("antigravity/gemini-3-pro"), "gemini-3-pro");
	assert.equal(providerOf("antigravity/gemini-3-pro"), "antigravity");
	assert.equal(modelPart("plain"), "plain");
	assert.equal(providerOf("plain"), "plain");
});

test("regroupByAccount flips provider -> model -> account into account -> model", () => {
	const providers = [
		node("provA", {
			children: [
				node("provA/m1", {
					children: [
						withTokens("acct-1", 100, 2),
						withTokens("acct-2", 50, 1),
					],
				}),
				node("provA/m2", { children: [withTokens("acct-1", 30, 1)] }),
			],
		}),
		node("provB", {
			children: [node("provB/m1", { children: [withTokens("acct-1", 20, 1)] })],
		}),
	];
	const accounts = regroupByAccount(providers);
	assert.equal(accounts.length, 2);
	const a1 = accounts.find((a) => a.key === "acct-1");
	assert.ok(a1 !== undefined);
	assert.equal(a1.requests, 4);
	assert.equal(totalTokens(a1), 150);
	assert.equal(a1.children.length, 3);
	assert.deepEqual(
		a1.children.map((c) => c.key).sort(),
		["provA/m1", "provA/m2", "provB/m1"],
	);
	// Children keep their own grain; the merged parent does not leak siblings in.
	const m1 = a1.children.find((c) => c.key === "provA/m1");
	assert.ok(m1 !== undefined);
	assert.equal(totalTokens(m1), 100);
});

test("account cache rates weight input tokens across models and exclude writes from reads", () => {
	const models = [
		node("p/m1", { children: [node("acct", { input: { total: 900, cacheRead: 810, cacheWrite: 90, uncached: 0 } })] }),
		node("p/m2", { children: [withTokens("acct", 100)] }),
	];
	const [account] = regroupByAccount([node("p", { children: models })]);
	assert.ok(account);
	assert.equal(formatCacheRate(account.input), "81.0%");
});

test("regroupByAccount merges cost honestly: priced sums, unpriced counts", () => {
	const providers = [
		node("p", {
			children: [
				node("p/m", {
					children: [
						node("acct", { cost: { usd: 0.5, unpricedTokens: 10 } }),
						node("acct", { cost: { usd: null, unpricedTokens: 25 } }),
					],
				}),
			],
		}),
	];
	const [acct] = regroupByAccount(providers);
	assert.ok(acct !== undefined);
	assert.equal(acct.cost.usd, 0.5);
	assert.equal(acct.cost.unpricedTokens, 35);
});

test("compareUsageNodes mirrors server ordering: desc default, null cost last", () => {
	const big = withTokens("big", 500);
	const small = withTokens("small", 10);
	const unpriced = node("unpriced", { cost: { usd: null, unpricedTokens: 0 } });
	const priced = node("priced", { cost: { usd: 2, unpricedTokens: 0 } });

	assert.ok(compareUsageNodes(big, small, "tokens", "desc") < 0);
	assert.ok(compareUsageNodes(small, big, "tokens", "asc") < 0);
	assert.ok(compareUsageNodes(unpriced, priced, "cost", "desc") > 0);
	assert.ok(compareUsageNodes(unpriced, priced, "cost", "asc") > 0);
	assert.ok(compareUsageNodes(node("b"), node("a"), "name", "asc") > 0);
	assert.ok(compareUsageNodes(node("a", { requests: 5 }), node("b", { requests: 9 }), "requests", "desc") > 0);
});

test("costLabel renders unpriced honestly", () => {
	assert.deepEqual(costLabel(node("x", { cost: { usd: null, unpricedTokens: 40 } })), {
		text: "—",
		unpriced: 40,
	});
	const priced = costLabel(node("x", { cost: { usd: 1.5, unpricedTokens: 0 } }));
	assert.equal(priced.text, "$1.50");
	assert.equal(priced.unpriced, 0);
});
