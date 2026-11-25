import { useRef, useState } from "preact/hooks";
import { dayTicks, drainSeries, formatWhen, valueAt } from "./poolmath.ts";
import type { PoolView } from "./types.ts";

const W = 1000;
const H = 260;

type Mode = "remaining" | "drain";

function pathOf(points: ReadonlyArray<[number, number]>, x: (t: number) => number, y: (v: number) => number, step: boolean): string {
	let d = "";
	let prev: [number, number] | null = null;
	for (const [t, v] of points) {
		const px = x(t);
		const py = y(v);
		if (prev === null) d += `M${px.toFixed(1)},${py.toFixed(1)}`;
		else if (step) d += `L${px.toFixed(1)},${y(prev[1]).toFixed(1)}L${px.toFixed(1)},${py.toFixed(1)}`;
		else d += `L${px.toFixed(1)},${py.toFixed(1)}`;
		prev = [t, v];
	}
	return d;
}

function areaOf(line: string, points: ReadonlyArray<[number, number]>, x: (t: number) => number): string {
	if (points.length === 0) return "";
	const first = x(points[0]![0]);
	const last = x(points.at(-1)![0]);
	return `${line}L${last.toFixed(1)},${H}L${first.toFixed(1)},${H}Z`;
}

// `scale` turns pool units (100 per account) into a share of the pool.
export function PoolChart(props: { pool: PoolView; from: number; to: number; now: number; mode: Mode; color: string; scale?: number }) {
	const { pool, from, to, now, mode, color } = props;
	const scale = props.scale ?? 1;
	const ref = useRef<HTMLDivElement>(null);
	const [hover, setHover] = useState<{ x: number; t: number } | null>(null);

	const recorded = pool.recorded.filter(([t]) => t >= from && t <= to);
	const projected = pool.projected.filter(([t]) => t >= from && t <= to);
	const rec = mode === "remaining" ? recorded : drainSeries(recorded);
	const proj = mode === "remaining" ? projected : drainSeries(projected);
	const peak = Math.max(1, ...rec.map(([, v]) => v), ...proj.map(([, v]) => v));
	const yMax = mode === "remaining" ? Math.max(pool.capacity, 1) : Math.ceil(peak * 1.25);
	const x = (t: number) => ((t - from) / (to - from)) * W;
	const y = (v: number) => H - (Math.min(v, yMax) / yMax) * (H - 8);
	const unit = mode === "remaining" ? "%" : "%/h";
	const fmt = (v: number) => {
		const x = v * scale;
		return `${x >= 10 || x === 0 ? Math.round(x) : x.toFixed(1)}${unit}`;
	};

	const recLine = pathOf(rec, x, y, mode === "remaining");
	const projLine = pathOf(proj, x, y, false);
	const nowX = (x(now) / W) * 100;
	const ticks = dayTicks(from, to);
	const gid = `g-${pool.id.replace(/[^a-z0-9]/gi, "")}`;

	const onMove = (e: MouseEvent) => {
		const box = ref.current?.getBoundingClientRect();
		if (!box) return;
		const fx = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
		setHover({ x: fx * 100, t: from + fx * (to - from) });
	};
	const hv = hover === null ? null : valueAt(hover.t, now, mode === "remaining" ? recorded : rec, mode === "remaining" ? projected : proj);

	return (
		<div class="pchart">
			<div class="pchart-y">
				<span style={{ top: "0%" }}>{fmt(yMax)}</span>
				<span style={{ top: "50%" }}>{fmt(yMax / 2)}</span>
				<span style={{ top: "100%" }}>{fmt(0)}</span>
			</div>
			<div class="pchart-plot" ref={ref} onMouseMove={onMove} onMouseLeave={() => setHover(null)}>
				<svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" class="pchart-svg" aria-hidden="true">
					<defs>
						<linearGradient id={gid} x1="0" x2="0" y1="0" y2="1">
							<stop offset="0%" stop-color={color} stop-opacity="0.32" />
							<stop offset="100%" stop-color={color} stop-opacity="0" />
						</linearGradient>
					</defs>
					{[0, 0.5, 1].map((k) => (
						<line key={k} x1="0" x2={W} y1={y(yMax * k)} y2={y(yMax * k)} class="grid-h" vector-effect="non-scaling-stroke" />
					))}
					{ticks.map((tk) => (
						<line key={tk.at} x1={x(tk.at)} x2={x(tk.at)} y1="0" y2={H} class="grid-v" vector-effect="non-scaling-stroke" />
					))}
					{rec.length > 0 && <path d={areaOf(recLine, rec, x)} fill={`url(#${gid})`} />}
					{proj.length > 1 && <path d={areaOf(projLine, proj, x)} fill={`url(#${gid})`} opacity="0.45" />}
					{rec.length > 1 && (
						<path d={recLine} fill="none" stroke={color} stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
					)}
					{proj.length > 1 && (
						<path
							d={projLine}
							fill="none"
							stroke={color}
							stroke-width="2"
							stroke-dasharray="6 5"
							vector-effect="non-scaling-stroke"
							stroke-linejoin="round"
						/>
					)}
					{now >= from && now <= to && <line x1={x(now)} x2={x(now)} y1="0" y2={H} class="now-line" vector-effect="non-scaling-stroke" />}
					{hover !== null && <line x1={hover.x * 10} x2={hover.x * 10} y1="0" y2={H} class="hover-line" vector-effect="non-scaling-stroke" />}
				</svg>
				{now >= from && now <= to && (
					<>
						<span class="now-label" style={{ left: `${nowX}%` }}>
							Now
						</span>
						<span
							class="pt-dot"
							style={{
								left: `${nowX}%`,
								top: `${(y(mode === "remaining" ? pool.remaining : (rec.at(-1)?.[1] ?? 0)) / H) * 100}%`,
								background: color,
								color,
							}}
						/>
					</>
				)}
				{mode === "remaining" &&
					pool.resets
						.filter((r) => r.at >= from && r.at <= to && r.add >= 1)
						.map((r) => {
							const after = valueAt(r.at + 1, now, recorded, projected)?.value ?? pool.capacity;
							return (
								<span key={r.at} class="reset-label" style={{ left: `${(x(r.at) / W) * 100}%`, top: `${(y(after) / H) * 100}%` }}>
									+{fmt(r.add)}
								</span>
							);
						})}
				{mode === "remaining" && pool.poolEmptyAt !== null && pool.poolEmptyAt >= from && pool.poolEmptyAt <= to && (
					<>
						<span class="empty-dot" style={{ left: `${(x(pool.poolEmptyAt) / W) * 100}%`, top: "100%", borderColor: color }} />
						<span class="empty-label" style={{ left: `${(x(pool.poolEmptyAt) / W) * 100}%` }}>
							Empty {formatWhen(pool.poolEmptyAt)}
						</span>
					</>
				)}
				{hover !== null && hv !== null && (
					<>
						<span class="pt-dot" style={{ left: `${hover.x}%`, top: `${(y(hv.value) / H) * 100}%`, background: color, color }} />
						<span class={`tip${hover.x > 70 ? " tip-left" : ""}`} style={{ left: `${hover.x}%` }}>
							{formatWhen(hover.t)} · {fmt(hv.value)}
							{mode === "remaining" ? " left" : ""} · {hv.projected ? "projected" : "recorded"}
						</span>
					</>
				)}
			</div>
			<div class="pchart-x">
				{ticks.map((tk) => (
					<span key={tk.at} style={{ left: `${(x(tk.at + 43_200_000) / W) * 100}%` }}>
						{tk.label}
					</span>
				))}
			</div>
		</div>
	);
}
