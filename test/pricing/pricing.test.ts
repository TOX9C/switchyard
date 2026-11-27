import assert from "node:assert/strict";
import { test } from "node:test";
import { openDb } from "../../src/storage/db.ts";
import {
	estimateCost,
	parsePriceBook,
	priceKeys,
	resolvePrice,
	type PriceBook,
} from "../../src/pricing/pricing.ts";
import { refreshPrices, type PricingFetch } from "../../src/pricing/refresh.ts";
import { recordCall } from "../../src/usage/rollup.ts";
import type { TokenBreakdown } from "../../src/domain/usage.ts";

const BOOK: PriceBook = {
	source: "test",
	fetchedAt: "2026-01-01T00:00:00Z",
	models: {
		"vendor/llama-3": { input: 1, cacheRead: 0.5, output: 2 },
		"vendor/cheap": { input: 0.1, output: 0.2 },
	},
	aliases: { "llama-3": "vendor/llama-3" },
};

test("parsePriceBook keeps only well-formed entries", () => {
	const book = parsePriceBook({
		source: "x",
		fetchedAt: "t",
		models: { a: { input: 1 }, b: "nope", c: { input: -1 } },
		aliases: { a: "b", bad: 3 },
	});
	assert.deepEqual(Object.keys(book.models), ["a", "c"]);
	assert.deepEqual(book.aliases, { a: "b" });
});

test("priceKeys strips provider paths, case and effort suffixes", () => {
	assert.deepEqual(priceKeys("nvidia/moonshotai/kimi-k3-high"), [
		"nvidia/moonshotai/kimi-k3-high",
		"kimi-k3-high",
		"kimi-k3",
	]);
});

test("estimateCost prices each bucket and falls back per field", () => {
	// cacheRead falls back to input when absent; reasoning falls back to output.
	const est = estimateCost({ input: 2, output: 4 }, {
		uncached: 1_000_000,
		cacheRead: 1_000_000,
		cacheWrite: 0,
		nonReasoning: 500_000,
		reasoning: 500_000,
		unclassified: 100,
	});
	assert.equal(est.usd, 2 + 2 + 2 + 2);
	assert.equal(est.pricedTokens, 3_000_000);
	assert.equal(est.unpricedTokens, 100);

	const unpriced = estimateCost(null, {
		uncached: 10, cacheRead: 0, cacheWrite: 0, nonReasoning: 5, reasoning: 0, unclassified: 7,
	});
	assert.equal(unpriced.usd, null);
	assert.equal(unpriced.unpricedTokens, 22);
});

test("resolvePrice prefers overrides, then snapshot, then aliases", () => {
	const db = openDb(":memory:");
	// Bare-id alias resolves to the snapshot price.
	const aliased = resolvePrice(db, "llama-3", BOOK);
	assert.equal(aliased?.matchedModel, "vendor/llama-3");
	assert.equal(aliased?.origin, "snapshot");
	// Full path hits the direct key.
	const direct = resolvePrice(db, "vendor/llama-3", BOOK);
	assert.equal(direct?.matchedModel, "vendor/llama-3");
	// Unknown model -> null, never a zero price.
	assert.equal(resolvePrice(db, "nope", BOOK), null);

	// A manual override on the bare id wins over the snapshot.
	db.prepare(
		`INSERT INTO pricing_overrides(model, input, output, source, updated_at) VALUES('llama-3', 9, 9, 'manual', 1)`,
	).run();
	const manual = resolvePrice(db, "llama-3", BOOK);
	assert.equal(manual?.origin, "manual");
	assert.equal(manual?.price.input, 9);
	db.close();
});

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const TOKENS: TokenBreakdown = {
	quality: "complete",
	total: 16,
	input: { total: 10, uncached: 6, cacheRead: 4, cacheWrite: 0 },
	output: { total: 6, nonReasoning: 1, reasoning: 5 },
	unclassified: 0,
};

function modelsDevDoc(): unknown {
	return {
		moonshotai: {
			models: {
				"llama-3": { cost: { input: 3, output: 6, cache_read: 1 } },
				"unpriced-model": { cost: {} },
			},
		},
		other: {
			models: {
				// Same bare id at a non-canonical provider; canonical vendor wins.
				"llama-3": { cost: { input: 99, output: 99 } },
			},
		},
	};
}

function stubFetch(doc: unknown, ok = true, status = 200): PricingFetch {
	return async () => ({
		ok,
		status,
		json: async () => doc,
	});
}

test("refreshPrices writes refresh rows for models in use and skips manual", async () => {
	const db = openDb(":memory:");
	recordCall(
		db,
		{
			now: NOW,
			provider: "nvidia",
			accountId: "nvidia--main--key-a",
			model: "vendor/llama-3-high",
			clientProtocol: "openai-chat",
			ok: true,
			tokens: TOKENS,
			latencyMs: null,
			ttftMs: null,
			genMs: null,
		},
		{ timeZone: "UTC" },
	);
	db.prepare(
		`INSERT INTO pricing_overrides(model, input, source, updated_at) VALUES('vendor/llama-3-high', 7, 'manual', 1)`,
	).run();

	const result = await refreshPrices(db, stubFetch(modelsDevDoc()), NOW);
	assert.equal(result.checked, 1);
	assert.equal(result.priced, 0);
	assert.equal(result.keptManual, 1);
	// Manual row untouched.
	const row = db.prepare("SELECT input, source FROM pricing_overrides WHERE model = 'vendor/llama-3-high'").get() as Record<string, unknown>;
	assert.equal(row.input, 7);
	assert.equal(row.source, "manual");
	db.close();
});

test("refreshPrices stores canonical-vendor prices and reports unpriced", async () => {
	const db = openDb(":memory:");
	db.prepare(
		`INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol, requests)
		VALUES('2026-01-15', 'p', 'a', 'llama-3', 'openai-chat', 1)`,
	).run();
	db.prepare(
		`INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol, requests)
		VALUES('2026-01-15', 'p', 'a', 'unpriced-model', 'openai-chat', 1)`,
	).run();

	const result = await refreshPrices(db, stubFetch(modelsDevDoc()), NOW);
	assert.equal(result.checked, 2);
	assert.equal(result.priced, 1);
	assert.equal(result.unpriced, 1);
	const row = db.prepare("SELECT input, cache_read, output, source FROM pricing_overrides WHERE model = 'llama-3'").get() as Record<string, unknown>;
	assert.equal(row.input, 3);
	assert.equal(row.cache_read, 1);
	assert.equal(row.output, 6);
	assert.equal(row.source, "refresh");
	db.close();
});

test("refreshPrices throws on upstream failure", async () => {
	const db = openDb(":memory:");
	await assert.rejects(refreshPrices(db, stubFetch({}, false, 503), NOW), /HTTP 503/);
	db.close();
});
