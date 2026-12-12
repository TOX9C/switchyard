// Pool projection: burn rate, projected exhaustion and next reset per quota
// pool, computed from quota_samples. The simulation follows the behavior of
// the previous pools.ts (linear burn at the recent rate, quota restored at
// each reset, repeating each period) re-implemented for the sample schema.
import type { DatabaseSync } from "node:sqlite";
import { latestQuotaSamples, quotaBurnSamples, quotaSamplesForPool, recordedQuotaPools, type QuotaSample } from "./store.ts";
import { isFreshQuotaWindow, quotaStaleAt } from "./types.ts";

const MIN = 60_000;
const H = 60 * MIN;
const D = 24 * H;
export const BURN_WINDOW_MS = 3 * H;
const MAX_ITERATIONS = 4096;

export type PoolAccountProjection = {
	accountId: string;
	usedFraction: number | null;
	burnPerHour: number | null;
	resetAt: number | null;
};

export type PoolProjection = {
	providerId: string;
	pool: string;
	accountCount: number;
	// Sum of per-account used fractions, 0..accountCount.
	usedFraction: number;
	remainingFraction: number;
	// Pool-wide burn in percent per hour; null when no account has a rate.
	burnPerHour: number | null;
	// Projected epoch ms when every account in the pool is exhausted, or null.
	emptyAt: number | null;
	// Soonest upcoming reset across the pool's latest samples.
	nextResetAt: number | null;
	// Reset period inferred from the pool name, or null when unknown.
	periodMs: number | null;
	// Newest contributing observation, or the last observation for history-only cards.
	latestAt: number;
	// Earliest expiry among current contributors; at or before now for history-only cards.
	staleAt: number;
	accounts: PoolAccountProjection[];
};

type SeriesPoint = { at: number; used: number };

// Effective used fraction per account per timestamp: the worst (highest)
// used across that account's windows in the pool — min remaining wins, the
// same reduction the old poolEntries applied per account.
function effectiveSeries(samples: QuotaSample[]): Map<string, SeriesPoint[]> {
	const byAccountAt = new Map<string, Map<number, number>>();
	for (const s of samples) {
		const used = s.usedFraction ?? (s.remaining === null ? null : 1 - s.remaining);
		if (used === null) continue;
		let perAt = byAccountAt.get(s.accountId);
		if (perAt === undefined) {
			perAt = new Map();
			byAccountAt.set(s.accountId, perAt);
		}
		perAt.set(s.at, Math.max(perAt.get(s.at) ?? 0, used));
	}
	const out = new Map<string, SeriesPoint[]>();
	for (const [accountId, perAt] of byAccountAt) {
		out.set(accountId, [...perAt.entries()].map(([at, used]) => ({ at, used })).sort((a, b) => a.at - b.at));
	}
	return out;
}

// Fraction burned per hour over [now - burnMs, now]. The value at the window
// start carries forward from the last earlier sample; rises are ignored.
function burnPerHour(series: SeriesPoint[], now: number, burnMs: number): number | null {
	const start = now - burnMs;
	const before = series.filter((p) => p.at <= start).at(-1);
	const points: SeriesPoint[] = [];
	if (before !== undefined) points.push({ at: start, used: before.used });
	for (const p of series) if (p.at > start && p.at <= now) points.push(p);
	const last = series.at(-1);
	if (last !== undefined && last.at < now) points.push({ at: now, used: last.used });
	if (points.length < 2) return null;
	const span = (now - points[0]!.at) / H;
	if (span <= 0) return null;
	let rise = 0;
	for (let i = 1; i < points.length; i++) {
		const d = points[i]!.used - points[i - 1]!.used;
		if (d > 0) rise += d;
	}
	return rise / span;
}

