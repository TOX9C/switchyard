import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getUsage } from "../api/usage.ts";
import type { UsageAggregate, UsageGroupNode, UsageRange, UsageReport } from "../api/types.ts";
import { Card, CardHeader, Empty, Icon, ProviderLogo, Seg } from "../components.tsx";
import { formatCount, formatDuration, formatTokens, formatTps, UNKNOWN } from "../format.ts";

const RANGES: { value: UsageRange; label: string }[] = [
	{ value: "today", label: "Today" },
	{ value: "24h", label: "24 hours" },
	{ value: "7d", label: "7 days" },
	{ value: "30d", label: "30 days" },
	{ value: "all", label: "All time" },
];

const RANGE_LABELS: Record<UsageRange, string> = {
	today: "Today",
	"24h": "Last 24 hours",
	"7d": "Last 7 days",
	"30d": "Last 30 days",
	all: "All recorded history, including imported calls",
};

function successRate(a: UsageAggregate): string {
	if (a.requests === 0) return UNKNOWN;
	return `${(((a.requests - a.failures) / a.requests) * 100).toFixed(1)}%`;
}

function inOut(a: UsageAggregate): string {
	return `${formatTokens(a.input.total)} in · ${formatTokens(a.output.total)} out`;
}

function Tile(props: { k: string; v: string; s?: string }): JSX.Element {
	return (
		<div class="tile">
			<div class="tile-k">{props.k}</div>
			<div class="tile-v">{props.v}</div>
			{props.s !== undefined && <div class="tile-s">{props.s}</div>}
		</div>
	);
}

function GroupTable(props: { title: string; sub: string; groups: UsageGroupNode[]; renderName: (key: string) => JSX.Element }): JSX.Element {
	return (
		<Card>
			<CardHeader title={props.title} sub={props.sub} />
			{props.groups.length === 0 ? (
				<Empty icon="inbox" title="No usage" />
			) : (
				<div class="tbl-wrap">
					<table class="tbl">
						<thead>
							<tr>
								<th>Name</th>
								<th class="num">Requests</th>
								<th class="num">Failed</th>
								<th class="num">Tokens in</th>
								<th class="num">Tokens out</th>
								<th class="num">Cache read</th>
								<th class="num">Cache write</th>
								<th class="num">Reasoning</th>
								<th class="num">TPS</th>
								<th class="num">Mean TTFT</th>
								<th class="num">Mean latency</th>
							</tr>
						</thead>
						<tbody>
							{props.groups.map((g) => (
								<tr key={g.key}>
									<td>{props.renderName(g.key)}</td>
									<td class="num">{formatCount(g.requests)}</td>
									<td class="num">{g.failures > 0 ? <span style={{ color: "var(--bad)" }}>{formatCount(g.failures)}</span> : "0"}</td>
									<td class="num" title={`uncached ${formatTokens(g.input.uncached)}`}>{formatTokens(g.input.total)}</td>
									<td class="num" title={`non-reasoning ${formatTokens(g.output.nonReasoning)}`}>{formatTokens(g.output.total)}</td>
									<td class="num">{formatTokens(g.input.cacheRead)}</td>
									<td class="num">{formatTokens(g.input.cacheWrite)}</td>
									<td class="num">{formatTokens(g.output.reasoning)}</td>
									<td class="num">{formatTps(g.tokensPerSecond)}</td>
									<td class="num">{g.meanTtftMs === null ? UNKNOWN : formatDuration(g.meanTtftMs)}</td>
									<td class="num">{g.meanLatencyMs === null ? UNKNOWN : formatDuration(g.meanLatencyMs)}</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
		</Card>
	);
}

export function UsageScreen(): JSX.Element {
	const [range, setRange] = useState<UsageRange>("today");
	const [report, setReport] = useState<UsageReport | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);

	useEffect(() => {
		const ac = new AbortController();
		setLoading(true);
		getUsage(range, ac.signal)
			.then((r) => { setReport(r); setError(null); })
			.catch((e) => { if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "failed to load usage"); })
			.finally(() => { if (!ac.signal.aborted) setLoading(false); });
		return () => ac.abort();
	}, [range]);

	const totals = report?.totals ?? null;
	// The report nests provider -> model -> account; the interim screen keeps
	// the old three flat tables until the redesign lands.
	const providers = report?.groups ?? [];
	const models = providers.flatMap((p) => p.children);
	const accounts = providers.flatMap((p) => p.children.flatMap((m) => m.children));
	const honestNotes: string[] = [];
	if (totals !== null) {
		if (totals.inconsistentRequests > 0) honestNotes.push(`${formatCount(totals.inconsistentRequests)} request${totals.inconsistentRequests === 1 ? "" : "s"} with inconsistent token totals`);
		if (totals.unknownUsageRequests > 0) honestNotes.push(`${formatCount(totals.unknownUsageRequests)} request${totals.unknownUsageRequests === 1 ? "" : "s"} with unknown usage`);
		if (totals.unclassified > 0) honestNotes.push(`${formatTokens(totals.unclassified)} unclassified tokens`);
	}

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Usage</h1>
					<p class="page-sub">
						{report !== null
							? `${RANGE_LABELS[report.range]}${report.fromDay !== null ? ` · ${report.fromDay}${report.toDay !== null && report.toDay !== report.fromDay ? ` → ${report.toDay}` : ""}` : ""}`
							: "Token and request accounting"}
					</p>
				</div>
				<Seg options={RANGES} value={range} onChange={setRange} />
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{honestNotes.length > 0 && (
				<div class="note">
					<Icon name="alert" size={14} />
					<span>
						Imported history is counted as recorded: {honestNotes.join(" · ")}. These are not estimated or zeroed.
					</span>
				</div>
			)}

			<div class="tiles">
				<Tile k="Requests" v={totals === null ? "…" : formatCount(totals.requests)} s={totals !== null && totals.failures > 0 ? `${formatCount(totals.failures)} failed` : "all succeeded"} />
				<Tile k="Tokens" v={totals === null ? "…" : formatTokens(totals.input.total + totals.output.total + totals.unclassified)} s={totals !== null ? inOut(totals) : undefined} />
				<Tile k="Success rate" v={totals === null ? "…" : successRate(totals)} />
				<Tile k="TPS" v={totals === null ? "…" : formatTps(totals.tokensPerSecond)} s="output tokens / stream second" />
				<Tile k="Mean TTFT" v={totals === null ? "…" : totals.meanTtftMs === null ? UNKNOWN : formatDuration(totals.meanTtftMs)} s="first token latency" />
				<Tile k="Mean latency" v={totals === null ? "…" : totals.meanLatencyMs === null ? UNKNOWN : formatDuration(totals.meanLatencyMs)} s="full request time" />
			</div>

			<GroupTable
				title="By provider"
				sub="Requests grouped by upstream provider"
				groups={providers}
				renderName={(key) => <span class="state-cell"><ProviderLogo id={key} size={18} />{key}</span>}
			/>
			<GroupTable
				title="By model"
				sub="Requests grouped by model id"
				groups={models}
				renderName={(key) => <span class="mono">{key}</span>}
			/>
			<GroupTable
				title="By account"
				sub="Requests grouped by account; pseudo-accounts appear as provider--connection ids"
				groups={accounts}
				renderName={(key) => <span class="mono truncate" title={key}>{key}</span>}
			/>
			{loading && report === null && <Empty title="Loading…" />}
		</div>
	);
}
