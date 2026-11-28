import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getPoolSeries, type PoolSeries } from "../api/quota.ts";
import type { PoolProjection } from "../api/types.ts";
import { Card, Chip, Icon, ProviderLogo, providerLabel, Ring, Skeleton, type StatusTone } from "../components.tsx";
import { UNKNOWN } from "../format.ts";
import {
	accountLevels,
	buildChartGeometry,
	CHART_H,
	levelOf,
	poolName,
	poolRemaining,
	remainingOf,
	resetText,
	type Level,
} from "./quotas-model.ts";

const SERIES_HOURS = 24 * 14;

export const LEVEL_TONE: Record<Level, StatusTone> = { ok: "ok", low: "warn", out: "bad", unknown: "dim" };

export function pctText(remaining: number | null): string {
	return remaining === null ? UNKNOWN : `${Math.round(remaining * 100)}%`;
}

// Thin remaining-quota bar; the fill colour carries the level.
export function QuotaBar(props: { remaining: number | null; label: string }): JSX.Element {
	const level = levelOf(props.remaining);
	return (
		<span
			class={`q-bar q-${level}`}
			role="meter"
			aria-label={props.label}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={props.remaining === null ? undefined : Math.round(props.remaining * 100)}
		>
			<i style={{ width: `${(props.remaining ?? 0) * 100}%` }} />
		</span>
	);
}

function PoolChart(props: { pool: PoolProjection }): JSX.Element {
	const { pool } = props;
	const [series, setSeries] = useState<PoolSeries | null>(null);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		const ac = new AbortController();
		setSeries(null);
		setFailed(false);
		getPoolSeries(pool.providerId, pool.pool, SERIES_HOURS, ac.signal)
			.then(setSeries)
			.catch(() => {
				if (!ac.signal.aborted) setFailed(true);
			});
		return () => ac.abort();
	}, [pool.providerId, pool.pool]);

	const geom = useMemo(() => (series === null ? null : buildChartGeometry(series.points, pool, Date.now(), 640, CHART_H)), [series, pool]);
	const plotH = CHART_H - 10 - 18;
	const gridY = (share: number) => 10 + (1 - share) * plotH;

	if (failed) return <p class="q-chart-note">History unavailable.</p>;
	if (series === null) return <Skeleton height={CHART_H} />;
	if (geom === null) return <p class="q-chart-note">No samples recorded in the last {SERIES_HOURS / 24} days.</p>;

	return (
		<figure class="q-chart">
			<div class="q-chart-plot">
				<svg viewBox={`0 0 640 ${CHART_H}`} preserveAspectRatio="none" role="img" aria-label={`Remaining share of ${poolName(pool.pool, pool.providerId)} over the last ${SERIES_HOURS / 24} days, with projection`}>
					{[0, 0.5, 1].map((f) => (
						<line key={f} class="q-gridline" x1={8} x2={632} y1={gridY(f)} y2={gridY(f)} />
					))}
					{geom.projection !== null && <path class="q-proj" d={geom.projection} />}
					<path class="q-rec" d={geom.recorded} />
					<line class="q-now" x1={geom.nowX} x2={geom.nowX} y1={10} y2={10 + plotH} />
					{geom.resetX !== null && <line class="q-reset" x1={geom.resetX} x2={geom.resetX} y1={10} y2={10 + plotH} />}
					{geom.emptyX !== null && <line class="q-empty" x1={geom.emptyX} x2={geom.emptyX} y1={10} y2={10 + plotH} />}
				</svg>
				<span class="q-chart-y" style={{ top: `${(gridY(1) / CHART_H) * 100}%` }}>100%</span>
				<span class="q-chart-y" style={{ top: `${(gridY(0.5) / CHART_H) * 100}%` }}>50%</span>
				<span class="q-chart-y" style={{ top: `${(gridY(0) / CHART_H) * 100}%` }}>0%</span>
			</div>
			<figcaption class="q-legend">
				<span><i class="q-k q-k-rec" />Recorded</span>
				<span><i class="q-k q-k-proj" />Projected</span>
				<span><i class="q-k q-k-now" />Now</span>
				{geom.resetX !== null && <span><i class="q-k q-k-reset" />Reset</span>}
				{geom.emptyX !== null && <span><i class="q-k q-k-empty" />Runs out</span>}
			</figcaption>
		</figure>
	);
}

