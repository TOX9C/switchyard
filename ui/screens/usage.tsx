import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getUsage } from "../api/usage.ts";
import { getPricing, refreshPricing, type PricingResponse } from "../api/pricing.ts";
import type { UsageDir, UsageRange, UsageReport, UsageSort } from "../api/types.ts";
import { Button, Card, EmptyState, Icon, Page, PopoverChip, SegmentedControl, Skeleton, toast } from "../components.tsx";
import { formatCount, formatDuration, formatTokens, formatTps, UNKNOWN } from "../format.ts";
import { Banner } from "./usage-banner.tsx";
import { UsageHero } from "./usage-hero.tsx";
import { UsageList, type GroupBy } from "./usage-list.tsx";
import { formatCost } from "./usage-tree.ts";

const RANGES: readonly { value: UsageRange; label: string }[] = [
	{ value: "today", label: "Today" },
	{ value: "24h", label: "24h" },
	{ value: "7d", label: "7d" },
	{ value: "30d", label: "30d" },
	{ value: "all", label: "All" },
];

const RANGE_TEXT: Record<UsageRange, string> = {
	today: "today",
	"24h": "in the last 24 hours",
	"7d": "in the last 7 days",
	"30d": "in the last 30 days",
	all: "in recorded history",
};

function plural(n: number, word: string): string {
	return `${formatCount(n)} ${word}${n === 1 ? "" : "s"}`;
}

function rangeSubtitle(report: UsageReport): string {
	const head = `${plural(report.totals.requests, "request")} ${RANGE_TEXT[report.range]}`;
	if (report.fromDay === null) return head;
	const span = report.toDay !== null && report.toDay !== report.fromDay ? `${report.fromDay} to ${report.toDay}` : report.fromDay;
	return `${head} · ${span}`;
}

function Stat(props: { label: string; value: string; detail?: JSX.Element | string | null; tone?: "bad" }): JSX.Element {
	return (
		<div class="u-stat">
			<span class="u-stat-k">{props.label}</span>
			<span class="u-stat-v">{props.value}</span>
			{props.detail !== undefined && props.detail !== null && <span class={`u-stat-d${props.tone === "bad" ? " bad" : ""}`}>{props.detail}</span>}
		</div>
	);
}

function StatRow(props: { report: UsageReport; pricing: PricingResponse | null }): JSX.Element {
	const t = props.report.totals;
	const stamp = props.pricing !== null && props.pricing.snapshot.fetchedAt !== "" ? props.pricing.snapshot.fetchedAt.slice(0, 10) : null;
	const costDetail = [
		t.cost.unpricedTokens > 0 ? `${formatTokens(t.cost.unpricedTokens)} unpriced` : null,
		stamp !== null ? `prices ${stamp}` : null,
	]
		.filter((s) => s !== null)
		.join(" · ");
	return (
		<Card class="u-stats">
			<Stat label="Requests" value={formatCount(t.requests)} detail={t.failures > 0 ? `${formatCount(t.failures)} failed` : null} tone={t.failures > 0 ? "bad" : undefined} />
			<Stat
				label="Input tokens"
				value={formatTokens(t.input.total)}
				detail={`${formatTokens(t.input.cacheRead)} cached · ${formatTokens(t.input.uncached)} uncached · ${formatTokens(t.input.cacheWrite)} written`}
			/>
			<Stat label="Output tokens" value={formatTokens(t.output.total)} detail={`${formatTokens(t.output.reasoning)} reasoning`} />
			<Stat label="Estimated cost" value={t.cost.usd === null ? UNKNOWN : formatCost(t.cost.usd)} detail={costDetail === "" ? null : costDetail} />
			<Stat label="Speed" value={`${formatTps(t.tokensPerSecond)}`} detail="tokens per second" />
			<Stat label="Time to first token" value={formatDuration(t.meanTtftMs)} detail="mean" />
		</Card>
	);
}

function LoadingState(): JSX.Element {
	return (
		<>
			<Card class="u-stats">
				{Array.from({ length: 6 }, (_, i) => (
					<div class="u-stat" key={i}>
						<Skeleton rows={2} height={12} />
					</div>
				))}
			</Card>
			<Card>
				<Skeleton height={232} />
			</Card>
			<Card>
				<Skeleton rows={6} height={16} />
			</Card>
		</>
	);
}

function honestNotes(report: UsageReport): string[] {
	const t = report.totals;
	const notes: string[] = [];
	if (t.inconsistentRequests > 0) notes.push(`${plural(t.inconsistentRequests, "request")} with inconsistent token totals`);
	if (t.unknownUsageRequests > 0) notes.push(`${plural(t.unknownUsageRequests, "request")} with unknown usage`);
	if (t.unclassified > 0) notes.push(`${formatTokens(t.unclassified)} unclassified tokens`);
	return notes;
}

