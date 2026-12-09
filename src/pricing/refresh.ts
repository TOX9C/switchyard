// Refreshes pricing_overrides from the models.dev api.json snapshot.
// Manual overrides are never overwritten; refresh rows are replaced wholesale
// so dropped upstream prices disappear on the next refresh.
import type { DatabaseSync } from "node:sqlite";
import { LIVE_CALL_ID_PREFIX, qualifiedModelName, upstreamModelFromCall } from "../domain/ids.ts";
import { withTransaction } from "../storage/db.ts";
import { priceKeys, type ModelPrice } from "./pricing.ts";

export const MODELS_DEV_URL = "https://models.dev/api.json";

export type PricingFetchResponse = {
	ok: boolean;
	status: number;
	json(): Promise<unknown>;
};

export type PricingFetch = (url: string) => Promise<PricingFetchResponse>;

export type RefreshResult = {
	fetchedAt: string;
	checked: number;
	priced: number;
	unpriced: number;
	keptManual: number;
	models: string[];
};

type ModelsDevModel = { cost?: Record<string, unknown> };
type ModelsDevProvider = { models?: Record<string, ModelsDevModel> };
type ModelsDevDoc = Record<string, ModelsDevProvider>;

const COST_FIELDS: ReadonlyArray<readonly [string, keyof ModelPrice]> = [
	["input", "input"],
	["cache_read", "cacheRead"],
	["cache_write", "cacheWrite"],
	["output", "output"],
	["reasoning", "reasoning"],
];

function costToPrice(cost: Record<string, unknown> | undefined): ModelPrice | null {
	if (cost == null || typeof cost !== "object") return null;
	const price: ModelPrice = {};
	for (const [field, key] of COST_FIELDS) {
		const value = cost[field];
		if (typeof value === "number" && Number.isFinite(value) && value >= 0) price[key] = value;
	}
	return Object.keys(price).length === 0 ? null : price;
}

// Mirrors the bundled snapshot's matching: bare upstream id first, then
// provider-prefixed and full ids, canonical vendors preferred.
const CANON = [
	"moonshotai", "zai", "deepseek", "stepfun", "minimax", "meta", "google", "openai",
	"anthropic", "mistral", "ai21", "nvidia", "xai", "alibaba", "qwen", "opencode",
	"opencode-go", "ollama-cloud", "azure", "google-vertex",
] as const;

const ORG_PROVIDER: Record<string, string> = {
	"z-ai": "zai",
	"deepseek-ai": "deepseek",
	"stepfun-ai": "stepfun",
	"minimaxai": "minimax",
	moonshotai: "moonshotai",
	mistralai: "mistral",
	ai21labs: "ai21",
	meta: "meta",
	google: "google",
	openai: "openai",
	nvidia: "nvidia",
};

const EFFORT_SUFFIXES = ["-thinking", "-highspeed", "-high", "-medium", "-low", "-fast"] as const;

function bareId(model: string): string {
	const slash = model.lastIndexOf("/");
	return slash >= 0 ? model.slice(slash + 1) : model;
}

function feedDocument(raw: unknown): ModelsDevDoc {
	const record = (value: unknown): value is Record<string, unknown> =>
		typeof value === "object" && value !== null && !Array.isArray(value);
	if (!record(raw) || Object.values(raw).some((p) => !record(p) ||
		(p.models !== undefined && (!record(p.models) || Object.values(p.models).some((m) => !record(m)))))) {
		throw new Error("Invalid models.dev price feed");
	}
	return raw as ModelsDevDoc;
}

function docIndex(doc: ModelsDevDoc): Map<string, Array<{ provider: string; model: string }>> {
	const index = new Map<string, Array<{ provider: string; model: string }>>();
	let hasPrice = false;
	for (const [provider, entry] of Object.entries(doc)) {
		if (provider.trim() === "") continue;
		for (const [model, info] of Object.entries(entry.models ?? {})) {
			if (model.trim() === "") continue;
			hasPrice ||= costToPrice(info.cost) !== null;
			const key = model.toLowerCase();
			const list = index.get(key) ?? [];
			list.push({ provider, model });
			index.set(key, list);
		}
	}
	if (!hasPrice) throw new Error("Invalid models.dev price feed: no usable rates");
	return index;
}

