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

// Scoped router name, upstream path, then the bare ID and its variant fallbacks.
export function priceKeys(model: string, upstreamModel: string = model): string[] {
	const keys = [model];
	if (upstreamModel !== model) keys.push(upstreamModel);
	const slash = upstreamModel.lastIndexOf("/");
	const bare = slash >= 0 ? upstreamModel.slice(slash + 1) : upstreamModel;
	if (bare !== upstreamModel) keys.push(bare);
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
	const select = db.prepare("SELECT model, input, cache_read, cache_write, output, reasoning, source FROM pricing_overrides WHERE model = ?");
	let refreshed: OverrideRow | undefined;
	for (const key of keys) {
		const row = select.get(key);
		if (row?.source === "manual") return { price: rowToPrice(row), matchedModel: key, origin: "manual" };
		if (row?.source === "refresh") refreshed ??= row;
	}
	return refreshed === undefined ? null
		: { price: rowToPrice(refreshed), matchedModel: String(refreshed.model), origin: "refresh" };
}

function snapshotPrice(book: PriceBook, keys: readonly string[]): ResolvedPrice | null {
	for (const key of keys) {
		if (Object.hasOwn(book.models, key)) return { price: book.models[key]!, matchedModel: key, origin: "snapshot" };
		const alias = book.aliases[key];
		if (typeof alias === "string" && Object.hasOwn(book.models, alias)) {
			return { price: book.models[alias]!, matchedModel: alias, origin: "snapshot" };
		}
	}
	return null;
}

// Manual overrides on any matching key beat refreshed rates, then the snapshot.
export function resolvePrice(db: DatabaseSync, model: string, book: PriceBook = loadPriceBook(), upstreamModel: string = model): ResolvedPrice | null {
	const keys = priceKeys(model, upstreamModel);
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
	// Null if no tokens could be priced; explicit free rates can estimate $0.
	usd: number | null;
	// Tokens that entered the estimate.
	pricedTokens: number;
	// Tokens left out: unclassified and buckets whose rates are unknown.
	unpricedTokens: number;
};

export function estimateCost(price: ModelPrice | null, buckets: CostBuckets): CostEstimate {
	let total = 0;
	let pricedTokens = 0;
	let unpricedTokens = buckets.unclassified;
	const add = (tokens: number, rate: number | undefined) => {
		if (rate === undefined || !Number.isFinite(rate) || rate < 0) unpricedTokens += tokens;
		else {
			pricedTokens += tokens;
			total += tokens * rate;
		}
	};
	add(buckets.uncached, price?.input);
	add(buckets.cacheRead, price?.cacheRead ?? price?.input);
	add(buckets.cacheWrite, price?.cacheWrite ?? price?.input);
	add(buckets.nonReasoning, price?.output);
	add(buckets.reasoning, price?.reasoning ?? price?.output);
	return { usd: pricedTokens === 0 ? null : total / 1_000_000, pricedTokens, unpricedTokens };
}
