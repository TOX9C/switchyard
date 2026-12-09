import { get, post, qs } from "./http.ts";
import type { QuotaRefreshResult, QuotaSnapshot } from "./types.ts";

export type PoolSharePoint = { at: number; share: number; accountCount: number };
export type PoolSeries = { points: PoolSharePoint[]; stepMs: number };

// burnHours is the burn-rate window the server measures pools over: 1, 3 or
// 6, server default 3 when omitted.
export function getQuota(burnHours?: number, signal?: AbortSignal): Promise<QuotaSnapshot> {
	return get<QuotaSnapshot>(`/api/quota${qs({ burnHours })}`, signal);
}

// providerId limits the sample to that provider's accounts; omit it to
// sample every account.
export function refreshQuota(burnHours?: number, providerId?: string): Promise<QuotaRefreshResult> {
	return post<QuotaRefreshResult>(`/api/quota/refresh${qs({ burnHours, providerId })}`, {});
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
