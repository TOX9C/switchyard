import { Fragment } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getUsage } from "../api/usage.ts";
import { getPricing, refreshPricing, type PricingResponse } from "../api/pricing.ts";
import type { UsageBucket, UsageDir, UsageGroupNode, UsageRange, UsageReport, UsageSort } from "../api/types.ts";
import { Btn, Card, CardHeader, Empty, Icon, ProviderLogo, Seg, SortHeader } from "../components.tsx";
import { formatCount, formatDuration, formatTokens, formatTps, UNKNOWN } from "../format.ts";
import {
	compareUsageNodes,
	costLabel,
	formatCost,
	inputTitle,
	modelPart,
	outputTitle,
	providerOf,
	regroupByAccount,
	totalTokens,
} from "./usage-tree.ts";

const RANGES: readonly { value: UsageRange; label: string }[] = [
	{ value: "today", label: "Today" },
	{ value: "24h", label: "24h" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
	{ value: "all", label: "All" },
];

const RANGE_TEXT: Record<UsageRange, string> = {
	today: "today",
	"24h": "the last 24 hours",
	"7d": "the last 7 days",
	"30d": "the last 30 days",
	all: "all recorded history",
};

const GROUPS = [
	{ value: "provider", label: "Provider" },
	{ value: "account", label: "Account" },
] as const;
type GroupBy = (typeof GROUPS)[number]["value"];

// ---- series chart ----

function bucketLabel(at: string, bucket: UsageBucket, full = false): string {
	const [day, time] = at.split("T");
	const [y, m, d] = (day ?? at).split("-").map(Number);
	const date = new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1).toLocaleDateString("en-US", { month: "short", day: "numeric" });
	if (bucket === "hour" && time !== undefined) return full ? `${date} ${time.slice(0, 2)}:00` : `${time.slice(0, 2)}:00`;
	return date;
}

function TokenChart(props: { report: UsageReport }): JSX.Element {
	const { report } = props;
	const points = report.series;
	const max = points.reduce((m, p) => Math.max(m, p.inputTokens + p.outputTokens), 0);
	const step = Math.max(1, Math.ceil(points.length / 14));
	return (
		<Card>
			<CardHeader
				title="Tokens"
				sub={report.bucket === "hour" ? "per hour" : "per day"}
				right={max > 0 ? <span class="mono u-dim">{formatTokens(max)} peak</span> : undefined}
			/>
			<div class="u-plot">
				{points.map((p, i) => {
					const tokens = p.inputTokens + p.outputTokens;
					const pct = max > 0 && tokens > 0 ? Math.max(1.5, (tokens / max) * 100) : 0;
					return (
						<div class="u-col" key={p.at}>
							<div class="u-barzone">
								{tokens > 0 && (
									<div class="u-bar" style={{ height: `${pct}%` }}>
										<span class="u-tip">
											{bucketLabel(p.at, report.bucket, true)} · {formatTokens(tokens)} tokens<br />
											{formatCount(p.requests)} requests{p.failures > 0 ? ` · ${formatCount(p.failures)} failed` : ""}
											<br />in {formatTokens(p.inputTokens)} · out {formatTokens(p.outputTokens)}
										</span>
									</div>
								)}
							</div>
							<div class="u-lab">{i % step === 0 || i === points.length - 1 ? bucketLabel(p.at, report.bucket) : ""}</div>
						</div>
					);
				})}
			</div>
		</Card>
	);
}

// ---- breakdown table ----

function costCell(n: UsageGroupNode): JSX.Element {
	const { text, unpriced } = costLabel(n);
	const title = unpriced > 0 ? `${formatTokens(unpriced)} tokens unpriced` : undefined;
	return (
		<span title={title}>
			{text}
			{unpriced > 0 && <span class="u-cost-sub">{n.cost.usd === null ? "unpriced" : `+${formatTokens(unpriced)} unpriced`}</span>}
		</span>
	);
}

