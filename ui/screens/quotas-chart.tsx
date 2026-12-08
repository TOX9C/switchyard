import { useEffect, useId, useRef, useState } from "preact/hooks";
import type { JSX, RefObject } from "preact";
import { axisTicks, dayTime, type DateWindow } from "./quotas-model.ts";
import type { Jump } from "./quotas-projection.ts";

export type XY = { at: number; v: number };

// What one pool chart draws, already in the plotted unit: accounts (1 =
// 100%) for Remaining, percent per hour for Drain rate.
export type ChartData = {
	recorded: XY[];
	projected: XY[];
	max: number;
	tick: (v: number) => string;
	jumps: Jump[];
	emptyAt: number | null;
	nowValue: number | null;
};

const H = 236;
const PAD = { l: 44, r: 14, t: 26, b: 26 };
// Jump labels closer than this (px) to the previous one, or to the Now
// label, are dropped.
const LABEL_GAP = 64;
const NOW_GAP = 28;

function useWidth(): [RefObject<HTMLDivElement>, number] {
	const ref = useRef<HTMLDivElement>(null);
	const [width, setWidth] = useState(0);
	useEffect(() => {
		const el = ref.current;
		if (el === null) return;
		const ro = new ResizeObserver((entries) => setWidth(Math.round(entries[0]?.contentRect.width ?? 0)));
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	return [ref, width];
}

function linePath(points: readonly XY[], x: (t: number) => number, y: (v: number) => number): string {
	return points.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.at).toFixed(1)} ${y(p.v).toFixed(1)}`).join("");
}

function declutter<T extends { x: number }>(items: readonly T[]): T[] {
	const out: T[] = [];
	for (const item of [...items].sort((a, b) => a.x - b.x)) {
		const last = out.at(-1);
		if (last === undefined || item.x - last.x >= LABEL_GAP) out.push(item);
	}
	return out;
}

export function QuotaChart(props: { data: ChartData; window: DateWindow; now: number; label: string }): JSX.Element {
	const { data, window: w, now } = props;
	const [ref, width] = useWidth();
	const clipId = `q-clip-${useId()}`;
	const plotW = Math.max(0, width - PAD.l - PAD.r);
	const plotH = H - PAD.t - PAD.b;
	const bottom = PAD.t + plotH;
	const x = (t: number) => PAD.l + ((t - w.start) / (w.end - w.start)) * plotW;
	const y = (v: number) => PAD.t + (1 - Math.min(1, Math.max(0, v / data.max))) * plotH;
	const inRange = (t: number) => t >= w.start && t <= w.end;
	const axis = axisTicks(w);
	const colW = plotW / Math.max(1, axis.ticks.length);
	const ticks = [0, data.max / 2, data.max];

	const jumpLabels = declutter(
		data.jumps
			.filter((j) => inRange(j.at) && !(inRange(now) && Math.abs(x(j.at) - x(now)) < NOW_GAP))
			.map((j) => {
				const top = [...data.recorded, ...data.projected].filter((p) => p.at === j.at).reduce((m, p) => Math.max(m, p.v), 0);
				return { x: Math.min(PAD.l + plotW - 18, Math.max(PAD.l + 18, x(j.at))), y: Math.max(12, y(top) - 7), text: `+${Math.round(j.restored * 100)}%` };
			}),
	);
	const recordedLine = linePath(data.recorded, x, y);
	const recordedArea =
		data.recorded.length > 1
			? `${recordedLine}L${x(data.recorded.at(-1)!.at).toFixed(1)} ${bottom}L${x(data.recorded[0]!.at).toFixed(1)} ${bottom}Z`
			: "";
	const emptyX = data.emptyAt !== null && inRange(data.emptyAt) ? x(data.emptyAt) : null;
	const emptyAnchor = emptyX === null ? "middle" : emptyX > PAD.l + plotW - 70 ? "end" : emptyX < PAD.l + 70 ? "start" : "middle";

	return (
		<div class="q-chart" ref={ref}>
			{width > 0 && (
				<svg width={width} height={H} viewBox={`0 0 ${width} ${H}`} role="img" aria-label={props.label}>
					<defs>
						<clipPath id={clipId}>
							<rect x={PAD.l} y={0} width={plotW} height={bottom} />
						</clipPath>
					</defs>
					{axis.ticks.map((t) => (
						<line key={t.at} class="q-grid-v" x1={x(t.at)} x2={x(t.at)} y1={PAD.t} y2={bottom} />
					))}
					{ticks.map((v) => (
						<g key={v}>
							<line class="q-grid-h" x1={PAD.l} x2={PAD.l + plotW} y1={y(v)} y2={y(v)} />
							<text class="q-axis" x={PAD.l - 8} y={y(v) + 3.5} text-anchor="end">{data.tick(v)}</text>
						</g>
					))}
					{axis.ticks.map((t, i) =>
						colW >= 34 || i % 2 === 0 ? (
							<text key={t.at} class="q-axis" x={axis.centered ? x(t.at) + colW / 2 : x(t.at)} y={H - 8} text-anchor="middle">{t.label}</text>
						) : null,
					)}
					<g clip-path={`url(#${clipId})`}>
						{recordedArea !== "" && <path class="q-area" d={recordedArea} />}
						{data.recorded.length > 1 && <path class="q-rec" d={recordedLine} />}
						{data.projected.length > 1 && <path class="q-proj" d={linePath(data.projected, x, y)} />}
					</g>
					{jumpLabels.map((l) => (
						<text key={l.x} class="q-jump" x={l.x} y={l.y} text-anchor="middle">{l.text}</text>
					))}
					{inRange(now) && (
						<g>
							<line class="q-now" x1={x(now)} x2={x(now)} y1={PAD.t - 6} y2={bottom} />
							<text class="q-axis" x={x(now)} y={PAD.t - 11} text-anchor="middle">Now</text>
							{data.nowValue !== null && <circle class="q-dot" cx={x(now)} cy={y(data.nowValue)} r={3.5} />}
						</g>
					)}
					{emptyX !== null && data.emptyAt !== null && (
						<g>
							<circle class="q-empty" cx={emptyX} cy={y(0)} r={4.5} />
							<text class="q-empty-text" x={emptyX} y={y(0) - 11} text-anchor={emptyAnchor}>Empty {dayTime(data.emptyAt)}</text>
						</g>
					)}
				</svg>
			)}
		</div>
	);
}
