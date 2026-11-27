import { get, post, qs } from "./http.ts";
import type { QuotaRefreshResult, QuotaSnapshot } from "./types.ts";

export type PoolSharePoint = { at: number; share: number };
export type PoolSeries = { points: PoolSharePoint[]; stepMs: number };

export function getQuota(signal?: AbortSignal): Promise<QuotaSnapshot> {
	return get<QuotaSnapshot>("/api/quota", signal);
}

export function refreshQuota(): Promise<QuotaRefreshResult> {
	return post<QuotaRefreshResult>("/api/quota/refresh", {});
}

export function getPoolSeries(
	providerId: string,
	pool: string,
	hours: number,
	signal?: AbortSignal,
): Promise<PoolSeries> {
	return get<PoolSeries>(
		`/api/quota/series${qs({ providerId, pool, hours })}`,
		signal,
	);
}