function NodeRows(props: {
	node: UsageGroupNode;
	depth: number;
	path: string[];
	groupBy: GroupBy;
	grandTotal: number;
	isOpen: (path: string[], depth: number) => boolean;
	onToggle: (path: string[], depth: number) => void;
}): JSX.Element {
	const { node, depth, path, groupBy, grandTotal, isOpen, onToggle } = props;
	const pathKey = [...path, node.key];
	const hasChildren = node.children.length > 0;
	const open = hasChildren && isOpen(pathKey, depth);
	const share = grandTotal > 0 ? (totalTokens(node) / grandTotal) * 100 : 0;
	// depth 1 rows are always "provider/model" keys in both modes.
	const display = depth === 1 ? modelPart(node.key) : node.key;
	const dimmed = display === "(all models)" || display === "(unknown)";

	return (
		<Fragment key={pathKey.join("›")}>
			<tr class={depth === 0 ? "u-l0" : ""}>
				<td class="u-name">
					<span class="u-name-in" style={{ paddingLeft: `${depth * 18}px` }}>
						{hasChildren ? (
							<button
								type="button"
								class={open ? "u-chev on" : "u-chev"}
								aria-label={open ? "collapse" : "expand"}
								onClick={() => onToggle(pathKey, depth)}
							>
								<Icon name="chevronRight" size={12} />
							</button>
						) : (
							<span class="u-chev u-chev-sp" />
						)}
						{depth === 0 && groupBy === "provider" && <ProviderLogo id={node.key} size={20} />}
						{depth === 1 && node.key.includes("/") && <ProviderLogo id={providerOf(node.key)} size={14} />}
						<span class={dimmed ? "mono u-dim u-trunc" : depth === 0 && groupBy === "provider" ? "u-pname" : "mono u-trunc"} title={node.key}>
							{display}
						</span>
					</span>
				</td>
				<td class="num" title={node.failures > 0 ? `${formatCount(node.failures)} failed` : undefined}>
					{formatCount(node.requests)}
				</td>
				<td class="num" title={inputTitle(node)}>{formatTokens(node.input.total)}</td>
				<td class="num" title={outputTitle(node)}>{formatTokens(node.output.total)}</td>
				<td class="num u-tok">{formatTokens(totalTokens(node))}</td>
				<td class="num u-cost">{costCell(node)}</td>
				<td class="u-share-td">
					<div class="u-share">
						<span class="u-share-bar"><i style={{ width: `${Math.min(100, share)}%` }} /></span>
						<span class="u-share-pct">{share >= 0.05 ? `${share < 10 ? share.toFixed(1) : Math.round(share)}%` : ""}</span>
					</div>
				</td>
			</tr>
			{open &&
				node.children.map((c) => (
					<NodeRows
						key={JSON.stringify([...pathKey, c.key])}
						node={c}
						depth={depth + 1}
						path={pathKey}
						groupBy={groupBy}
						grandTotal={grandTotal}
						isOpen={isOpen}
						onToggle={onToggle}
					/>
				))}
		</Fragment>
	);
}

