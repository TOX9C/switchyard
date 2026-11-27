import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getPoolSeries, getQuota, refreshQuota, type PoolSharePoint, type PoolSeries } from "../api/quota.ts";
import type { PoolProjection, QuotaAccountView, QuotaSnapshot } from "../api/types.ts";
import { Btn, Card, CardHeader, Empty, Icon, ProviderMark } from "../components.tsx";
import { providerColor } from "../components.tsx";
import { formatClock, formatCount, formatDateTime, formatPercent, formatRelative, formatTimeLeft, UNKNOWN } from "../format.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SERIES_HOURS = 24 * 14;

type ChartGeom = {
	recorded: string;
	area: string;
	projection: string | null;
	nowX: number;
	emptyX: number | null;
	resetX: number | null;
	horizon: number;
};

// Builds the SVG geometry for one pool card. `share` is 0..1 of whole-pool
// capacity. Recorded points are step-interpolated; the projection declines
// linearly at the pool burn rate until emptyAt / nextResetAt / horizon.
export function buildChartGeometry(
	points: PoolSharePoint[],
	pool: PoolProjection,
	now: number,
	width = 640,
	height = 180,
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

	// Recorded step path.
	let recorded = "";
	let prevAt = points[0]!.at;
	let prevShare = points[0]!.share;
	recorded = `M ${x(prevAt)} ${y(prevShare)}`;
	for (const p of points.slice(1)) {
		recorded += ` L ${x(p.at)} ${y(prevShare)} L ${x(p.at)} ${y(p.share)}`;
		prevAt = p.at;
		prevShare = p.share;
	}
	recorded += ` L ${x(Math.min(now, horizon))} ${y(prevShare)}`;
	const lastShare = prevShare;
	const lastAt = Math.min(now, horizon);

	const area = `${recorded} L ${x(lastAt)} ${y(0)} L ${x(points[0]!.at)} ${y(0)} Z`;

	// Projection: share declines at burnPerHour (%/h summed) / accountCount.
	let projection: string | null = null;
	const shareNow = pool.remainingFraction / Math.max(1, pool.accountCount);
	const startShare = points.length > 0 && points.at(-1)!.at > now - 2 * HOUR ? lastShare : shareNow;
	const burnSharePerHour =
		pool.burnPerHour === null ? 0 : pool.burnPerHour / 100 / Math.max(1, pool.accountCount);
	const projEndCandidates = [horizon];
	if (pool.emptyAt !== null) projEndCandidates.push(pool.emptyAt);
	if (pool.nextResetAt !== null) projEndCandidates.push(pool.nextResetAt);
	const projEnd = Math.min(...projEndCandidates);
	if (burnSharePerHour > 0) {
		const hours = Math.max(0, (projEnd - now) / HOUR);
		const endShare = Math.max(0, startShare - burnSharePerHour * hours);
		projection = `M ${x(now)} ${y(startShare)} L ${x(projEnd)} ${y(endShare)}`;
	} else if (pool.burnPerHour === null || burnSharePerHour === 0) {
		projection = `M ${x(now)} ${y(startShare)} L ${x(projEnd)} ${y(startShare)}`;
	}

	return {
		recorded,
		area,
		projection,
		nowX: x(now),
		emptyX: pool.emptyAt !== null && pool.emptyAt <= horizon ? x(pool.emptyAt) : null,
		resetX: pool.nextResetAt !== null && pool.nextResetAt <= horizon ? x(pool.nextResetAt) : null,
		horizon,
	};
}

function PoolChart(props: { pool: PoolProjection }): JSX.Element {
	const [series, setSeries] = useState<PoolSeries | null>(null);
	const [failed, setFailed] = useState(false);
	const { pool } = props;

	useEffect(() => {
		const ac = new AbortController();
		setSeries(null);
		setFailed(false);
		getPoolSeries(pool.providerId, pool.pool, SERIES_HOURS, ac.signal)
			.then(setSeries)
			.catch(() => { if (!ac.signal.aborted) setFailed(true); });
		return () => ac.abort();
	}, [pool.providerId, pool.pool]);

	const color = providerColor(pool.providerId);
	const geom = useMemo(
		() => (series === null ? null : buildChartGeometry(series.points, pool, Date.now())),
		[series, pool],
	);

	if (failed) return <div class="dim" style={{ fontSize: "12px" }}>Series unavailable.</div>;
	if (geom === null) return <div class="dim" style={{ fontSize: "12px", height: 180 }}>Loading recorded samples…</div>;
	if (series !== null && series.points.length === 0) {
		return <div class="dim" style={{ fontSize: "12px", height: 180 }}>No recorded samples in the last {SERIES_HOURS / 24} days.</div>;
	}

	const gid = `poolgrad-${pool.providerId}-${pool.pool}`.replace(/[^a-zA-Z0-9-]/g, "-");
	return (
		<svg class="pool-chart" viewBox="0 0 640 180" preserveAspectRatio="none" role="img" aria-label={`Quota share for ${pool.pool}`}>
			<defs>
				<linearGradient id={gid} x1="0" y1="0" x2="0" y2="1">
					<stop offset="0%" stop-color={color} stop-opacity="0.32" />
					<stop offset="100%" stop-color={color} stop-opacity="0.02" />
				</linearGradient>
			</defs>
			{[0.25, 0.5, 0.75].map((f) => (
				<line key={f} x1={8} x2={632} y1={10 + f * 150} y2={10 + f * 150} stroke="rgba(255,255,255,0.05)" stroke-dasharray="3 5" />
			))}
			<path d={geom.area} fill={`url(#${gid})`} />
			<path d={geom.recorded} fill="none" stroke={color} stroke-width="1.8" stroke-linejoin="round" />
			{geom.projection !== null && (
				<path d={geom.projection} fill="none" stroke={color} stroke-width="1.4" stroke-dasharray="5 4" opacity="0.75" />
			)}
			<line x1={geom.nowX} x2={geom.nowX} y1={10} y2={160} stroke="rgba(255,255,255,0.25)" stroke-dasharray="2 3" />
			{geom.resetX !== null && (
				<line x1={geom.resetX} x2={geom.resetX} y1={10} y2={160} stroke="rgba(251,191,36,0.5)" stroke-dasharray="4 4" />
			)}
			{geom.emptyX !== null && (
				<line x1={geom.emptyX} x2={geom.emptyX} y1={10} y2={160} stroke="rgba(248,113,113,0.55)" stroke-dasharray="4 4" />
			)}
		</svg>
	);
}

