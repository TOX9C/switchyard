import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getPoolSeries, type PoolSharePoint } from "../api/quota.ts";
import type { PoolProjection } from "../api/types.ts";
import { Card, ProviderLogo, providerLabel } from "../components.tsx";
import { formatRelative, UNKNOWN } from "../format.ts";
import { QuotaChart, type ChartData, type XY } from "./quotas-chart.tsx";
import { chartWindow, dayTime, rangeLabel, formatCountdown, poolIsStale, poolTitle, providerAccent, shortDate, type ChartMode, type DateWindow, type ViewPrefs } from "./quotas-model.ts";
import {
	forecastDrain,
	forecastPool,
	groupResets,
	recordedDrain,
	recordedPoints,
	recordedRises,
	type PoolForecast,
} from "./quotas-projection.ts";
import { AccountRows, burnText } from "./quotas-rows.tsx";

const HOUR = 3_600_000;
// The series endpoint keeps 30 days.
const MAX_SERIES_HOURS = 24 * 30;
// Recorded rises below this many accounts are sampling noise, not resets.
const MIN_RISE = 0.05;

function pct(accounts: number): string {
	return `${Math.round(accounts * 100)}%`;
}

function niceCeil(v: number): number {
	if (!(v > 0)) return 1;
	const p = 10 ** Math.floor(Math.log10(v));
	return [1, 2, 5, 10].map((m) => m * p).find((n) => n >= v) ?? 10 * p;
}

function rateText(v: number): string {
	return `${Number(v.toFixed(v < 10 ? 1 : 0))}%/h`;
}

function chartData(mode: ChartMode, series: readonly PoolSharePoint[], accountCount: number, forecast: PoolForecast | null, w: DateWindow): ChartData {
	if (mode === "drain") {
		const recorded = recordedDrain(series).map((p) => ({ at: p.at, v: p.drain }));
		const projected = forecast === null ? [] : forecastDrain(forecast).map((p) => ({ at: p.at, v: p.drain }));
		const visible = [...recorded, ...projected].filter((p) => p.at >= w.start && p.at <= w.end);
		const max = niceCeil(visible.reduce((m, p) => Math.max(m, p.v), 0));
		return { recorded, projected, max, tick: rateText, jumps: [], emptyAt: null, nowValue: projected[0]?.v ?? null };
	}
	const points = recordedPoints(series);
	const recorded: XY[] = points.map((p) => ({ at: p.at, v: p.remaining }));
	const projected: XY[] = forecast === null ? [] : forecast.points.map((p) => ({ at: p.at, v: p.remaining }));
	return {
		recorded,
		projected,
		max: series.reduce((max, p) => p.at >= w.start && p.at <= w.end ? Math.max(max, p.accountCount) : max, Math.max(1, accountCount)),
		tick: pct,
		jumps: [...recordedRises(points, MIN_RISE), ...(forecast === null ? [] : groupResets(forecast.resets))],
		emptyAt: forecast?.poolEmptyAt ?? null,
		nowValue: projected[0]?.v ?? null,
	};
}

// Recorded history from the window start up to now; nothing when the whole
// window is ahead of now.
function useSeries(pool: PoolProjection, hours: number): { points: PoolSharePoint[]; failed: boolean } {
	const [state, setState] = useState<{ points: PoolSharePoint[]; failed: boolean }>({ points: [], failed: false });
	useEffect(() => {
		setState({ points: [], failed: false });
		if (hours <= 0) return;
		const ac = new AbortController();
		getPoolSeries(pool.providerId, pool.pool, hours, ac.signal)
			.then((s) => setState({ points: s.points, failed: false }))
			.catch(() => {
				if (!ac.signal.aborted) setState({ points: [], failed: true });
			});
		return () => ac.abort();
	}, [pool.providerId, pool.pool, hours]);
	return state;
}

function Stat(props: { label: string; children: JSX.Element | string }): JSX.Element {
	return (
		<div class="q-stat">
			<dt>{props.label}</dt>
			<dd>{props.children}</dd>
		</div>
	);
}

