import { useEffect, useState } from "preact/hooks";
import { apiGet } from "../api.ts";
import { ErrorNote } from "../components.tsx";
import { formatTokens } from "../format.ts";
import type { UsageRow, UsageTotals } from "../types.ts";

type Range = "today" | "month" | "all";
const RANGES: Range[] = ["today", "month", "all"];
const RANGE_LABEL: Record<Range, string> = {
	today: "Today",
	month: "This month",
	all: "All time",
};
const BREAKDOWNS = [
	["provider", "By provider"],
	["model", "By model"],
	["connection", "By connection"],
	["clientProtocol", "By protocol"],
] as const;

type UsageResponse = { range: unknown; totals: UsageTotals; rows?: UsageRow[] };

export function Usage() {
	const [totals, setTotals] = useState<Partial<Record<Range, UsageTotals>>>({});
	const [rows, setRows] = useState<Record<string, Record<Range, UsageRow[]>>>({});
	const [error, setError] = useState<unknown>(null);

	useEffect(() => {
		let cancelled = false;
		const jobs: Promise<void>[] = [];
		for (const range of RANGES) {
			jobs.push(
				apiGet<UsageResponse>(`/api/usage?range=${range}`).then((r) => {
					if (cancelled) return;
					setTotals((t) => ({ ...t, [range]: r.totals }));
				}),
			);
			for (const [by] of BREAKDOWNS) {
				jobs.push(
					apiGet<UsageResponse>(`/api/usage?range=${range}&by=${by}`).then((r) => {
						if (cancelled) return;
						setRows((prev) => ({
							...prev,
							[by]: { ...(prev[by] ?? {}), [range]: r.rows ?? [] },
						}));
					}),
				);
			}
		}
		Promise.all(jobs).catch((e) => {
			if (!cancelled) setError(e);
		});
		return () => {
			cancelled = true;
		};
	}, []);

	const totalTokens = (t: UsageTotals | undefined) =>
		t === undefined ? "…" : formatTokens(t.inputTokens + t.outputTokens);

	return (
		<div>
			<h1>Usage</h1>
			<ErrorNote error={error} />
			<table class="tbl tbl-fixed">
				<thead>
					<tr>
						<th />
						{RANGES.map((r) => (
							<th key={r} class="num">
								{RANGE_LABEL[r]}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					<Tr label="Total tokens" cells={RANGES.map((r) => totalTokens(totals?.[r]))} />
					<Tr
						label="Input"
						cells={RANGES.map((r) =>
							totals?.[r] === undefined ? "…" : formatTokens(totals[r].inputTokens),
						)}
					/>
					<Tr
						label="Output"
						cells={RANGES.map((r) =>
							totals?.[r] === undefined ? "…" : formatTokens(totals[r].outputTokens),
						)}
					/>
					<Tr
						label="Requests"
						cells={RANGES.map((r) =>
							totals?.[r] === undefined
								? "…"
								: totals[r].requests.toLocaleString(),
						)}
					/>
					<Tr
						label="Unknown usage"
						cells={RANGES.map((r) =>
							totals?.[r] === undefined
								? "…"
								: totals[r].unknownTokenRequests.toLocaleString(),
						)}
					/>
				</tbody>
			</table>

			{BREAKDOWNS.map(([by, title]) => (
				<div key={by}>
					<h2>{title}</h2>
					<BreakdownTable by={by} rows={rows[by] ?? {}} />
				</div>
			))}
		</div>
	);
}

function Tr(props: { label: string; cells: string[] }) {
	return (
		<tr>
			<td data-label="" class="muted">
				{props.label}
			</td>
			{props.cells.map((c, i) => (
				<td key={i} class="num" data-label={RANGE_LABEL[RANGES[i]]}>
					{c}
				</td>
			))}
		</tr>
	);
}

function BreakdownTable(props: {
	by: string;
	rows: Record<Range, UsageRow[]>;
}) {
	const { rows } = props;
	const allLoaded = RANGES.every((r) => rows[r] !== undefined);
	if (!allLoaded) return <div class="empty">Loading…</div>;
	// Union of keys across ranges, keeping server order within each range.
	const keys: string[] = [];
	const seen = new Set<string>();
	for (const r of RANGES) {
		for (const row of rows[r]) {
			if (!seen.has(row.key)) {
				seen.add(row.key);
				keys.push(row.key);
			}
		}
	}
	const labelOf = (key: string) =>
		rows.all.find((r) => r.key === key)?.label ??
		rows.today.find((r) => r.key === key)?.label ??
		key;
	const find = (range: Range, key: string) => rows[range].find((r) => r.key === key);
	if (keys.length === 0) return <div class="empty">No usage recorded.</div>;
	return (
		<table class="tbl tbl-fixed">
			<thead>
				<tr>
					<th>Name</th>
					{RANGES.map((r) => (
						<th key={r} class="num">
							{RANGE_LABEL[r]}
						</th>
					))}
				</tr>
			</thead>
			<tbody>
				{keys.map((k) => (
					<tr key={k}>
						<td data-label="Name" class="mono-inline">
							{labelOf(k)}
						</td>
						{RANGES.map((r) => {
							const row = find(r, k);
							return (
								<td key={r} class="num" data-label={RANGE_LABEL[r]}>
									{row === undefined
										? "—"
										: formatTokens(row.inputTokens + row.outputTokens)}
								</td>
							);
						})}
					</tr>
				))}
			</tbody>
		</table>
	);
}