function NotesChip(props: { report: UsageReport }): JSX.Element | null {
	const t = props.report.totals;
	const notes = honestNotes(props.report);
	const rejections = props.report.routingRejections ?? 0;
	if (notes.length === 0 && rejections === 0) return null;
	const chip =
		notes.length === 0
			? plural(rejections, "routing rejection")
			: notes.length === 1 && t.unknownUsageRequests > 0
				? `${formatCount(t.unknownUsageRequests)} without usage`
				: "Imported history";
	return (
		<PopoverChip label="Usage notes" chip={<><Icon name="info" size={12} />{chip}</>}>
			{notes.length > 0 && <span>Imported history is counted as recorded, not estimated: {notes.join(" · ")}.</span>}
			{rejections > 0 && <span>{plural(rejections, "routing rejection")} before an account was selected. Not included in account usage.</span>}
		</PopoverChip>
	);
}

export function UsageScreen(): JSX.Element {
	const [range, setRange] = useState<UsageRange>("today");
	const [groupBy, setGroupBy] = useState<GroupBy>("provider");
	const [sort, setSort] = useState<UsageSort>("tokens");
	const [dir, setDir] = useState<UsageDir>("desc");
	const [report, setReport] = useState<UsageReport | null>(null);
	const [loading, setLoading] = useState(true);
	const [pricing, setPricing] = useState<PricingResponse | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [nonce, setNonce] = useState(0);

	useEffect(() => {
		const ac = new AbortController();
		setLoading(true);
		getUsage(range, ac.signal, { sort, dir })
			.then((r) => {
				setReport(r);
				setError(null);
				setLoading(false);
			})
			.catch((e: unknown) => {
				if (ac.signal.aborted) return;
				setError(e instanceof Error ? e.message : "Could not load usage");
				setLoading(false);
			});
		return () => ac.abort();
	}, [range, sort, dir, nonce]);

	useEffect(() => {
		const ac = new AbortController();
		getPricing(ac.signal)
			.then(setPricing)
			.catch(() => {
				// Pricing only adds the snapshot date; the screen works without it.
			});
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
		try {
			const res = await refreshPricing();
			toast(
				`Prices refreshed: ${formatCount(res.priced)} of ${formatCount(res.checked)} models priced` +
					(res.unpriced > 0 ? `, ${formatCount(res.unpriced)} unpriced` : "") +
					(res.keptManual > 0 ? `, ${formatCount(res.keptManual)} manual kept` : ""),
			);
			setNonce((n) => n + 1);
			void getPricing().then(setPricing).catch(() => undefined);
		} catch (e) {
			toast(e instanceof Error ? `Price refresh failed: ${e.message}` : "Price refresh failed", "bad");
		} finally {
			setRefreshing(false);
		}
	};

	const rejections = report?.routingRejections ?? 0;
	const noData = report !== null && report.totals.requests === 0 && report.groups.length === 0 && rejections === 0;
	const stale = loading && report !== null;

	return (
		<Page
			title="Usage"
			subtitle={report !== null ? rangeSubtitle(report) : undefined}
			accessory={report !== null && <NotesChip report={report} />}
			actions={
				<>
					<SegmentedControl label="Range" options={RANGES} value={range} onChange={setRange} />
					<Button variant="secondary" size="sm" onClick={() => void onRefreshPrices()} disabled={refreshing} title="Refresh prices from the models.dev snapshot">
						<Icon name="refresh" size={12} /> <span class="u-btn-label">{refreshing ? "Refreshing…" : "Refresh prices"}</span>
					</Button>
				</>
			}
		>
			{error !== null && (
				<Banner tone="bad" action={<Button size="sm" onClick={() => setNonce((n) => n + 1)}>Retry</Button>}>
					Couldn't load usage. {error}
				</Banner>
			)}

			{report === null && error === null && <LoadingState />}
			{report !== null && noData && (
				<Card>
					<EmptyState
						icon="usage"
						title={`No usage ${RANGE_TEXT[report.range]}`}
						sub="Recorded calls and imported history show up here."
						action={
							report.range !== "all" ? (
								<Button onClick={() => setRange("all")}>Show all history</Button>
							) : (
								<Button onClick={() => (window.location.hash = "#/logs")}>Open Logs</Button>
							)
						}
					/>
				</Card>
			)}
			{report !== null && !noData && (
				<>
					<StatRow report={report} pricing={pricing} />
					{report.series.length > 0 && <UsageHero report={report} stale={stale} />}
					<UsageList
						key={groupBy}
						report={report}
						groupBy={groupBy}
						onGroupBy={setGroupBy}
						sort={sort}
						dir={dir}
						onSort={onSort}
						stale={stale}
					/>
				</>
			)}
		</Page>
	);
}
