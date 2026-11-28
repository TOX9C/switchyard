// Pure geometry for the Usage activity chart: stacked columns per time
// bucket, clean y-axis ticks and sparse x labels.
import type { UsageBucket, UsageSeriesPoint } from "../api/types.ts";
import { formatCount, formatTokens } from "../format.ts";

export type UsageMetric = "requests" | "tokens";
export type PartKey = "succeeded" | "failed" | "input" | "output";

export const PART_LABEL: Record<PartKey, string> = {
	succeeded: "Succeeded",
	failed: "Failed",
	input: "Input",
	output: "Output",
};

export const METRIC_PARTS: Record<UsageMetric, readonly PartKey[]> = {
	requests: ["succeeded", "failed"],
	tokens: ["input", "output"],
};

export type ChartPart = { readonly key: PartKey; readonly value: number };
export type ChartColumn = { readonly at: string; readonly total: number; readonly parts: readonly ChartPart[] };

// One column per bucket. Parts stack bottom-up in METRIC_PARTS order.
export function chartColumns(series: readonly UsageSeriesPoint[], metric: UsageMetric): ChartColumn[] {
	return series.map((p) => {
		const parts: ChartPart[] =
			metric === "requests"
				? [
						{ key: "succeeded", value: Math.max(0, p.requests - p.failures) },
						{ key: "failed", value: p.failures },
					]
				: [
						{ key: "input", value: p.inputTokens },
						{ key: "output", value: p.outputTokens },
					];
		return { at: p.at, total: parts.reduce((n, part) => n + part.value, 0), parts };
	});
}

// Ticks from 0 to the first clean step at or above `max`. Steps are 1, 2,
// 2.5 or 5 times a power of ten, aiming at `target` intervals.
export function niceTicks(max: number, target = 4): number[] {
	if (!Number.isFinite(max) || max <= 0) return [0];
	const raw = max / target;
	const pow = 10 ** Math.floor(Math.log10(raw));
	const step = ([1, 2, 2.5, 5, 10].find((m) => m * pow >= raw) ?? 10) * pow;
	const top = Math.ceil(max / step - 1e-9) * step;
	const ticks: number[] = [];
	for (let v = 0; v <= top + step / 2; v += step) ticks.push(Math.round(v * 1e6) / 1e6);
	return ticks;
}

// Axis numbers: in full under 10,000, compact above.
export function formatAxis(v: number): string {
	return v < 10_000 ? formatCount(v) : formatTokens(v);
}

export function formatMetric(metric: UsageMetric, v: number): string {
	return metric === "requests" ? formatCount(v) : formatTokens(v);
}

// "YYYY-MM-DD" or "YYYY-MM-DDTHH:00" (local) to "Nov 28" / "14:00" /
// "Nov 28, 14:00".
export function bucketLabel(at: string, bucket: UsageBucket, full = false): string {
	const [day, time] = at.split("T");
	const [y, m, d] = (day ?? at).split("-").map(Number);
	const date = new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1).toLocaleDateString("en-US", { month: "short", day: "numeric" });
	if (bucket === "hour" && time !== undefined) return full ? `${date}, ${time.slice(0, 5)}` : time.slice(0, 5);
	return date;
}

// Label every n-th column so at most `fit` labels show.
export function labelEvery(count: number, fit: number): number {
	if (count <= 0 || fit <= 0) return 1;
	return Math.max(1, Math.ceil(count / fit));
}

export type ChartLayout = {
	readonly plotX: number;
	readonly plotW: number;
	readonly plotY: number;
	readonly plotH: number;
	readonly band: number;
	readonly barW: number;
	readonly ticks: readonly number[];
	readonly top: number;
};

export const BAR_MAX = 24;

// Columns sit centred in equal bands, capped at BAR_MAX wide.
export function chartLayout(columns: readonly ChartColumn[], width: number, height: number, gutter: number, axisH: number): ChartLayout {
	const ticks = niceTicks(columns.reduce((m, c) => Math.max(m, c.total), 0));
	const plotX = gutter;
	const plotW = Math.max(1, width - gutter);
	const plotY = 6;
	const plotH = Math.max(1, height - plotY - axisH);
	const band = plotW / Math.max(1, columns.length);
	const barW = Math.max(2, Math.min(BAR_MAX, band * 0.68));
	return { plotX, plotW, plotY, plotH, band, barW, ticks, top: ticks.at(-1) ?? 0 };
}

export type Segment = { readonly key: PartKey; readonly y: number; readonly h: number; readonly rounded: boolean };

export const SEGMENT_GAP = 2;

// Stacked segments for one column, bottom-up, separated by a 2px gap. Only
// the topmost visible segment gets the rounded data-end.
export function columnSegments(col: ChartColumn, layout: ChartLayout): Segment[] {
	if (layout.top <= 0 || col.total <= 0) return [];
	const scale = layout.plotH / layout.top;
	const base = layout.plotY + layout.plotH;
	const visible = col.parts.filter((p) => p.value > 0);
	const out: Segment[] = [];
	let cursor = base;
	visible.forEach((p, i) => {
		const gap = i === 0 ? 0 : SEGMENT_GAP;
		const h = Math.max(1, p.value * scale - gap);
		cursor -= gap;
		out.push({ key: p.key, y: cursor - h, h, rounded: i === visible.length - 1 });
		cursor -= h;
	});
	return out;
}

// Rect path with optional 4px rounded top corners (square at the baseline).
export function barPath(x: number, y: number, w: number, h: number, rounded: boolean): string {
	const r = rounded ? Math.min(4, w / 2, h) : 0;
	const b = y + h;
	if (r === 0) return `M${x} ${b}V${y}H${x + w}V${b}Z`;
	return `M${x} ${b}V${y + r}Q${x} ${y} ${x + r} ${y}H${x + w - r}Q${x + w} ${y} ${x + w} ${y + r}V${b}Z`;
}