function Stats(props: { pool: PoolProjection; forecast: PoolForecast; labels: ReadonlyMap<string, string>; now: number; horizon: number; burnHours: number }): JSX.Element {
	const { forecast: f, now } = props;
	const restoredAtNext = f.nextReset === null ? 0 : f.resets.filter((r) => r.at === f.nextReset!.at).reduce((n, r) => n + r.restored, 0);
	return (
		<dl class="q-stats">
			<Stat label="Pool empty">
				{f.poolEmptyAt === null ? `Not by ${shortDate(props.horizon - 1)}` : f.poolEmptyAt <= now ? "Now" : dayTime(f.poolEmptyAt)}
			</Stat>
			<Stat label="First empty">
				{f.firstEmpty === null
					? "None in range"
					: `${props.labels.get(f.firstEmpty.accountId) ?? f.firstEmpty.accountId} ${f.firstEmpty.at <= now ? "now" : `in ${formatCountdown(f.firstEmpty.at - now)}`}`}
			</Stat>
			<Stat label="Next reset">
				{f.nextReset === null ? (
					"None in range"
				) : (
					<>
						<strong>+{pct(restoredAtNext)}</strong> {dayTime(f.nextReset.at)}
					</>
				)}
			</Stat>
			<Stat label={`Burn, last ${props.burnHours}h`}>{props.pool.burnPerHour === null ? UNKNOWN : burnText(props.pool.burnPerHour)}</Stat>
		</dl>
	);
}

// One quota pool: remaining across its accounts, the forecast stats, the
// recorded and projected chart and, on request, the per-account rows.
export function PoolCard(props: {
	pool: PoolProjection;
	labels: ReadonlyMap<string, string>;
	now: number;
	// Pages of the shared range; a sub-day pool moves one day per page.
	shift: number;
	horizon: number;
	prefs: ViewPrefs;
}): JSX.Element {
	const { pool, now, prefs } = props;
	const w = useMemo(() => chartWindow(pool.periodMs, now, props.shift), [pool.periodMs, now, props.shift]);
	const providerName = providerLabel(pool.providerId);
	const title = poolTitle(pool.pool, pool.providerId, providerName);
	const stale = poolIsStale(pool, now);
	const hours = Math.min(MAX_SERIES_HOURS, Math.ceil((now - w.start) / HOUR));
	const series = useSeries(pool, hours);
	const forecast = useMemo(
		() =>
			stale ? null : forecastPool({
				now,
				endAt: props.horizon,
				periodMs: pool.periodMs,
				future: prefs.future,
				accounts: pool.accounts.flatMap((a) =>
					a.usedFraction === null ? [] : [{ accountId: a.accountId, used: a.usedFraction, burnPerHour: a.burnPerHour, resetAt: a.resetAt }],
				),
			}),
		[pool, now, props.horizon, prefs.future, stale],
	);
	const data = useMemo(
		() => chartData(prefs.mode, series.points, pool.accountCount, w.end > now ? forecast : null, w),
		[prefs.mode, series.points, pool.accountCount, forecast, w, now],
	);
	const what = prefs.mode === "drain" ? "drain rate per hour" : "remaining quota";

	return (
		<Card class="q-card">
			<div class="q-card-in" style={`--q-accent: ${providerAccent(pool.providerId)}`}>
				<header class="q-card-h">
					<ProviderLogo id={pool.providerId} size={14} />
					<h3 title={pool.pool}>{title}</h3>
					{!stale && <span class="q-card-sub">{pool.accountCount} account{pool.accountCount === 1 ? "" : "s"}</span>}
					{stale && <span class="q-card-stale">Stale snapshot · last sampled {formatRelative(pool.latestAt, now)}</span>}
					<span class="q-card-range" title="Time span this chart covers">{rangeLabel(w, now)}</span>
				</header>
				<div class="q-card-top">
					<p class="q-big">
						{stale ? UNKNOWN : pct(pool.remainingFraction)}
						{!stale && <span> of {pct(pool.accountCount)}</span>}
					</p>
					{forecast === null
						? <p class="q-card-sub">Current quota unknown until the next sample.</p>
						: <Stats pool={pool} forecast={forecast} labels={props.labels} now={now} horizon={props.horizon} burnHours={prefs.burnHours} />}
				</div>
				<QuotaChart data={data} window={w} now={now} label={`${title}: ${what}, ${stale ? "recorded only" : "recorded and projected"}`} />
				<div class="q-legend">
					<span class="q-legend-title">Pool</span>
					<span><i class="q-k" />Recorded</span>
					{!stale && <span><i class="q-k q-k-proj" />Projected</span>}
					{series.failed && <span class="q-legend-note">History unavailable</span>}
				</div>
				{prefs.accounts && !stale && <AccountRows accounts={pool.accounts} labels={props.labels} now={now} />}
			</div>
		</Card>
	);
}
