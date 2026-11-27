// Ported from omniroute/src/lib/usage/costCalculator.ts @ d3f06ea6 — the
// token×price math (computeCostFromPricing on the aggregated path: summed
// tokens never trip per-request long-context tiers) reshaped for
// Switchyard's strict TokenBreakdown buckets. Prices are USD per 1M tokens.
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

export type ModelPrice = {
	// per 1M tokens; absent fields fall back (cache* -> input, reasoning -> output)
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	output?: number;
	reasoning?: number;
};

export type PriceBook = {
	source: string;
	fetchedAt: string;
	models: Record<string, ModelPrice>;
	aliases: Record<string, string>;
};

const EFFORT_SUFFIXES = ["-thinking", "-highspeed", "-high", "-medium", "-low", "-fast"] as const;

function isPrice(value: unknown): value is ModelPrice {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parsePriceBook(raw: unknown): PriceBook {
	if (typeof raw !== "object" || raw === null) throw new Error("price book is not an object");
	const doc = raw as Record<string, unknown>;
	const models: Record<string, ModelPrice> = {};
	const aliases: Record<string, string> = {};
	if (isPrice(doc.models)) {
		for (const [key, value] of Object.entries(doc.models)) {
			if (isPrice(value)) models[key] = value;
		}
	}
	if (typeof doc.aliases === "object" && doc.aliases !== null) {
		for (const [key, value] of Object.entries(doc.aliases)) {
			if (typeof value === "string") aliases[key] = value;
		}
	}
	return {
		source: typeof doc.source === "string" ? doc.source : "",
		fetchedAt: typeof doc.fetchedAt === "string" ? doc.fetchedAt : "",
		models,
		aliases,
	};
}

let cachedBook: PriceBook | null = null;

export function loadPriceBook(): PriceBook {
	if (cachedBook === null) {
		const url = new URL("./prices.json", import.meta.url);
		cachedBook = parsePriceBook(JSON.parse(readFileSync(url, "utf8")));
	}
	return cachedBook;
}

// Lookup keys for a usage model id, most specific first: the full id, the
// bare upstream id (last path segment), then effort/variant suffixes stripped.
export function priceKeys(model: string): string[] {
	const keys = [model];
	const slash = model.lastIndexOf("/");
	const bare = slash >= 0 ? model.slice(slash + 1) : model;
	if (bare !== model) keys.push(bare);
	const lower = bare.toLowerCase();
	if (!keys.includes(lower)) keys.push(lower);
	for (const suffix of EFFORT_SUFFIXES) {
		if (lower.endsWith(suffix)) keys.push(lower.slice(0, -suffix.length));
	}
	return [...new Set(keys)];
}

export type PriceOrigin = "manual" | "snapshot" | "refresh";

export type ResolvedPrice = {
	price: ModelPrice;
	matchedModel: string;
	origin: PriceOrigin;
};

type OverrideRow = Record<string, unknown>;

function rowToPrice(row: OverrideRow): ModelPrice {
	const price: ModelPrice = {};
	const pick = (key: string, out: keyof ModelPrice) => {
		const value = row[key];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) price[out] = value;
	};
	pick("input", "input");
	pick("cache_read", "cacheRead");
	pick("cache_write", "cacheWrite");
	pick("output", "output");
	pick("reasoning", "reasoning");
	return price;
}

function overridePrice(db: DatabaseSync, keys: readonly string[]): ResolvedPrice | null {
	for (const key of keys) {
		const row = db
			.prepare("SELECT model, input, cache_read, cache_write, output, reasoning, source FROM pricing_overrides WHERE model = ?")
			.get(key) as OverrideRow | undefined;
		if (row === undefined) continue;
		const origin = row.source === "manual" || row.source === "refresh" ? row.source : "refresh";
		return { price: rowToPrice(row), matchedModel: String(row.model), origin };
	}
	return null;
}

function snapshotPrice(book: PriceBook, keys: readonly string[]): ResolvedPrice | null {
	for (const key of keys) {
		const direct = book.models[key];
		if (direct !== undefined) return { price: direct, matchedModel: key, origin: "snapshot" };
		const alias = book.aliases[key];
		if (alias !== undefined) {
			const price = book.models[alias];
			if (price !== undefined) return { price, matchedModel: alias, origin: "snapshot" };
		}
	}
	return null;
}

// Manual/refresh overrides win over the bundled snapshot. Returns null when no
// price is known — callers must surface that as "unpriced", never $0.
export function resolvePrice(db: DatabaseSync, model: string, book: PriceBook = loadPriceBook()): ResolvedPrice | null {
	const keys = priceKeys(model);
	return overridePrice(db, keys) ?? snapshotPrice(book, keys);
}

// Disjoint buckets straight from TokenBreakdown: cacheRead/cacheWrite are
// inside input, reasoning inside output, unclassified is never priced.
export type CostBuckets = {
	uncached: number;
	cacheRead: number;
	cacheWrite: number;
	nonReasoning: number;
	reasoning: number;
	unclassified: number;
};

export type CostEstimate = {
	// null when the model has no price; a priced model can still estimate $0.
	usd: number | null;
	// Tokens that entered the estimate.
	pricedTokens: number;
	// Tokens left out: unclassified always, plus everything when unpriced.
	unpricedTokens: number;
};

export function estimateCost(price: ModelPrice | null, buckets: CostBuckets): CostEstimate {
	const classified =
		buckets.uncached + buckets.cacheRead + buckets.cacheWrite + buckets.nonReasoning + buckets.reasoning;
	if (price === null) {
		return { usd: null, pricedTokens: 0, unpricedTokens: classified + buckets.unclassified };
	}
	const inputRate = price.input ?? 0;
	const cacheReadRate = price.cacheRead ?? inputRate;
	const cacheWriteRate = price.cacheWrite ?? inputRate;
	const outputRate = price.output ?? 0;
	const reasoningRate = price.reasoning ?? outputRate;
	const usd =
		(buckets.uncached * inputRate +
			buckets.cacheRead * cacheReadRate +
			buckets.cacheWrite * cacheWriteRate +
			buckets.nonReasoning * outputRate +
			buckets.reasoning * reasoningRate) /
		1_000_000;
	return { usd, pricedTokens: classified, unpricedTokens: buckets.unclassified };
}
