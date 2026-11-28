import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { UsageBucket, UsageReport } from "../api/types.ts";
import { Card, CardHeader, SegmentedControl } from "../components.tsx";
import {
	barPath,
	bucketLabel,
	chartColumns,
	chartLayout,
	columnSegments,
	formatAxis,
	formatMetric,
	labelEvery,
	METRIC_PARTS,
	PART_LABEL,
	type ChartColumn,
	type UsageMetric,
} from "./usage-chart.ts";

const METRICS = [
	{ value: "requests", label: "Requests" },
	{ value: "tokens", label: "Tokens" },
] as const;

const HEIGHT = 232;
const GUTTER = 44;
const AXIS_H = 24;
const LABEL_W = 58;

function useWidth(fallback: number): [preact.RefObject<HTMLDivElement>, number] {
	const ref = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(fallback);
	useLayoutEffect(() => {
		const el = ref.current;
		if (el === null) return;
		setWidth(el.clientWidth || fallback);
		const ro = new ResizeObserver((entries) => {
			const w = entries[0]?.contentRect.width;
			if (w !== undefined && w > 0) setWidth(w);
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, [fallback]);
	return [ref, width];
}

function Tooltip(props: { col: ChartColumn; metric: UsageMetric; bucket: UsageBucket; x: number; width: number }): JSX.Element {
	const { col, metric, bucket } = props;
	const flip = props.x > props.width - 180;
	return (
		<div class={`u-tip${flip ? " flip" : ""}`} style={{ left: `${props.x}px` }} role="presentation">
			<div class="u-tip-when">{bucketLabel(col.at, bucket, true)}</div>
			<div class="u-tip-total">
				<b>{formatMetric(metric, col.total)}</b> {metric === "requests" ? (col.total === 1 ? "request" : "requests") : "tokens"}
			</div>
			{col.parts.map((p) => (
				<div class="u-tip-row" key={p.key}>
					<i class={`u-key u-key-${p.key}`} />
					<b>{formatMetric(metric, p.value)}</b>
					<span>{PART_LABEL[p.key]}</span>
				</div>
			))}
		</div>
	);
}

// Columns over time for requests or tokens, stacked by part, with a
// crosshair-free per-column hover and keyboard readout.
export function UsageHero(props: { report: UsageReport; stale: boolean }): JSX.Element {
	const { report } = props;
	const [metric, setMetric] = useState<UsageMetric>("requests");
	const [active, setActive] = useState<number | null>(null);
	const [ref, width] = useWidth(720);

	const columns = useMemo(() => chartColumns(report.series, metric), [report.series, metric]);
	const layout = useMemo(() => chartLayout(columns, width, HEIGHT, GUTTER, AXIS_H), [columns, width]);
	const every = labelEvery(columns.length, Math.floor(layout.plotW / LABEL_W));
	const total = columns.reduce((n, c) => n + c.total, 0);

	useEffect(() => setActive(null), [report, metric]);

	const y = (v: number) => layout.plotY + layout.plotH - (layout.top > 0 ? (v / layout.top) * layout.plotH : 0);
	const cx = (i: number) => layout.plotX + layout.band * (i + 0.5);
	const activeCol = active === null ? undefined : columns[active];

	const onKey = (e: KeyboardEvent) => {
		if (columns.length === 0) return;
		if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
			e.preventDefault();
			const dir = e.key === "ArrowRight" ? 1 : -1;
			setActive((a) => Math.min(columns.length - 1, Math.max(0, (a ?? (dir > 0 ? -1 : columns.length)) + dir)));
		} else if (e.key === "Home" || e.key === "End") {
			e.preventDefault();
			setActive(e.key === "Home" ? 0 : columns.length - 1);
		} else if (e.key === "Escape") setActive(null);
	};

	return (
		<Card class={`u-hero${props.stale ? " stale" : ""}`}>
			<CardHeader
				title={metric === "requests" ? "Requests" : "Tokens"}
				sub={`${formatMetric(metric, total)} ${metric === "requests" ? "requests" : "tokens"} · per ${report.bucket}`}
				right={<SegmentedControl label="Chart metric" options={METRICS} value={metric} onChange={setMetric} />}
			/>
			<div
				class="u-plot"
				ref={ref}
				tabindex={0}
				role="group"
				aria-label={`${metric === "requests" ? "Requests" : "Tokens"} per ${report.bucket}. Use the arrow keys to read each ${report.bucket}.`}
				onKeyDown={onKey}
				onPointerLeave={() => setActive(null)}
				onBlur={() => setActive(null)}
			>
				<svg width={width} height={HEIGHT} aria-hidden="true">
					{layout.ticks.map((t) => (
						<g key={t}>
							<line class="u-grid" x1={layout.plotX} x2={width} y1={Math.round(y(t)) + 0.5} y2={Math.round(y(t)) + 0.5} />
							<text class="u-axis" x={layout.plotX - 8} y={y(t)} dy="0.32em" text-anchor="end">
								{formatAxis(t)}
							</text>
						</g>
					))}
					{columns.map((col, i) => {
						const x = cx(i) - layout.barW / 2;
						const dim = active !== null && active !== i;
						return (
							<g key={col.at} class={dim ? "u-col dim" : "u-col"}>
								{columnSegments(col, layout).map((s) => (
									<path key={s.key} class={`u-bar u-bar-${s.key}`} d={barPath(x, s.y, layout.barW, s.h, s.rounded)} />
								))}
								{i % every === 0 && (
									<text class="u-axis" x={cx(i)} y={HEIGHT - 6} text-anchor="middle">
										{bucketLabel(col.at, report.bucket)}
									</text>
								)}
								<rect
									class="u-hit"
									x={layout.plotX + layout.band * i}
									y={0}
									width={layout.band}
									height={layout.plotY + layout.plotH}
									onPointerEnter={() => setActive(i)}
								/>
							</g>
						);
					})}
				</svg>
				{activeCol !== undefined && active !== null && (
					<Tooltip
						col={activeCol}
						metric={metric}
						bucket={report.bucket}
						x={cx(active)}
						width={width}
					/>
				)}
			</div>
			<div class="u-legend">
				{METRIC_PARTS[metric].map((k) => (
					<span key={k}>
						<i class={`u-swatch u-key-${k}`} />
						{PART_LABEL[k]}
					</span>
				))}
			</div>
			<table class="u-sr">
				<caption>{metric === "requests" ? "Requests" : "Tokens"} per {report.bucket}</caption>
				<thead>
					<tr>
						<th>{report.bucket === "hour" ? "Hour" : "Day"}</th>
						{METRIC_PARTS[metric].map((k) => <th key={k}>{PART_LABEL[k]}</th>)}
					</tr>
				</thead>
				<tbody>
					{columns.map((c) => (
						<tr key={c.at}>
							<td>{bucketLabel(c.at, report.bucket, true)}</td>
							{c.parts.map((p) => <td key={p.key}>{formatMetric(metric, p.value)}</td>)}
						</tr>
					))}
				</tbody>
			</table>
		</Card>
	);
}
