import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { callToListItem, listCalls, subscribeLogs } from "../api/logs.ts";
import { getOverview } from "../api/overview.ts";
import { getQuota } from "../api/quota.ts";
import { getUsage } from "../api/usage.ts";
import { clearAccountBench, clearModelBench } from "../api/providers.ts";
import type {
	Call,
	CallListItem,
	OverviewFailedCall,
	OverviewResponse,
	PoolProjection,
	UsageReport,
} from "../api/types.ts";
import { Btn, Card, CardHeader, Empty, Icon, LiveDot, ProviderLogo, StatusDot } from "../components.tsx";
import {
	formatCount,
	formatDuration,
	formatRelative,
	formatTokens,
	formatTps,
	UNKNOWN,
} from "../format.ts";

const RECENT_CALLS = 8;
const POOLS_SHOWN = 6;

function SectionLink(props: { href: string; children: string }): JSX.Element {
	return (
		<a class="ov-link" href={props.href}>
			{props.children}
			<Icon name="chevronRight" size={12} />
		</a>
	);
}

function formatUsd(usd: number | null): string {
	if (usd === null || !Number.isFinite(usd)) return UNKNOWN;
	if (usd !== 0 && Math.abs(usd) < 0.01) return usd > 0 ? "<$0.01" : ">-$0.01";
	return `$${usd.toFixed(2)}`;
}

function CallRow(props: { call: CallListItem; now: number }): JSX.Element {
	const c = props.call;
	return (
		<div class="ov-call">
			<LiveDot state={c.state} />
			<span class="ov-call-model mono truncate" title={c.model}>{c.model}</span>
			<span class="ov-call-acct truncate" title={c.accountLabel ?? c.accountId ?? ""}>
				{c.accountLabel ?? c.accountId ?? UNKNOWN}
			</span>
			<span class="ov-call-num">{c.ttftMs === null ? UNKNOWN : formatDuration(c.ttftMs)}</span>
			<span class="ov-call-num">{formatTps(c.tps)}</span>
			<span class="ov-call-age">{formatRelative(c.startedAt, props.now)}</span>
		</div>
	);
}

function segmentTone(remaining: number | null): "ok" | "low" | "bad" | "dim" {
	if (remaining === null) return "dim";
	if (remaining <= 0) return "bad";
	if (remaining < 0.2) return "low";
	return "ok";
}

function PoolRow(props: { pool: PoolProjection; now: number }): JSX.Element {
	const p = props.pool;
	const sumPct = Math.round(p.remainingFraction * 100);
	return (
		<a class="ov-pool" href="#/quotas">
			<ProviderLogo id={p.providerId} size={20} />
			<span class="ov-pool-id">
				<span class="ov-pool-name">{p.pool}</span>
				<span class="ov-pool-meta">
					{p.providerId} · {p.accountCount} account{p.accountCount === 1 ? "" : "s"}
					{p.nextResetAt !== null && ` · resets ${formatRelative(p.nextResetAt, props.now)}`}
				</span>
			</span>
			<span class="ov-stack">
				{p.accounts.map((a) => {
					const rem = a.usedFraction === null ? null : 1 - a.usedFraction;
					return (
						<i key={a.accountId} class={`stk-${segmentTone(rem)}`}>
							<b style={{ width: `${rem === null ? 0 : Math.round(Math.min(1, Math.max(0, rem)) * 100)}%` }} />
						</i>
					);
				})}
			</span>
			<span class="ov-pool-fig mono">
				{sumPct}% <span class="dim">/ {p.accountCount * 100}%</span>
			</span>
		</a>
	);
}

function Sparkline(props: { report: UsageReport | null }): JSX.Element {
	const points = props.report?.series ?? [];
	if (points.length === 0) return <div class="ov-spark-empty dim">no traffic in 24h</div>;
	const W = 240;
	const H = 36;
	const max = Math.max(1, ...points.map((p) => p.requests));
	const step = points.length > 1 ? W / (points.length - 1) : W;
	const d = points
		.map((p, i) => `${i === 0 ? "M" : "L"}${(i * step).toFixed(1)} ${(H - 3 - (p.requests / max) * (H - 6)).toFixed(1)}`)
		.join(" ");
	return (
		<svg class="ov-spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
			<path d={d} fill="none" stroke="var(--accent)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" />
		</svg>
	);
}

