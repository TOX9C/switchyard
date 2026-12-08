// Pure quota logic for the Quotas screen: pool naming, mean remaining
// fraction, health levels, per-account windows, reset countdowns and the
// pool history chart geometry.
import type { PoolAccountProjection, PoolProjection, QuotaAccountView } from "../api/types.ts";
import type { PoolSharePoint } from "../api/quota.ts";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

// Below this remaining fraction a pool or account reads as low.
export const LOW_REMAINING = 0.25;

export type Level = "ok" | "low" | "out" | "unknown";

export function levelOf(remaining: number | null): Level {
	if (remaining === null) return "unknown";
	if (remaining <= 0) return "out";
	if (remaining < LOW_REMAINING) return "low";
	return "ok";
}

export function remainingOf(usedFraction: number | null): number | null {
	if (usedFraction === null || !Number.isFinite(usedFraction)) return null;
	return 1 - Math.min(1, Math.max(0, usedFraction));
}

// Mean remaining fraction across the pool's accounts, 0..1. The server's
// remainingFraction is a sum over accounts, so it is never shown as is.
export function poolRemaining(pool: PoolProjection): number | null {
	const known = pool.accounts.map((a) => remainingOf(a.usedFraction)).filter((r): r is number => r !== null);
	// No account with known usage reads as unknown, not as full.
	return known.length === 0 ? null : known.reduce((n, r) => n + r, 0) / known.length;
}

export type HealthCounts = { healthy: number; low: number; exhausted: number };

export function healthCounts(pools: readonly PoolProjection[]): HealthCounts {
	const out: HealthCounts = { healthy: 0, low: 0, exhausted: 0 };
	for (const p of pools) {
		const level = levelOf(poolRemaining(p));
		if (level === "out") out.exhausted += 1;
		else if (level === "low") out.low += 1;
		else if (level === "ok") out.healthy += 1;
	}
	return out;
}

export function accountLevels(accounts: readonly PoolAccountProjection[]): { low: number; out: number } {
	let low = 0;
	let out = 0;
	for (const a of accounts) {
		const level = levelOf(remainingOf(a.usedFraction));
		if (level === "low") low += 1;
		if (level === "out") out += 1;
	}
	return { low, out };
}

export type ProviderGroup<T> = { readonly providerId: string; readonly items: readonly T[] };

// One collapsible section per provider, ordered by display name; items keep
// their incoming order within a section.
export function groupByProvider<T extends { readonly providerId: string }>(
	items: readonly T[],
	label: (providerId: string) => string,
): ProviderGroup<T>[] {
	const byProvider = new Map<string, T[]>();
	for (const item of items) byProvider.set(item.providerId, [...(byProvider.get(item.providerId) ?? []), item]);
	return [...byProvider.entries()]
		.map(([providerId, grouped]) => ({ providerId, items: grouped }))
		.sort((a, b) => label(a.providerId).localeCompare(label(b.providerId)));
}

const FAMILY: Readonly<Record<string, string>> = {
	claude: "Claude",
	gpt: "GPT",
	gemini: "Gemini",
	other: "Other",
	codex: "Codex",
	o: "o-series",
};

function capitalize(word: string): string {
	return word === "" ? word : word.charAt(0).toUpperCase() + word.slice(1);
}

function familyName(segment: string): string {
	const words = segment.split(/[-_]/).filter((w) => w !== "");
	if (words.length > 1 && words.every((w) => FAMILY[w] !== undefined)) return words.map((w) => FAMILY[w]).join(" + ");
	return words.map((w, i) => FAMILY[w] ?? (i === 0 ? capitalize(w) : w)).join(" ");
}

function periodName(segment: string): string {
	const m = /^(\d+)([mhdw])$/.exec(segment);
	if (m === null) return segment;
	const unit = { m: "minute", h: "hour", d: "day", w: "week" }[m[2] as "m" | "h" | "d" | "w"];
	return `${m[1]}-${unit}`;
}

// "antigravity:gemini:weekly" -> "Gemini weekly"; "antigravity:claude-gpt:5h"
// -> "Claude + GPT 5-hour". The provider prefix is dropped.
export function poolName(pool: string, providerId: string): string {
	const segs = pool.split(":").filter((s) => s !== "");
	if (segs[0] === providerId && segs.length > 1) segs.shift();
	const [family, ...rest] = segs;
	if (family === undefined) return providerId;
	return [familyName(family), ...rest.map(periodName)].join(" ");
}

// Countdown to a future instant: "4d 2h", "3h 12m", "12m", "under 1m".
export function formatCountdown(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return "now";
	if (ms < MINUTE) return "under 1m";
	const days = Math.floor(ms / DAY);
	const hours = Math.floor((ms % DAY) / HOUR);
	const minutes = Math.floor((ms % HOUR) / MINUTE);
	if (days > 0) return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
	if (hours > 0) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
	return `${minutes}m`;
}