function periodFromPool(pool: string): number | null {
	const l = pool.toLowerCase();
	if (/5[-_ ]?h|rolling|session/.test(l)) return 5 * H;
	if (/7[-_ ]?d|weekly/.test(l)) return 7 * D;
	if (/month/.test(l)) return 30 * D;
	if (/day|daily|24[-_ ]?h/.test(l)) return D;
	if (l.startsWith("antigravity:")) return 7 * D;
	return null;
}

type SimAccount = {
	accountId: string;
	used: number;
	ratePerMs: number;
	resetAt: number | null;
	periodMs: number | null;
};

// First time every simulated account is fully used, or null. Segments end at
// the soonest pending reset; at a reset the account's used fraction returns
// to 0 and the next reset repeats after its period.
function simulateEmptyAt(accounts: SimAccount[], now: number): number | null {
	if (accounts.some(a => a.used < 1 && a.ratePerMs <= 0)) return null;
	const state = accounts.map((a) => ({ ...a }));
	let t = now;
	for (let i = 0; i < MAX_ITERATIONS; i++) {
		let segEnd = Number.POSITIVE_INFINITY;
		for (const a of state) {
			if (a.resetAt !== null && a.resetAt > t && a.resetAt < segEnd) segEnd = a.resetAt;
		}
		// Time each account needs to reach used = 1 within this segment.
		let emptyCandidate = t;
		let allCanFill = true;
		for (const a of state) {
			if (a.used >= 1) continue;
			if (a.ratePerMs <= 0) {
				allCanFill = false;
				continue;
			}
			const fillAt = t + (1 - a.used) / a.ratePerMs;
			if (fillAt > emptyCandidate) emptyCandidate = fillAt;
		}
		if (allCanFill && emptyCandidate <= segEnd) {
			return Math.round(emptyCandidate);
		}
		if (!Number.isFinite(segEnd)) return null;
		const dt = segEnd - t;
		for (const a of state) {
			a.used = Math.min(1, a.used + a.ratePerMs * dt);
		}
		t = segEnd;
		for (const a of state) {
			if (a.resetAt === t) {
				a.used = 0;
				a.resetAt = a.periodMs === null || a.periodMs < H ? null : t + a.periodMs;
			}
		}
	}
	return null;
}

