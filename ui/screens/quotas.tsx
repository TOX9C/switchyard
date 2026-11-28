import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getPoolSeries, getQuota, refreshQuota, type PoolSharePoint, type PoolSeries } from "../api/quota.ts";
import type { PoolAccountProjection, PoolProjection, QuotaSnapshot } from "../api/types.ts";
import { Btn, Card, Empty, Icon, ProviderLogo, providerLabel, Seg, StatusDot, type StatusTone } from "../components.tsx";
import { formatRelative, UNKNOWN } from "../format.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SERIES_HOURS = 24 * 14;
const CHART_H = 140;
const LOW_REMAINING = 20;
const OPEN_KEY = "switchyard.quotas.open";

type ChartGeom = {
	recorded: string;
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

	// Recorded step path.
	let recorded = `M ${x(points[0]!.at)} ${y(points[0]!.share)}`;
	let prevShare = points[0]!.share;
	for (const p of points.slice(1)) {
		recorded += ` L ${x(p.at)} ${y(prevShare)} L ${x(p.at)} ${y(p.share)}`;
		prevShare = p.share;
	}
	recorded += ` L ${x(Math.min(now, horizon))} ${y(prevShare)}`;
	const lastShare = prevShare;
	const lastAt = Math.min(now, horizon);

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
	} else {
		projection = `M ${x(now)} ${y(startShare)} L ${x(projEnd)} ${y(startShare)}`;
	}

	return {
		recorded,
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

	const geom = useMemo(
		() => (series === null ? null : buildChartGeometry(series.points, pool, Date.now(), 640, CHART_H)),
		[series, pool],
	);
	const plotH = CHART_H - 10 - 18;
	const gridY = (share: number) => 10 + (1 - share) * plotH;

	if (failed) return <div class="dim qchart-note">Series unavailable.</div>;
	if (geom === null) return <div class="dim qchart-note">Loading recorded samples…</div>;
	if (series !== null && series.points.length === 0) {
		return <div class="dim qchart-note">No recorded samples in the last {SERIES_HOURS / 24} days.</div>;
	}

	return (
		<svg class="pool-chart" viewBox={`0 0 640 ${CHART_H}`} preserveAspectRatio="none" role="img" aria-label={`Quota share for ${pool.pool}`}>
			{[0.25, 0.5, 0.75].map((f) => (
				<line key={f} class="qgrid" x1={8} x2={632} y1={gridY(f)} y2={gridY(f)} />
			))}
			{geom.projection !== null && <path class="qproj" d={geom.projection} />}
			<path class="qrec" d={geom.recorded} />
			<line class="qnow" x1={geom.nowX} x2={geom.nowX} y1={10} y2={10 + plotH} />
			{geom.resetX !== null && <line class="qreset" x1={geom.resetX} x2={geom.resetX} y1={10} y2={10 + plotH} />}
			{geom.emptyX !== null && <line class="qempty" x1={geom.emptyX} x2={geom.emptyX} y1={10} y2={10 + plotH} />}
		</svg>
	);
}

function remainingPct(account: PoolAccountProjection): number | null {
	if (account.usedFraction === null) return null;
	const used = Math.min(1, Math.max(0, account.usedFraction));
	return Math.round((1 - used) * 100);
}

function levelClass(pct: number | null): string {
	if (pct === null) return "";
	if (pct <= 0) return "out";
	if (pct < LOW_REMAINING) return "low";
	return "";
}

function dotTone(pct: number | null): StatusTone {
	if (pct === null) return "dim";
	if (pct <= 0) return "bad";
	if (pct < LOW_REMAINING) return "warn";
	return "ok";
}

function poolKey(pool: PoolProjection): string {
	return `${pool.providerId}:${pool.pool}`;
}

function hasLowAccount(pool: PoolProjection): boolean {
	return pool.accounts.some((a) => {
		const pct = remainingPct(a);
		return pct !== null && pct < LOW_REMAINING;
	});
}

function loadOpenMap(): Record<string, boolean> {
	try {
		const raw = localStorage.getItem(OPEN_KEY);
		if (raw === null) return {};
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const out: Record<string, boolean> = {};
		for (const [k, v] of Object.entries(parsed)) {
			if (typeof v === "boolean") out[k] = v;
		}
		return out;
	} catch {
		return {};
	}
}

function saveOpenMap(map: Record<string, boolean>): void {
	try {
		localStorage.setItem(OPEN_KEY, JSON.stringify(map));
	} catch {
		// Storage unavailable (private mode); open state just won't persist.
	}
}