function burnText(burn: number | null): string {
	return burn === null ? UNKNOWN : `${burn.toFixed(1)}%/h`;
}

// One pool: ring of mean remaining, soonest reset, per-account bars and a
// disclosure holding the recorded history chart.
export function PoolCard(props: {
	pool: PoolProjection;
	labels: ReadonlyMap<string, string>;
	now: number;
	historyOpen: boolean;
	onToggleHistory: () => void;
}): JSX.Element {
	const { pool, labels, now } = props;
	const remaining = poolRemaining(pool);
	const level = levelOf(remaining);
	const name = poolName(pool.pool, pool.providerId);
	const { low, out } = accountLevels(pool.accounts);
	// Keep the chart mounted after first open so closing can animate.
	const [mounted, setMounted] = useState(props.historyOpen);
	useEffect(() => {
		if (props.historyOpen) setMounted(true);
	}, [props.historyOpen]);
	const historyId = `q-hist-${pool.providerId}-${pool.pool}`.replace(/[^a-zA-Z0-9-]/g, "-");

	return (
		<Card class={`q-pool q-pool-${level}`}>
			<header class="q-pool-h">
				<div class="q-ring">
					<Ring value={remaining ?? 0} tone={LEVEL_TONE[level]} size={60} stroke={6} label={`${name}: ${pctText(remaining)} remaining on average`} />
					<span class="q-ring-v" aria-hidden="true">{pctText(remaining)}</span>
				</div>
				<div class="q-pool-text">
					<h3 title={pool.pool}>{name}</h3>
					<p class="q-pool-sub">
						<ProviderLogo id={pool.providerId} size={14} />
						{providerLabel(pool.providerId)} · {pool.accountCount} account{pool.accountCount === 1 ? "" : "s"}
					</p>
					<p class="q-pool-reset">
						<Icon name="clock" size={12} />
						{resetText(pool.nextResetAt, now)}
					</p>
				</div>
				<div class="q-pool-chips">
					{out > 0 && <Chip tone="bad">{out} exhausted</Chip>}
					{low > 0 && <Chip tone="warn">{low} low</Chip>}
				</div>
			</header>

			<div class="q-accts" role="list">
				{pool.accounts.map((a) => {
					const r = remainingOf(a.usedFraction);
					const label = labels.get(a.accountId) ?? a.accountId;
					return (
						<div class="q-acct" role="listitem" key={a.accountId}>
							<span class="q-acct-name mono" title={a.accountId}>{label}</span>
							<QuotaBar remaining={r} label={`${label} remaining`} />
							<span class="q-num">{pctText(r)}</span>
							<span class="q-num q-burn" title="Burn rate over the last few hours">{burnText(a.burnPerHour)}</span>
							<span class="q-num q-when">{a.resetAt === null ? UNKNOWN : resetText(a.resetAt, now).replace("Resets in ", "")}</span>
						</div>
					);
				})}
			</div>

			<button type="button" class="q-hist-btn" aria-expanded={props.historyOpen} aria-controls={historyId} onClick={props.onToggleHistory}>
				<Icon name="chevronRight" size={12} weight={2.4} />
				History and projection
				{pool.burnPerHour !== null && pool.burnPerHour > 0 && <span class="q-hist-burn">{burnText(pool.burnPerHour)} combined</span>}
			</button>
			<div class={props.historyOpen ? "q-hist open" : "q-hist"} id={historyId} inert={!props.historyOpen}>
				<div class="q-hist-in">{mounted && <PoolChart pool={pool} />}</div>
			</div>
		</Card>
	);
}