export function projectPools(
	db: DatabaseSync,
	now: number = Date.now(),
	burnMs: number = BURN_WINDOW_MS,
	latest: readonly QuotaSample[] = latestQuotaSamples(db, now),
	histories = recordedQuotaPools(db, now),
): PoolProjection[] {
	const pools = new Map<string, { providerId: string; pool: string; latestAt: number; windows: QuotaSample[] }>();
	for (const history of histories) {
		pools.set(JSON.stringify([history.providerId, history.pool]), { ...history, windows: [] });
	}
	for (const s of latest) {
		pools.get(JSON.stringify([s.providerId, s.pool]))?.windows.push(s);
	}
	const projections: PoolProjection[] = [];
	for (const { providerId, pool, latestAt: lastRecordedAt, windows } of pools.values()) {
		const current = new Map<string, Map<string, QuotaSample>>();
		for (const window of windows) {
			if (!isFreshQuotaWindow(window, now) || (window.usedFraction === null && window.remaining === null)) continue;
			let models = current.get(window.accountId);
			if (models === undefined) current.set(window.accountId, models = new Map());
			models.set(window.model, window);
		}
		// Estimate burn only from histories of windows still contributing capacity.
		const seriesByAccount = current.size === 0 ? new Map<string, SeriesPoint[]>() : effectiveSeries(
			quotaBurnSamples(db, providerId, pool, current, now, burnMs),
		);
		const periodMs = periodFromPool(pool);
		const sim: SimAccount[] = [];
		const accountProjections: PoolAccountProjection[] = [];
		let nextResetAt: number | null = null;
		let staleAt = Infinity;
		let latestAt = -Infinity;
		let knownBurns = 0;
		let totalBurn = 0;
		for (const [accountId, models] of current) {
			let used = -Infinity;
			let resetAt: number | null = null;
			for (const sample of models.values()) {
				staleAt = Math.min(staleAt, quotaStaleAt(sample.at, sample.resetAt));
				latestAt = Math.max(latestAt, sample.at);
				const fraction = sample.usedFraction ?? (sample.remaining === null ? null : 1 - sample.remaining);
				if (fraction === null) continue;
				if (fraction > used || (fraction === used && (sample.resetAt ?? Infinity) < (resetAt ?? Infinity))) {
					used = fraction;
					resetAt = sample.resetAt;
				}
			}
			if (used === -Infinity) continue;
			if (resetAt !== null && (nextResetAt === null || resetAt < nextResetAt)) nextResetAt = resetAt;
			const burn = burnPerHour(seriesByAccount.get(accountId) ?? [], now, burnMs);
			if (burn !== null) {
				knownBurns++;
				totalBurn += burn;
			}
			sim.push({
				accountId,
				used: Math.min(1, Math.max(0, used)),
				ratePerMs: (burn ?? 0) / H,
				resetAt,
				periodMs,
			});
			accountProjections.push({
				accountId,
				usedFraction: used,
				burnPerHour: burn === null ? null : Math.round(burn * 100 * 100) / 100,
				resetAt,
			});
		}
		const stale = sim.length === 0;
		if (stale) {
			latestAt = lastRecordedAt;
			staleAt = windows.length === 0 ? now : Math.min(now,
				windows.reduce((m, s) => Math.max(m, quotaStaleAt(s.at, s.resetAt)), -Infinity));
		}
		projections.push({
			providerId,
			pool,
			accountCount: sim.length,
			usedFraction: sim.reduce((n, a) => n + a.used, 0),
			remainingFraction: sim.reduce((n, a) => n + (1 - a.used), 0),
			burnPerHour: knownBurns === 0 ? null : Math.round(totalBurn * 10_000) / 100,
			emptyAt: stale ? null : simulateEmptyAt(sim, now),
			nextResetAt,
			periodMs,
			latestAt,
			staleAt,
			accounts: accountProjections.sort((a, b) => a.accountId.localeCompare(b.accountId)),
		});
	}
	return projections.sort((a, b) => a.providerId.localeCompare(b.providerId) || a.pool.localeCompare(b.pool));
}

export type PoolSharePoint = { at: number; share: number; accountCount: number };

// Recorded pool share-left over time for the dashboard chart: per step, each
// account contributes its effective used fraction (worst window, carried
// forward) and the pool share is the mean of (1 - used) across accounts that
// have any sample at or before the step. `share` is 0..1 of whole-pool
// capacity — never a sum of per-account percentages.
// The denominator is historical too; today's account count cannot recreate it.
export function poolShareSeries(
	db: DatabaseSync,
	providerId: string,
	pool: string,
	fromAt: number,
	stepMs: number,
	now: number = Date.now(),
): PoolSharePoint[] {
	const samples = quotaSamplesForPool(db, providerId, pool, fromAt);
	const seriesByAccount = effectiveSeries(samples);
	const accountIds = [...seriesByAccount.keys()].sort();
	if (accountIds.length === 0 || stepMs <= 0) return [];
	const cursors = new Map<string, number>();
	const points: PoolSharePoint[] = [];
	for (let at = Math.floor(fromAt / stepMs) * stepMs; at <= now; at += stepMs) {
		let sum = 0;
		let count = 0;
		for (const accountId of accountIds) {
			const series = seriesByAccount.get(accountId)!;
			let idx = cursors.get(accountId) ?? 0;
			while (idx < series.length && series[idx]!.at <= at) idx++;
			cursors.set(accountId, idx);
			const point = idx === 0 ? undefined : series[idx - 1];
			if (point === undefined) continue;
			sum += 1 - Math.min(1, Math.max(0, point.used));
			count += 1;
		}
		if (count > 0) points.push({ at, share: sum / count, accountCount: count });
	}
	return points;
}