function firstEmptyAt(pool: PoolProjection, now: number): number | null {
	let best: number | null = null;
	for (const a of pool.accounts) {
		if (a.usedFraction === null || a.burnPerHour === null || a.burnPerHour <= 0) continue;
		const hours = ((1 - Math.min(1, Math.max(0, a.usedFraction))) * 100) / a.burnPerHour;
		const at = now + hours * HOUR;
		if (best === null || at < best) best = at;
	}
	return best;
}

function Stat(props: { k: string; v: JSX.Element | string; sub?: string }): JSX.Element {
	return (
		<div class="pool-stat">
			<div class="k">{props.k}</div>
			<div class="v">{props.v}</div>
			{props.sub !== undefined && <div class="v" style={{ fontSize: "10.5px", fontWeight: 400, color: "var(--faint)", marginTop: -2 }}>{props.sub}</div>}
		</div>
	);
}

function PoolCard(props: { pool: PoolProjection; now: number }): JSX.Element {
	const { pool, now } = props;
	const [showAccounts, setShowAccounts] = useState(false);
	const share = pool.remainingFraction / Math.max(1, pool.accountCount);
	const firstEmpty = firstEmptyAt(pool, now);
	const color = providerColor(pool.providerId);

	return (
		<Card class="pool-card">
			<div class="pool-top">
				<ProviderMark id={pool.providerId} size={10} />
				<span class="pool-name mono">{pool.pool}</span>
				<span class="chip">{pool.accountCount} account{pool.accountCount === 1 ? "" : "s"}</span>
				<span class="spacer" />
				<button type="button" class="btn btn-ghost btn-sm" onClick={() => setShowAccounts((v) => !v)}>
					Accounts {showAccounts ? "▾" : "▸"}
				</button>
			</div>
			<div>
				<div class="pool-figure">{formatPercent(share)}</div>
				<div class="pool-figure-sub">left across {pool.accountCount} account{pool.accountCount === 1 ? "" : "s"}</div>
			</div>
			<div class="pool-stats">
				<Stat k="Pool empty" v={pool.emptyAt === null ? UNKNOWN : formatRelative(pool.emptyAt, now)} sub={pool.emptyAt === null ? undefined : formatDateTime(pool.emptyAt)} />
				<Stat k="First empty" v={firstEmpty === null ? UNKNOWN : formatRelative(firstEmpty, now)} sub={firstEmpty === null ? undefined : formatDateTime(firstEmpty)} />
				<Stat k="Next reset" v={pool.nextResetAt === null ? "none recorded" : formatRelative(pool.nextResetAt, now)} sub={pool.nextResetAt === null ? undefined : formatDateTime(pool.nextResetAt)} />
				<Stat k="Burn" v={pool.burnPerHour === null ? UNKNOWN : `${pool.burnPerHour.toFixed(1)}%/h`} sub="pool-wide" />
			</div>
			<PoolChart pool={pool} />
			{showAccounts && (
				<div class="pool-accts">
					{pool.accounts.map((a) => (
						<div class="acct-row" key={a.accountId}>
							<span class="mono truncate" title={a.accountId}>{a.accountId}</span>
							<span class="bar" style={{ flex: "0 1 120px" }}>
								<i style={{ width: `${a.usedFraction === null ? 0 : Math.round(Math.min(1, a.usedFraction) * 100)}%`, background: color }} />
							</span>
							<span>{a.usedFraction === null ? UNKNOWN : formatPercent(a.usedFraction)} used</span>
							<span class="dim">{a.burnPerHour === null ? "" : `${a.burnPerHour.toFixed(1)}%/h`}</span>
							<span class="dim">{a.resetAt === null ? "" : `resets ${formatTimeLeft(a.resetAt, now)}`}</span>
						</div>
					))}
				</div>
			)}
		</Card>
	);
}

