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

test("missing consumed rates stay unpriced; an explicit zero is priced", () => {
	const used = { uncached: 1_000_000, cacheRead: 200_000, cacheWrite: 0, nonReasoning: 30, reasoning: 70, unclassified: 5 };
	assert.deepEqual(estimateCost({ input: 2 }, used), { usd: 2.4, pricedTokens: 1_200_000, unpricedTokens: 105 });
	assert.deepEqual(estimateCost({ input: 0 }, used), { usd: 0, pricedTokens: 1_200_000, unpricedTokens: 105 });
	assert.deepEqual(estimateCost({ output: 2 }, { ...used, nonReasoning: 0, reasoning: 0 }), {
		usd: null, pricedTokens: 0, unpricedTokens: 1_200_005,
	});
});

test("a manual fallback beats a more specific refresh row", () => {
	using db = openDb(":memory:");
	db.exec(`INSERT INTO pricing_overrides(model, input, source, updated_at)
		VALUES('vendor/llama-3',3,'refresh',1),('llama-3',9,'manual',2)`);
	assert.equal(resolvePrice(db, "vendor/llama-3", BOOK)?.price.input, 9);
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
	const row = db.prepare("SELECT input, cache_read, output, source FROM pricing_overrides WHERE model = 'p/llama-3'").get() as Record<string, unknown>;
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

test("refresh removes disappeared feed rows and rolls back replacement on a write failure", async () => {
	using db = openDb(":memory:");
	db.exec(`INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol, requests)
		VALUES('2026-01-15','p','a','llama-3','openai-chat',1),('2026-01-15','p','a','disappeared','openai-chat',1);
		INSERT INTO calls(id, state, started_at, client, client_protocol, stream, provider, model)
		VALUES('call_m0_1_m70d3lxx','done',1,'test','openai-chat',0,'p','p/llama-3');
		INSERT INTO pricing_overrides(model, input, source, updated_at)
		VALUES('disappeared',7,'refresh',1),('manual-other',8,'manual',1);
		CREATE TRIGGER reject_price BEFORE INSERT ON pricing_overrides WHEN new.source = 'refresh'
		BEGIN SELECT RAISE(ABORT, 'synthetic price write failure'); END`);
	await assert.rejects(refreshPrices(db, stubFetch(modelsDevDoc()), NOW), /synthetic price write failure/);
	assert.equal(resolvePrice(db, "disappeared", BOOK)?.price.input, 7);
	await assert.rejects(refreshPrices(db, stubFetch({ provider: { models: [] } }), NOW), /Invalid models.dev price feed/);
	assert.equal(resolvePrice(db, "disappeared", BOOK)?.price.input, 7);
	db.exec("DROP TRIGGER reject_price");
	const result = await refreshPrices(db, stubFetch(modelsDevDoc()), NOW);
	assert.equal(result.checked, 2);
	assert.deepEqual(result.models, ["p/llama-3"]);
	assert.equal(resolvePrice(db, "disappeared", BOOK), null);
	assert.equal(resolvePrice(db, "manual-other", BOOK)?.price.input, 8);
});

test("refresh rejects feeds with no usable rates but accepts a priced feed with no local matches", async () => {
	using db = openDb(":memory:");
	db.exec(`INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol, requests)
		VALUES('2026-01-15','p','a','disappeared','openai-chat',1);
		INSERT INTO pricing_overrides(model, input, source, updated_at)
		VALUES('p/disappeared',7,'refresh',1)`);
	for (const feed of [{}, { p: {} }, { p: { models: {} } }, { p: { models: {
		disappeared: { cost: { input: -1, output: "bad" } }, missing: {},
	} } }]) {
		await assert.rejects(refreshPrices(db, stubFetch(feed), NOW), /Invalid models.dev price feed/);
		assert.equal(resolvePrice(db, "p/disappeared", BOOK)?.price.input, 7);
	}
	const result = await refreshPrices(db, stubFetch({ p: { models: { unrelated: { cost: { input: 0 } } } } }), NOW);
	assert.equal(result.unpriced, 1);
	assert.equal(resolvePrice(db, "p/disappeared", BOOK), null);
});

test("refresh scopes imported upstream model IDs separately from identically spelled live names", async () => {
	using db = openDb(":memory:");
	db.exec(`INSERT INTO calls(id, state, started_at, client, client_protocol, stream, provider, model)
		VALUES('92e40ad2-625a-4fd3-b0b2-a17c59cb970f','done',1,'test','openai-chat',0,'p','p/llama-3'),
		      ('call_m0_1_m70d3lxx','done',2,'test','openai-chat',0,'p','p/llama-3')`);
	await refreshPrices(db, stubFetch({ p: { models: {
		"p/llama-3": { cost: { input: 7 } }, "llama-3": { cost: { input: 3 } },
	} } }), NOW);
	assert.equal(resolvePrice(db, "p/p/llama-3", BOOK)?.price.input, 7);
	assert.equal(resolvePrice(db, "p/llama-3", BOOK)?.price.input, 3);
});