function Breakdown(props: {
	report: UsageReport;
	groupBy: GroupBy;
	onGroupBy: (g: GroupBy) => void;
	sort: UsageSort;
	dir: UsageDir;
	onSort: (col: UsageSort) => void;
}): JSX.Element {
	const { report, groupBy, onGroupBy, sort, dir, onSort } = props;
	const roots = useMemo(() => {
		if (groupBy === "provider") return report.groups;
		return regroupByAccount(report.groups).sort((a, b) => compareUsageNodes(a, b, sort, dir));
	}, [report, groupBy, sort, dir]);

	const [openMap, setOpenMap] = useState<ReadonlyMap<string, boolean>>(new Map());
	// Provider mode opens provider+model rows; account mode opens accounts.
	const defaultDepth = groupBy === "provider" ? 2 : 1;
	const isOpen = (path: string[], depth: number) => openMap.get(JSON.stringify(path)) ?? depth < defaultDepth;
	const onToggle = (path: string[], depth: number) => {
		const k = JSON.stringify(path);
		setOpenMap((m) => {
			const next = new Map(m);
			next.set(k, !(m.get(k) ?? depth < defaultDepth));
			return next;
		});
	};

	return (
		<Card>
			<CardHeader
				title="Breakdown"
				sub={groupBy === "provider" ? "provider → model → account" : "account → model"}
				right={<Seg options={GROUPS} value={groupBy} onChange={onGroupBy} />}
			/>
			<div class="tbl-wrap">
				<table class="tbl u-tbl">
					<thead>
						<tr>
							<SortHeader label="Name" column="name" active={sort} dir={dir} onSort={onSort} />
							<SortHeader label="Requests" column="requests" active={sort} dir={dir} onSort={onSort} align="right" />
							<th class="num">Input</th>
							<th class="num">Output</th>
							<SortHeader label="Tokens" column="tokens" active={sort} dir={dir} onSort={onSort} align="right" />
							<SortHeader label="Est. cost" column="cost" active={sort} dir={dir} onSort={onSort} align="right" />
							<th class="num">Share</th>
						</tr>
					</thead>
					<tbody>
						{roots.map((n) => (
							<NodeRows
								key={JSON.stringify([n.key])}
								node={n}
								depth={0}
								path={[]}
								groupBy={groupBy}
								grandTotal={totalTokens(report.totals)}
								isOpen={isOpen}
								onToggle={onToggle}
							/>
						))}
					</tbody>
				</table>
			</div>
		</Card>
	);
}

// ---- screen ----

