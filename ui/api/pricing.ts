import { api, get, post } from "./http.ts";

// Mirrors src/http/api-pricing.ts and src/pricing/refresh.ts.

export type PricingSnapshot = {
	source: string;
	fetchedAt: string;
	models: number;
};

export type PricingOverride = {
	model: string;
	input: number | null;
	cache_read: number | null;
	cache_write: number | null;
	output: number | null;
	reasoning: number | null;
	source: string;
	updated_at: number;
};

export type PricingResponse = {
	snapshot: PricingSnapshot;
	overrides: PricingOverride[];
};

export type PricingRefreshResult = {
	fetchedAt: string;
	checked: number;
	priced: number;
	unpriced: number;
	keptManual: number;
	models: string[];
};

// Rates are USD per 1M tokens. PUT replaces the whole override, so an absent
// field is stored as unset.
export type PricingRates = {
	input?: number;
	cacheRead?: number;
	cacheWrite?: number;
	output?: number;
	reasoning?: number;
};

export function getPricing(signal?: AbortSignal): Promise<PricingResponse> {
	return get<PricingResponse>("/api/pricing", signal);
}

export function refreshPricing(): Promise<PricingRefreshResult> {
	return post<PricingRefreshResult>("/api/pricing/refresh", {});
}

export function putPricing(model: string, rates: PricingRates): Promise<{ model: string; source: string }> {
	return api<{ model: string; source: string }>(`/api/pricing/${encodeURIComponent(model)}`, {
		method: "PUT",
		body: rates,
	});
}
