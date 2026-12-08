// Pool forecast for the Quotas chart. Each account burns linearly at its
// recent rate, clamps when fully used and is restored at each reset, which
// repeats every period. Remaining values are sums over accounts (0..N), the
// scale the chart draws. Same model as simulateEmptyAt in src/quota/project.ts.
import type { PoolSharePoint } from "../api/quota.ts";

const HOUR = 3_600_000;
// Bounds the simulation when a window far ahead meets a short period.
const MAX_STEPS = 20_000;

export type FutureUsage = "same" | "none";
export type ProjAccount = { accountId: string; used: number; burnPerHour: number | null; resetAt: number | null };
export type ResetEvent = { at: number; accountId: string; restored: number };
export type ProjPoint = { at: number; remaining: number };
export type PoolForecast = {
	points: ProjPoint[];
	resets: ResetEvent[];
	poolEmptyAt: number | null;
	firstEmpty: { accountId: string; at: number } | null;
	nextReset: ResetEvent | null;
};
// A rise in remaining at one instant: a reset in the forecast, or a recorded
// recovery. `restored` is in accounts (1 = 100%).
export type Jump = { at: number; restored: number };
export type DrainPoint = { at: number; drain: number };

type SimAccount = { accountId: string; used: number; ratePerMs: number; resetAt: number | null };

function remainingOf(state: readonly SimAccount[]): number {
	return state.reduce((n, a) => n + (1 - a.used), 0);
}

export function forecastPool(input: {
	now: number;
	endAt: number;
	periodMs: number | null;
	future: FutureUsage;
	accounts: readonly ProjAccount[];
}): PoolForecast {
	const { now, endAt, periodMs, future } = input;
	const nextAfter = (at: number): number | null => (periodMs !== null && periodMs >= HOUR ? at + periodMs : null);
	// A reset at or before now already happened: the account starts empty.
	const rollForward = (resetAt: number): number | null => {
		let next: number | null = resetAt;
		while (next !== null && next <= now) next = nextAfter(next);
		return next;
	};
	let state: SimAccount[] = input.accounts.map((a) => {
		const passed = a.resetAt !== null && a.resetAt <= now;
		return {
			accountId: a.accountId,
			used: passed ? 0 : Math.min(1, Math.max(0, a.used)),
			ratePerMs: future === "none" || a.burnPerHour === null ? 0 : Math.max(0, a.burnPerHour) / 100 / HOUR,
			resetAt: a.resetAt === null ? null : rollForward(a.resetAt),
		};
	});

	const points: ProjPoint[] = [{ at: now, remaining: remainingOf(state) }];
	const resets: ResetEvent[] = [];
	const full = state.find((a) => a.used >= 1);
	let firstEmpty = full === undefined ? null : { accountId: full.accountId, at: now };
	let poolEmptyAt = state.length > 0 && state.every((a) => a.used >= 1) ? now : null;

	let t = now;
	for (let step = 0; step < MAX_STEPS && t < endAt; step++) {
		const fills = state.map((a) => (a.used < 1 && a.ratePerMs > 0 ? t + (1 - a.used) / a.ratePerMs : Number.POSITIVE_INFINITY));
		const next = Math.min(endAt, ...fills, ...state.map((a) => a.resetAt ?? Number.POSITIVE_INFINITY));
		const from = t;
		state = state.map((a, i) => ({ ...a, used: fills[i]! <= next ? 1 : Math.min(1, a.used + a.ratePerMs * (next - from)) }));
		t = next;
		points.push({ at: t, remaining: remainingOf(state) });

		const filled = state.find((_, i) => fills[i]! <= t);
		if (firstEmpty === null && filled !== undefined) firstEmpty = { accountId: filled.accountId, at: t };
		if (poolEmptyAt === null && state.length > 0 && state.every((a) => a.used >= 1)) poolEmptyAt = t;

		const restored = state.filter((a) => a.resetAt === t && a.used > 0).map((a) => ({ at: t, accountId: a.accountId, restored: a.used }));
		state = state.map((a) => (a.resetAt === t ? { ...a, used: 0, resetAt: nextAfter(t) } : a));
		if (restored.length > 0) {
			resets.push(...restored);
			points.push({ at: t, remaining: remainingOf(state) });
		}
	}
	return { points, resets, poolEmptyAt, firstEmpty, nextReset: resets[0] ?? null };
}

// Simultaneous resets across accounts read as one jump on the chart.
export function groupResets(resets: readonly ResetEvent[]): Jump[] {
	const byAt = new Map<number, number>();
	for (const r of resets) byAt.set(r.at, (byAt.get(r.at) ?? 0) + r.restored);
	return [...byAt.entries()].map(([at, restored]) => ({ at, restored })).sort((a, b) => a.at - b.at);
}

// The server's series is the mean share left across accounts, 0..1.
export function recordedPoints(series: readonly PoolSharePoint[], accountCount: number): ProjPoint[] {
	return series.map((p) => ({ at: p.at, remaining: p.share * accountCount }));
}

// Recoveries in the recorded line: consecutive rising steps merge into one
// jump, labelled at its top; rises smaller than minRise are sampling noise.
export function recordedRises(points: readonly ProjPoint[], minRise: number): Jump[] {
	const out: Jump[] = [];
	let runFrom: number | null = null;
	for (let i = 1; i < points.length; i++) {
		const prev = points[i - 1]!;
		const cur = points[i]!;
		if (cur.remaining <= prev.remaining) continue;
		runFrom ??= prev.remaining;
		const after = points[i + 1];
		if (after !== undefined && after.remaining > cur.remaining) continue;
		if (cur.remaining - runFrom >= minRise) out.push({ at: cur.at, restored: cur.remaining - runFrom });
		runFrom = null;
	}
	return out;
}

// Percent of one account per hour drained over each segment, as a step line.
function drainSteps(points: readonly ProjPoint[]): DrainPoint[] {
	const out: DrainPoint[] = [];
	for (let i = 1; i < points.length; i++) {
		const a = points[i - 1]!;
		const b = points[i]!;
		if (b.at <= a.at) continue;
		const drain = (Math.max(0, a.remaining - b.remaining) * 100) / ((b.at - a.at) / HOUR);
		out.push({ at: a.at, drain }, { at: b.at, drain });
	}
	return out;
}

export function recordedDrain(series: readonly PoolSharePoint[], accountCount: number): DrainPoint[] {
	return drainSteps(recordedPoints(series, accountCount));
}

export function forecastDrain(forecast: PoolForecast): DrainPoint[] {
	return drainSteps(forecast.points);
}
