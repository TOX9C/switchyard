import type { HourlyUsage } from "./types.ts";

const pad2 = (n: number) => String(n).padStart(2, "0");

// Requests per hour for one day. Successes rise in soft white, errors stack
// in red on top; hours still to come show only a baseline tick.
export function TrafficChart(props: { hours: HourlyUsage[]; currentHour: number; stretch?: boolean }) {
	const W = 960;
	const H = props.stretch ? 120 : 190;
	const pad = { top: 16, bottom: props.stretch ? 4 : 24 };
	const max = Math.max(1, ...props.hours.map((h) => h.requests));
	const slot = W / 24;
	const bw = Math.max(3, slot * 0.58);
	const plot = H - pad.top - pad.bottom;
	const base = H - pad.bottom;
	return (
		<svg
			class={`traffic${props.stretch ? " traffic-stretch" : ""}`}
			viewBox={`0 0 ${W} ${H}`}
			preserveAspectRatio={props.stretch ? "none" : undefined}
			role="img"
			aria-label="Requests per hour today"
		>
			<defs>
				<linearGradient id="tf-ok" x1="0" x2="0" y1="0" y2="1">
					<stop offset="0%" stop-color="#fafafa" stop-opacity="0.95" />
					<stop offset="100%" stop-color="#fafafa" stop-opacity="0.28" />
				</linearGradient>
				<linearGradient id="tf-err" x1="0" x2="0" y1="0" y2="1">
					<stop offset="0%" stop-color="#f87171" stop-opacity="0.95" />
					<stop offset="100%" stop-color="#f87171" stop-opacity="0.45" />
				</linearGradient>
			</defs>
			{[1, 0.5].map((k) => (
				<line key={k} x1="0" x2={W} y1={base - plot * k + 0.5} y2={base - plot * k + 0.5} class="traffic-grid" />
			))}
			<line x1="0" x2={W} y1={base + 0.5} y2={base + 0.5} class="traffic-axis" />
			{props.hours.map((h) => {
				const total = (h.requests / max) * plot;
				const err = (h.errors / max) * plot;
				const ok = Math.max(0, total - err);
				const x = h.hour * slot + (slot - bw) / 2;
				const future = h.hour > props.currentHour;
				const now = h.hour === props.currentHour;
				return (
					<g key={h.hour} class={`tf-col${now ? " now" : ""}`}>
						<title>{`${pad2(h.hour)}:00 · ${h.requests} requests${h.errors > 0 ? ` · ${h.errors} errors` : ""}`}</title>
						<rect x={h.hour * slot} y={pad.top} width={slot} height={plot} class="traffic-hit" />
						{future || total === 0 ? (
							<rect x={x} y={base - 2} width={bw} height={2} rx={1} class="traffic-stub" />
						) : (
							<>
								{ok > 0 && <rect x={x} y={base - total} width={bw} height={Math.max(2, ok)} rx={3} fill="url(#tf-ok)" class="traffic-ok" />}
								{err > 0 && <rect x={x} y={base - err} width={bw} height={Math.max(2, err)} rx={3} fill="url(#tf-err)" />}
							</>
						)}
					</g>
				);
			})}
			{!props.stretch && (
				<>
					<text x={W - 2} y={base - plot - 4} class="traffic-label" text-anchor="end">
						{max}
					</text>
					{[0, 3, 6, 9, 12, 15, 18, 21].map((h) => (
						<text key={h} x={h * slot + slot / 2} y={H - 6} class={`traffic-label${h === props.currentHour ? " on" : ""}`} text-anchor="middle">
							{pad2(h)}
						</text>
					))}
				</>
			)}
		</svg>
	);
}

// A small area sparkline for stat tiles. Values are plotted left to right;
// `upTo` cuts the series at the current hour so the future stays empty.
export function Spark(props: { values: number[]; upTo: number; tone?: "fg" | "bad" }) {
	const W = 120;
	const H = 32;
	const vals = props.values.slice(0, props.upTo + 1);
	if (vals.length < 2) return <svg class="spark" viewBox={`0 0 ${W} ${H}`} aria-hidden="true" />;
	const max = Math.max(1, ...vals);
	const step = W / (props.values.length - 1);
	const pts = vals.map((v, i) => [i * step, H - 2 - (v / max) * (H - 6)] as const);
	const line = pts.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join("");
	const last = pts.at(-1)!;
	const id = `sp-${props.tone ?? "fg"}`;
	const color = props.tone === "bad" ? "#f87171" : "#fafafa";
	return (
		<svg class="spark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
			<defs>
				<linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
					<stop offset="0%" stop-color={color} stop-opacity="0.22" />
					<stop offset="100%" stop-color={color} stop-opacity="0" />
				</linearGradient>
			</defs>
			<path d={`${line}L${last[0].toFixed(1)},${H}L0,${H}Z`} fill={`url(#${id})`} />
			<path d={line} fill="none" stroke={color} stroke-opacity="0.8" stroke-width="1.5" vector-effect="non-scaling-stroke" stroke-linejoin="round" />
		</svg>
	);
}