function AccountRows(props: { pool: PoolProjection; labels: Map<string, string>; now: number }): JSX.Element {
	const { pool, labels, now } = props;
	return (
		<div class="qaccts">
			<div class="arow ahead">
				<span />
				<span>Account</span>
				<span>Remaining</span>
				<span class="qnum">Left</span>
				<span class="qnum">Burn</span>
				<span class="qnum">Resets</span>
			</div>
			{pool.accounts.map((a) => {
				const pct = remainingPct(a);
				const lvl = levelClass(pct);
				return (
					<div class="arow" key={a.accountId}>
						<StatusDot tone={dotTone(pct)} />
						<span class="mono qacct" title={a.accountId}>{labels.get(a.accountId) ?? a.accountId}</span>
						<span class={`bar ${lvl}`}>
							<b style={{ width: `${pct ?? 0}%` }} />
						</span>
						<span class="qnum">{pct === null ? UNKNOWN : `${pct}%`}</span>
						<span class="qnum dim">{a.burnPerHour === null ? UNKNOWN : `${a.burnPerHour.toFixed(1)}%/h`}</span>
						<span class="qnum dim">{a.resetAt === null ? UNKNOWN : formatRelative(a.resetAt, now)}</span>
					</div>
				);
			})}
		</div>
	);
}

function PoolRow(props: {
	pool: PoolProjection;
	labels: Map<string, string>;
	now: number;
	open: boolean;
	onToggle: () => void;
}): JSX.Element {
	const { pool, labels, now, open, onToggle } = props;
	const sumPct = Math.round(pool.remainingFraction * 100);
	const maxPct = pool.accountCount * 100;

	return (
		<div class={`pool${open ? " open" : ""}`}>
			<div
				class="prow"
				role="button"
				tabindex={0}
				onClick={onToggle}
				onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onToggle(); } }}
			>
				<Icon name="chevronRight" size={13} class="chev" />
				<ProviderLogo id={pool.providerId} />
				<div class="pmeta-col">
					<div class="pname">{providerLabel(pool.providerId)}</div>
					<div class="psub">{pool.pool.startsWith(`${pool.providerId}:`) ? pool.pool.slice(pool.providerId.length + 1) : pool.pool} · {pool.accountCount} account{pool.accountCount === 1 ? "" : "s"}</div>
				</div>
				<div class="stack">
					{pool.accounts.map((a) => {
						const pct = remainingPct(a);
						return <i key={a.accountId} class={levelClass(pct)}><b style={{ width: `${pct ?? 0}%` }} /></i>;
					})}
				</div>
				<div class="qfig">
					<span class="big">{sumPct}%</span> <span class="of">/ {maxPct}%</span>
					<span class="r">
						{pool.nextResetAt === null ? "no reset recorded" : `next reset ${formatRelative(pool.nextResetAt, now)}`}
					</span>
				</div>
			</div>
			{open && (
				<div class="qbody">
					<AccountRows pool={pool} labels={labels} now={now} />
					<PoolChart pool={pool} />
				</div>
			)}
		</div>
	);
}

export function QuotasScreen(): JSX.Element {
	const [snapshot, setSnapshot] = useState<QuotaSnapshot | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [refreshNote, setRefreshNote] = useState<string | null>(null);
	const [providerFilter, setProviderFilter] = useState<string>("");
	const [openMap, setOpenMap] = useState<Record<string, boolean>>(loadOpenMap);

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

	const labels = useMemo(
		() => new Map((snapshot?.accounts ?? []).map((a) => [a.accountId, a.label ?? a.accountId])),
		[snapshot],
	);

	const pools = (snapshot?.pools ?? []).filter((p) => providerFilter === "" || p.providerId === providerFilter);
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

	const togglePool = (pool: PoolProjection, currentlyOpen: boolean) => {
		const key = poolKey(pool);
		const next = { ...openMap, [key]: !currentlyOpen };
		setOpenMap(next);
		saveOpenMap(next);
	};

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Quotas</h1>
					<p class="page-sub">Remaining quota per pool, totalled across accounts</p>
				</div>
				<div class="qhead-actions">
					{providers.length > 1 && (
						<Seg
							value={providerFilter}
							onChange={setProviderFilter}
							options={[{ value: "", label: "All" }, ...providers.map((p) => ({ value: p, label: p }))]}
						/>
					)}
					<Btn variant="primary" onClick={() => void onRefresh()} disabled={refreshing}>
						<Icon name="refresh" size={13} /> {refreshing ? "Sampling…" : "Refresh"}
					</Btn>
				</div>
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{refreshNote !== null && <div class="note"><Icon name="check" size={14} /> {refreshNote}</div>}

			{snapshot === null && error === null && <Empty title="Loading…" />}
			{snapshot !== null && pools.length === 0 && (
				<Card class="qempty-card"><Empty icon="quota" title="No quota pools" sub="Pools appear once the sampler records quota windows for a provider." /></Card>
			)}
			<div class="qpools">
				{pools.map((p) => {
					const key = poolKey(p);
					const open = openMap[key] ?? hasLowAccount(p);
					return <PoolRow key={key} pool={p} labels={labels} now={now} open={open} onToggle={() => togglePool(p, open)} />;
				})}
			</div>
		</div>
	);
}