export function UsageScreen(): JSX.Element {
	const [range, setRange] = useState<UsageRange>("today");
	const [groupBy, setGroupBy] = useState<GroupBy>("provider");
	const [sort, setSort] = useState<UsageSort>("tokens");
	const [dir, setDir] = useState<UsageDir>("desc");
	const [report, setReport] = useState<UsageReport | null>(null);
	const [pricing, setPricing] = useState<PricingResponse | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [refreshNote, setRefreshNote] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [nonce, setNonce] = useState(0);

	useEffect(() => {
		const ac = new AbortController();
		getUsage(range, ac.signal, { sort, dir })
			.then((r) => { setReport(r); setError(null); })
			.catch((e) => { if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "failed to load usage"); });
		return () => ac.abort();
	}, [range, sort, dir, nonce]);

	useEffect(() => {
		const ac = new AbortController();
		getPricing(ac.signal).then(setPricing).catch(() => { /* pricing is optional context */ });
		return () => ac.abort();
	}, []);

	const onSort = (col: UsageSort) => {
		if (col === sort) setDir((d) => (d === "asc" ? "desc" : "asc"));
		else {
			setSort(col);
			setDir(col === "name" ? "asc" : "desc");
		}
	};

	const onRefreshPrices = async () => {
		setRefreshing(true);
		setRefreshNote(null);
		try {
			const res = await refreshPricing();
			setRefreshNote(
				`Prices refreshed — ${formatCount(res.checked)} models checked, ${formatCount(res.priced)} priced` +
					(res.unpriced > 0 ? `, ${formatCount(res.unpriced)} still unpriced` : "") +
					(res.keptManual > 0 ? `, ${formatCount(res.keptManual)} manual overrides kept` : "") +
					".",
			);
			setNonce((n) => n + 1);
			void getPricing().then(setPricing).catch(() => {});
		} catch (e) {
			setRefreshNote(e instanceof Error ? e.message : "price refresh failed");
		} finally {
			setRefreshing(false);
		}
	};

	const totals = report?.totals ?? null;
	const honestNotes: string[] = [];
	if (totals !== null) {
		if (totals.inconsistentRequests > 0) honestNotes.push(`${formatCount(totals.inconsistentRequests)} request${totals.inconsistentRequests === 1 ? "" : "s"} with inconsistent token totals`);
		if (totals.unknownUsageRequests > 0) honestNotes.push(`${formatCount(totals.unknownUsageRequests)} request${totals.unknownUsageRequests === 1 ? "" : "s"} with unknown usage`);
		if (totals.unclassified > 0) honestNotes.push(`${formatTokens(totals.unclassified)} unclassified tokens`);
	}
	const noData = report !== null && totals !== null && totals.requests === 0 && report.groups.length === 0;
	const priceStamp = pricing !== null && pricing.snapshot.fetchedAt !== "" ? pricing.snapshot.fetchedAt.slice(0, 10) : null;

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Usage</h1>
					<p class="page-sub">
						{report !== null
							? `${RANGE_TEXT[report.range]}${report.fromDay !== null ? ` · ${report.fromDay}${report.toDay !== null && report.toDay !== report.fromDay ? ` → ${report.toDay}` : ""}` : ""}`
							: "Token and request accounting"}
					</p>
				</div>
				<div class="u-head-actions">
					<Seg options={RANGES} value={range} onChange={setRange} />
					<Btn variant="ghost" size="sm" onClick={() => void onRefreshPrices()} disabled={refreshing} title="Re-fetch the models.dev price snapshot">
						<Icon name="refresh" size={12} /> {refreshing ? "Refreshing…" : "Refresh prices"}
					</Btn>
				</div>
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{refreshNote !== null && <div class="note"><Icon name="check" size={14} /> {refreshNote}</div>}
			{honestNotes.length > 0 && (
				<div class="note">
					<Icon name="alert" size={14} />
					<span>Imported history is counted as recorded: {honestNotes.join(" · ")}. These are not estimated or zeroed.</span>
				</div>
			)}

			{totals !== null && (
				<div class="u-summary">
					<span class="u-stat">
						<span class="u-k">requests</span> <span class="u-v">{formatCount(totals.requests)}</span>
						{totals.failures > 0 && <span class="u-v u-bad"> · {formatCount(totals.failures)} failed</span>}
					</span>
					<span class="u-stat">
						<span class="u-k">in</span> <span class="u-v">{formatTokens(totals.input.total)}</span>
						<span class="u-dim"> ({formatTokens(totals.input.uncached)} uncached · {formatTokens(totals.input.cacheRead)} cached · {formatTokens(totals.input.cacheWrite)} written)</span>
					</span>
					<span class="u-stat">
						<span class="u-k">out</span> <span class="u-v">{formatTokens(totals.output.total)}</span>
						<span class="u-dim"> ({formatTokens(totals.output.nonReasoning)} · {formatTokens(totals.output.reasoning)} reasoning)</span>
					</span>
					<span class="u-stat">
						<span class="u-k">est.</span> <span class="u-v">{totals.cost.usd === null ? UNKNOWN : formatCost(totals.cost.usd)}</span>
						{totals.cost.unpricedTokens > 0 && <span class="u-dim"> ({formatTokens(totals.cost.unpricedTokens)} unpriced)</span>}
					</span>
					<span class="u-stat">
						<span class="u-k">speed</span> <span class="u-v">{formatTps(totals.tokensPerSecond)} tok/s</span>
					</span>
					<span class="u-stat">
						<span class="u-k">ttft</span> <span class="u-v">{totals.meanTtftMs === null ? UNKNOWN : formatDuration(totals.meanTtftMs)}</span>
					</span>
					{priceStamp !== null && (
						<span class="u-stat u-dim">
							prices {pricing?.snapshot.source ?? "snapshot"} · {priceStamp}
						</span>
					)}
				</div>
			)}

			{report === null && error === null && <Empty title="Loading…" />}
			{report !== null && noData && (
				<Card>
					<Empty icon="usage" title={`No usage ${RANGE_TEXT[report.range]}`} sub="Recorded calls and imported history appear here once they exist." />
				</Card>
			)}
			{report !== null && !noData && report.series.length > 0 && <TokenChart report={report} />}
			{report !== null && !noData && (
				<Breakdown
					key={groupBy}
					report={report}
					groupBy={groupBy}
					onGroupBy={setGroupBy}
					sort={sort}
					dir={dir}
					onSort={onSort}
				/>
			)}
		</div>
	);
}