function AttentionRow(props: {
	tone: "bad" | "warn";
	provider: string;
	name: string;
	meta: string;
	action?: JSX.Element;
}): JSX.Element {
	return (
		<div class="ov-att">
			<StatusDot tone={props.tone} />
			<ProviderLogo id={props.provider} size={18} />
			<span class="ov-att-name truncate" title={props.name}>{props.name}</span>
			<span class="ov-att-meta truncate" title={props.meta}>{props.meta}</span>
			<span class="spacer" />
			{props.action}
		</div>
	);
}

function FailedCallAttention(props: { call: OverviewFailedCall; now: number }): JSX.Element {
	const c = props.call;
	const meta = [
		c.provider,
		c.accountLabel,
		c.status !== null ? `HTTP ${c.status}` : null,
		c.failure,
		c.errorSummary,
		formatRelative(c.startedAt, props.now),
	].filter((part): part is string => part !== null && part !== "");
	return (
		<AttentionRow
			tone="bad"
			provider={c.provider}
			name={c.model}
			meta={meta.join(" · ")}
			action={<a class="chip chip-live chip-btn" href="#/logs">Logs</a>}
		/>
	);
}

export function OverviewScreen(): JSX.Element {
	const [overview, setOverview] = useState<OverviewResponse | null>(null);
	const [pools, setPools] = useState<PoolProjection[] | null>(null);
	const [usageToday, setUsageToday] = useState<UsageReport | null>(null);
	const [usage24h, setUsage24h] = useState<UsageReport | null>(null);
	const [calls, setCalls] = useState<CallListItem[]>([]);
	const [live, setLive] = useState<Map<string, Call>>(new Map());
	const [error, setError] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());
	const [clearing, setClearing] = useState<string | null>(null);

	const load = () => {
		getOverview()
			.then(setOverview)
			.catch((e) => setError(e instanceof Error ? e.message : "failed to load overview"));
		getQuota()
			.then((q) => setPools(q.pools))
			.catch(() => setPools([]));
		getUsage("today").then(setUsageToday).catch(() => {});
		getUsage("24h").then(setUsage24h).catch(() => {});
		listCalls({ limit: RECENT_CALLS, sort: "time", order: "desc" })
			.then((page) => setCalls(page.calls))
			.catch(() => {});
	};

	useEffect(() => {
		load();
		const t = setInterval(() => {
			setNow(Date.now());
			load();
		}, 60_000);
		return () => clearInterval(t);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	useEffect(() => {
		const unsub = subscribeLogs({
			onUpsert: (call) => {
				if (call.state === "pending" || call.state === "streaming") {
					setLive((m) => {
						if (m.has(call.id)) return m;
						const next = new Map(m);
						next.set(call.id, call);
						return next;
					});
					return;
				}
				setLive((m) => {
					if (!m.has(call.id)) return m;
					const next = new Map(m);
					next.delete(call.id);
					return next;
				});
				const item = callToListItem(call, Date.now());
				setCalls((prev) => {
					const idx = prev.findIndex((c) => c.id === call.id);
					if (idx >= 0) {
						const next = [...prev];
						next[idx] = item;
						return next;
					}
					return [item, ...prev].slice(0, RECENT_CALLS);
				});
			},
			onDelete: (ids) => {
				const gone = new Set(ids);
				setCalls((prev) => prev.filter((c) => !gone.has(c.id)));
				setLive((m) => {
					let changed = false;
					const next = new Map(m);
					for (const id of ids) if (next.delete(id)) changed = true;
					return changed ? next : m;
				});
			},
		});
		return unsub;
	}, []);

	const rows = useMemo(() => {
		const fetched = new Set(calls.map((c) => c.id));
		const liveRows: CallListItem[] = [];
		for (const call of live.values()) {
			if (!fetched.has(call.id)) liveRows.push(callToListItem(call, now));
		}
		return [...liveRows, ...calls].sort((a, b) => b.startedAt - a.startedAt).slice(0, RECENT_CALLS);
	}, [calls, live, now]);

	const clearBench = async (key: string, fn: () => Promise<unknown>) => {
		setClearing(key);
		try {
			await fn();
			load();
		} finally {
			setClearing(null);
		}
	};

	const attentionCount = overview === null
		? 0
		: overview.accounts.benched.length + overview.accounts.modelBenches.length + overview.failedCalls.latest.length;
	const brokenIds = useMemo(
		() => new Set((overview?.accounts.broken ?? []).map((b) => b.accountId)),
		[overview],
	);
	const cost = usageToday?.totals.cost.usd ?? null;
	const shownPools = (pools ?? []).slice(0, POOLS_SHOWN);

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Overview</h1>
					<p class="page-sub">{new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}</p>
				</div>
				{live.size > 0 && <span class="chip chip-live"><StatusDot tone="live" />{live.size} running</span>}
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{overview === null && error === null && <Empty title="Loading…" />}

			{overview !== null && (
				<>
					<Card>
						<CardHeader
							title="Live"
							sub={live.size > 0 ? `${live.size} request${live.size === 1 ? "" : "s"} running now` : "No requests running"}
							right={<SectionLink href="#/logs">Logs</SectionLink>}
						/>
						<div class="ov-call-head">
							<span />
							<span>Model</span>
							<span>Account</span>
							<span class="num">TTFT</span>
							<span class="num">TPS</span>
							<span class="num">Age</span>
						</div>
						{rows.length === 0 ? (
							<div class="dim" style={{ fontSize: "12.5px", padding: "6px 0" }}>No calls recorded yet.</div>
						) : (
							rows.map((c) => <CallRow key={c.id} call={c} now={now} />)
						)}
					</Card>

					<Card>
						<CardHeader
							title="Quota health"
							sub="Remaining quota per pool, summed across accounts"
							right={<SectionLink href="#/quotas">Quotas</SectionLink>}
						/>
						{pools === null ? (
							<div class="dim" style={{ fontSize: "12.5px" }}>Loading…</div>
						) : shownPools.length === 0 ? (
							<div class="dim" style={{ fontSize: "12.5px" }}>No quota pools recorded yet.</div>
						) : (
							<>
								{shownPools.map((p) => <PoolRow key={`${p.providerId}:${p.pool}`} pool={p} now={now} />)}
								{pools.length > shownPools.length && (
									<a class="ov-more" href="#/quotas">+{pools.length - shownPools.length} more pools</a>
								)}
							</>
						)}
					</Card>

					<Card>
						<CardHeader title="Today" sub="Requests, tokens and estimated cost" right={<SectionLink href="#/usage">Usage</SectionLink>} />
						<div class="ov-today">
							<p class="ov-today-line">
								<strong>{formatCount(overview.today.requests)}</strong> requests
								{" · "}<strong>{formatTokens(overview.today.totalTokens)}</strong> tokens
								{" · "}<strong>{formatUsd(cost)}</strong> est.
								{" · "}<strong class={overview.today.failures > 0 ? "ov-bad" : undefined}>{formatCount(overview.today.failures)}</strong> failed
								{overview.failedCalls.lastHour > 0 && <span class="dim"> ({overview.failedCalls.lastHour} in the last hour)</span>}
							</p>
							<Sparkline report={usage24h} />
						</div>
					</Card>

					<Card>
						<CardHeader
							title="Attention"
							sub={attentionCount === 0 ? "Nothing needs attention" : `${attentionCount} item${attentionCount === 1 ? "" : "s"}`}
						/>
						{attentionCount === 0 ? (
							<div class="ok-banner"><Icon name="check" size={15} /> All clear — no benches or recent failures.</div>
						) : (
							<div class="ov-att-list">
								{overview.accounts.benched.map((b) => {
									const broken = brokenIds.has(b.accountId);
									const meta = [
										b.provider,
										broken ? "broken" : "benched",
										b.reason,
										`until ${formatRelative(b.until, now)}`,
									].filter((p): p is string => p !== null && p !== "").join(" · ");
									return (
										<AttentionRow
											key={`acct:${b.accountId}`}
											tone={broken ? "bad" : "warn"}
											provider={b.provider}
											name={b.label}
											meta={meta}
											action={
												<Btn size="sm" disabled={clearing !== null} onClick={() => void clearBench(b.accountId, () => clearAccountBench(b.accountId))}>
													{clearing === b.accountId ? "…" : "Clear"}
												</Btn>
											}
										/>
									);
								})}
								{overview.accounts.modelBenches.map((b) => {
									const meta = [b.provider, b.reason, `until ${formatRelative(b.until, now)}`]
										.filter((p): p is string => p !== null && p !== "")
										.join(" · ");
									const key = `model:${b.accountId}:${b.model}`;
									return (
										<AttentionRow
											key={key}
											tone="warn"
											provider={b.provider}
											name={`${b.label} · ${b.model}`}
											meta={meta}
											action={
												<Btn size="sm" disabled={clearing !== null} onClick={() => void clearBench(key, () => clearModelBench(b.accountId, b.model))}>
													{clearing === key ? "…" : "Clear"}
												</Btn>
											}
										/>
									);
								})}
								{overview.failedCalls.latest.map((c) => (
									<FailedCallAttention key={c.id} call={c} now={now} />
								))}
							</div>
						)}
					</Card>
				</>
			)}
		</div>
	);
}
