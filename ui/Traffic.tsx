import type { HourlyUsage } from "./types.ts";

// Requests per hour for one day. Errors stack in red on top of successes;
// the current hour is brighter. Each bar carries a native tooltip.
export function TrafficChart(props: { hours: HourlyUsage[]; currentHour: number; stretch?: boolean }) {
	const W = 960;
	const H = 150;
	const pad = { top: 6, bottom: 18 };
	const max = Math.max(1, ...props.hours.map((h) => h.requests));
	const slot = W / 24;
	const bw = Math.max(2, slot - 4);
	const plot = H - pad.top - pad.bottom;
	return (
		<svg class={`traffic${props.stretch ? " traffic-stretch" : ""}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio={props.stretch ? "none" : undefined} role="img" aria-label="Requests per hour today">
			<defs>
				<pattern id="tf-hair" width="3" height="4" patternUnits="userSpaceOnUse">
					<rect width="1" height="4" class="tf-hair-line" />
				</pattern>
			</defs>
			<line x1="0" x2={W} y1={H - pad.bottom + 0.5} y2={H - pad.bottom + 0.5} class="traffic-axis" />
			{props.hours.map((h) => {
				const total = (h.requests / max) * plot;
				const err = (h.errors / max) * plot;
				const x = h.hour * slot + (slot - bw) / 2;
				const y = H - pad.bottom - total;
				const cls = h.hour === props.currentHour ? "traffic-bar now" : h.hour > props.currentHour ? "traffic-bar future" : "traffic-bar";
				return (
					<g key={h.hour}>
						<title>{`${String(h.hour).padStart(2, "0")}:00 · ${h.requests} requests${h.errors > 0 ? ` · ${h.errors} errors` : ""}`}</title>
						<rect x={x} y={pad.top} width={bw} height={plot} class="traffic-hit" />
						{total > 0 && <rect x={x} y={y} width={bw} height={Math.max(1, total - err)} class={cls} fill="url(#tf-hair)" />}
						{err > 0 && <rect x={x} y={H - pad.bottom - err} width={bw} height={err} class="traffic-err" />}
					</g>
				);
			})}
			{[0, 6, 12, 18].map((h) => (
				<text key={h} x={h * slot + slot / 2} y={H - 4} class="traffic-label" text-anchor="middle">
					{String(h).padStart(2, "0")}
				</text>
			))}
		</svg>
	);
}