function ReadingsTable(props: { accounts: QuotaAccountView[]; now: number }): JSX.Element {
	const rows = props.accounts.flatMap((a) =>
		a.windows.map((w) => ({ account: a, window: w })),
	);
	if (rows.length === 0) return <Empty icon="inbox" title="No quota readings yet" sub="The sampler records windows every 30 minutes for providers that expose them." />;
	return (
		<div class="tbl-wrap" style={{ maxHeight: 340, overflow: "auto" }}>
			<table class="tbl">
				<thead>
					<tr>
						<th>Account</th>
						<th>Pool</th>
						<th>Model</th>
						<th class="num">Used</th>
						<th class="num">Remaining</th>
						<th class="num">Limit</th>
						<th>Reset</th>
						<th>Sampled</th>
					</tr>
				</thead>
				<tbody>
					{rows.map(({ account, window: w }) => (
						<tr key={`${account.accountId}-${w.pool}-${w.model ?? ""}-${w.at}`}>
							<td><span class="state-cell"><ProviderMark id={account.providerId} />{account.label ?? account.accountId}</span></td>
							<td class="mono">{w.pool}</td>
							<td class="mono">{w.model ?? "—"}</td>
							<td class="num">{w.usedFraction === null ? UNKNOWN : formatPercent(w.usedFraction)}</td>
							<td class="num">{w.remaining === null ? UNKNOWN : formatCount(w.remaining)}</td>
							<td class="num">{w.limit === null ? UNKNOWN : formatCount(w.limit)}</td>
							<td>{w.resetAt === null ? UNKNOWN : formatRelative(w.resetAt, props.now)}</td>
							<td class="dim">{formatClock(w.at)}</td>
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

export function QuotasScreen(): JSX.Element {
	const [snapshot, setSnapshot] = useState<QuotaSnapshot | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [refreshNote, setRefreshNote] = useState<string | null>(null);
	const [providerFilter, setProviderFilter] = useState<string>("");

	useEffect(() => {
		const ac = new AbortController();
		getQuota(ac.signal)
			.then(setSnapshot)
			.catch((e) => { if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "failed to load quotas"); });
		return () => ac.abort();
	}, []);

	const providers = useMemo(() => {
		const set = new Set<string>();
		for (const p of snapshot?.pools ?? []) set.add(p.providerId);
		for (const a of snapshot?.accounts ?? []) set.add(a.providerId);
		return [...set].sort();
	}, [snapshot]);

	const pools = (snapshot?.pools ?? []).filter((p) => providerFilter === "" || p.providerId === providerFilter);
	const accounts = (snapshot?.accounts ?? []).filter((a) => providerFilter === "" || a.providerId === providerFilter);
	const now = snapshot?.now ?? Date.now();

	const onRefresh = async () => {
		setRefreshing(true);
		setRefreshNote(null);
		try {
			const res = await refreshQuota();
			setSnapshot(res);
			setRefreshNote(
				res.errors.length > 0
					? `Sampled ${res.accountsSampled} accounts, ${res.windows} windows — ${res.errors.length} error${res.errors.length === 1 ? "" : "s"}: ${res.errors[0]!.error}`
					: `Sampled ${res.accountsSampled} accounts, ${res.windows} windows.`,
			);
		} catch (e) {
			setRefreshNote(e instanceof Error ? e.message : "refresh failed");
		} finally {
			setRefreshing(false);
		}
	};

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Quotas</h1>
					<p class="page-sub">Recorded quota windows and projected exhaustion per pool</p>
				</div>
				<Btn variant="primary" onClick={() => void onRefresh()} disabled={refreshing}>
					<Icon name="refresh" size={13} /> {refreshing ? "Sampling…" : "Refresh now"}
				</Btn>
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{refreshNote !== null && <div class="note"><Icon name="check" size={14} /> {refreshNote}</div>}

			{providers.length > 1 && (
				<div class="logs-chips">
					<button type="button" class={providerFilter === "" ? "chip chip-live chip-btn on" : "chip chip-live chip-btn"} onClick={() => setProviderFilter("")}>
						All providers
					</button>
					{providers.map((p) => (
						<button key={p} type="button" class={providerFilter === p ? "chip chip-live chip-btn on" : "chip chip-live chip-btn"} onClick={() => setProviderFilter(p)}>
							<ProviderMark id={p} size={8} /> {p}
						</button>
					))}
				</div>
			)}

			{snapshot === null && error === null && <Empty title="Loading…" />}
			{snapshot !== null && pools.length === 0 && (
				<Card><Empty icon="quota" title="No quota pools" sub="Pools appear once the sampler records quota windows for a provider." /></Card>
			)}
			<div class="pool-grid">
				{pools.map((p) => <PoolCard key={`${p.providerId}:${p.pool}`} pool={p} now={now} />)}
			</div>

			{accounts.length > 0 && (
				<Card>
					<CardHeader title="Latest readings" sub="Most recent quota window per account, pool and model" />
					<ReadingsTable accounts={accounts} now={now} />
				</Card>
			)}
		</div>
	);
}