function candidates(model: string): string[] {
	const bare = bareId(model).toLowerCase();
	const out = [bare];
	for (const suffix of EFFORT_SUFFIXES) {
		if (bare.endsWith(suffix)) out.push(bare.slice(0, -suffix.length));
	}
	const slash = model.indexOf("/");
	if (slash > 0) {
		const mapped = ORG_PROVIDER[model.slice(0, slash)];
		if (mapped !== undefined) {
			for (const stripped of out.slice()) out.push(`${mapped}/${stripped}`);
		}
		out.push(model.toLowerCase());
	}
	return [...new Set(out)];
}

function pickPrice(doc: ModelsDevDoc, index: Map<string, Array<{ provider: string; model: string }>>, model: string): ModelPrice | null {
	for (const pass of [true, false]) {
		for (const candidate of candidates(model)) {
			const hits = index.get(candidate) ?? [];
			const pool = pass ? hits.filter((h) => (CANON as readonly string[]).includes(h.provider)) : hits;
			if (pool.length === 0) continue;
			pool.sort((a, b) => {
				const pa = CANON.indexOf(a.provider as (typeof CANON)[number]);
				const pb = CANON.indexOf(b.provider as (typeof CANON)[number]);
				return (pa < 0 ? 999 : pa) - (pb < 0 ? 999 : pb) || `${a.provider}/${a.model}`.localeCompare(`${b.provider}/${b.model}`);
			});
			const hit = pool[0]!;
			const price = costToPrice(doc[hit.provider]?.models?.[hit.model]?.cost);
			if (price !== null) return price;
		}
	}
	return null;
}

function modelsInUse(db: DatabaseSync): Map<string, { provider: string; model: string }> {
	const rows = db.prepare(`
		SELECT DISTINCT provider_id AS provider, model, 0 AS qualified FROM daily_usage WHERE model <> ''
		UNION ALL
		SELECT DISTINCT provider, model, instr(id, ?) = 1 AS qualified FROM calls WHERE model <> ''
	`).iterate(LIVE_CALL_ID_PREFIX);
	const models = new Map<string, { provider: string; model: string }>();
	for (const row of rows) {
		const provider = String(row.provider);
		const model = upstreamModelFromCall(provider, String(row.model), row.qualified === 1);
		if (model !== "") models.set(qualifiedModelName(provider, model), { provider, model });
	}
	return models;
}

export async function refreshPrices(db: DatabaseSync, fetchImpl: PricingFetch, now: number): Promise<RefreshResult> {
	const res = await fetchImpl(MODELS_DEV_URL);
	if (!res.ok) throw new Error(`models.dev fetch failed: HTTP ${res.status}`);
	const doc = feedDocument(await res.json());
	const index = docIndex(doc);
	const fetchedAt = now === 0 ? "" : new Date(now).toISOString();
	return withTransaction(db, () => {
		const models = modelsInUse(db);
		const manual = new Set(db.prepare("SELECT model FROM pricing_overrides WHERE source = 'manual'").all().map((row) => String(row.model)));
		db.exec("DELETE FROM pricing_overrides WHERE source = 'refresh'");
		const insert = db.prepare(`INSERT INTO pricing_overrides(model, input, cache_read, cache_write, output, reasoning, source, updated_at)
			VALUES(?, ?, ?, ?, ?, ?, 'refresh', ?)`);
		const pricedModels: string[] = [];
		let keptManual = 0;
		for (const key of [...models.keys()].sort()) {
			const { provider, model } = models.get(key)!;
			if (priceKeys(key, model).some((candidate) => manual.has(candidate))) {
				keptManual++;
				continue;
			}
			const p = costToPrice(doc[provider]?.models?.[model]?.cost) ?? pickPrice(doc, index, model);
			if (p == null) continue;
			insert.run(key, p.input ?? null, p.cacheRead ?? null, p.cacheWrite ?? null, p.output ?? null, p.reasoning ?? null, now);
			pricedModels.push(key);
		}
		return { fetchedAt, checked: models.size, priced: pricedModels.length,
			unpriced: models.size - pricedModels.length - keptManual, keptManual, models: pricedModels };
	});
}