export function resetText(resetAt: number | null, now: number): string {
	if (resetAt === null) return "No reset recorded";
	if (resetAt <= now) return "Resetting now";
	return `Resets in ${formatCountdown(resetAt - now)}`;
}

export type AccountWindow = {
	readonly pool: string;
	readonly remaining: number | null;
	readonly resetAt: number | null;
	readonly models: readonly string[];
};

// One row per pool for an account. A pool holds several per-model windows;
// the binding one (least remaining) sets the level, and the soonest future
// reset among them is shown.
export function accountWindows(account: QuotaAccountView, now: number): AccountWindow[] {
	const byPool = new Map<string, { remaining: number | null; resetAt: number | null; models: string[] }>();
	for (const w of account.windows) {
		const entry = byPool.get(w.pool) ?? { remaining: null, resetAt: null, models: [] };
		const r = w.usedFraction !== null ? remainingOf(w.usedFraction) : w.remaining;
		const remaining = r === null ? entry.remaining : entry.remaining === null ? r : Math.min(entry.remaining, r);
		const resetAt =
			w.resetAt !== null && w.resetAt > now && (entry.resetAt === null || w.resetAt < entry.resetAt) ? w.resetAt : entry.resetAt;
		byPool.set(w.pool, {
			remaining,
			resetAt,
			models: w.model !== null && !entry.models.includes(w.model) ? [...entry.models, w.model] : entry.models,
		});
	}
	return [...byPool.entries()]
		.map(([pool, v]) => ({ pool, ...v }))
		.sort((a, b) => a.pool.localeCompare(b.pool));
}

// ---- pool history chart ----

export const CHART_H = 140;

export type ChartGeom = {
	recorded: string;
	projection: string | null;
	nowX: number;
	emptyX: number | null;
	resetX: number | null;
	horizon: number;
};

// SVG geometry for one pool's history. `share` is 0..1 of whole-pool
// capacity. Recorded points are step-interpolated; the projection declines
// linearly at the pool burn rate until emptyAt / nextResetAt / horizon.
export function buildChartGeometry(
	points: PoolSharePoint[],
	pool: PoolProjection,
	now: number,
	width = 640,
	height = CHART_H,
): ChartGeom | null {
	if (points.length === 0) return null;
	const padL = 8;
	const padR = 8;
	const padT = 10;
	const padB = 18;
	const plotW = width - padL - padR;
	const plotH = height - padT - padB;

	// Horizon: at least 3 days, extended to cover emptyAt/reset, capped at 30d.
	let horizon = now + 3 * DAY;
	if (pool.emptyAt !== null && pool.emptyAt > horizon) horizon = pool.emptyAt;
	if (pool.nextResetAt !== null && pool.nextResetAt + 12 * HOUR > horizon) {
		horizon = Math.min(pool.nextResetAt + 12 * HOUR, now + 30 * DAY);
	}
	horizon = Math.min(horizon, now + 30 * DAY);
	const from = Math.min(points[0]!.at, now - DAY);
	const span = Math.max(horizon - from, HOUR);
	const x = (t: number) => padL + ((t - from) / span) * plotW;
	const y = (share: number) => padT + (1 - Math.min(1, Math.max(0, share))) * plotH;

	let recorded = `M ${x(points[0]!.at)} ${y(points[0]!.share)}`;
	let prevShare = points[0]!.share;
	for (const p of points.slice(1)) {
		recorded += ` L ${x(p.at)} ${y(prevShare)} L ${x(p.at)} ${y(p.share)}`;
		prevShare = p.share;
	}
	recorded += ` L ${x(Math.min(now, horizon))} ${y(prevShare)}`;
	const lastShare = prevShare;

	// Projection: share declines at burnPerHour (%/h summed) / accountCount.
	const shareNow = pool.remainingFraction / Math.max(1, pool.accountCount);
	const startShare = points.at(-1)!.at > now - 2 * HOUR ? lastShare : shareNow;
	const burnSharePerHour = pool.burnPerHour === null ? 0 : pool.burnPerHour / 100 / Math.max(1, pool.accountCount);
	const projEndCandidates = [horizon];
	if (pool.emptyAt !== null) projEndCandidates.push(pool.emptyAt);
	if (pool.nextResetAt !== null) projEndCandidates.push(pool.nextResetAt);
	const projEnd = Math.min(...projEndCandidates);
	const endShare =
		burnSharePerHour > 0 ? Math.max(0, startShare - burnSharePerHour * Math.max(0, (projEnd - now) / HOUR)) : startShare;
	const projection = `M ${x(now)} ${y(startShare)} L ${x(projEnd)} ${y(endShare)}`;

	return {
		recorded,
		projection,
		nowX: x(now),
		emptyX: pool.emptyAt !== null && pool.emptyAt <= horizon ? x(pool.emptyAt) : null,
		resetX: pool.nextResetAt !== null && pool.nextResetAt <= horizon ? x(pool.nextResetAt) : null,
		horizon,
	};
}
