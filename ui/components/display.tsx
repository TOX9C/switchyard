import { useState } from "preact/hooks";
import type { ComponentChildren, JSX, Ref } from "preact";
import { Icon } from "../icons.tsx";

// Status tones shared by chips, dots and rings.
export type StatusTone = "ok" | "warn" | "bad" | "dim" | "live";

const TONE_COLOR: Record<StatusTone, string> = {
	ok: "var(--green)",
	warn: "var(--orange)",
	bad: "var(--red)",
	dim: "var(--faint)",
	live: "var(--accent)",
};

// Cards are the one content container. `interactive` lifts on hover for
// cards that are links or open something.
export function Card(props: { children?: ComponentChildren; class?: string; interactive?: boolean }): JSX.Element {
	return <section class={`card${props.interactive ? " card-link" : ""} ${props.class ?? ""}`}>{props.children}</section>;
}

export function CardHeader(props: { title: string; sub?: string; right?: ComponentChildren }): JSX.Element {
	return (
		<header class="card-h">
			<div class="card-h-text">
				<h3>{props.title}</h3>
				{props.sub !== undefined && props.sub !== "" && <p class="card-sub">{props.sub}</p>}
			</div>
			{props.right}
		</header>
	);
}

export function Chip(props: { children?: ComponentChildren; tone?: StatusTone }): JSX.Element {
	return <span class={`chip chip-${props.tone ?? "dim"}`}>{props.children}</span>;
}

// A chip that opens something: a sheet or a popover. Same height as Chip,
// so a title row doesn't move when one replaces the other.
export function ChipButton(props: {
	children?: ComponentChildren;
	tone?: StatusTone;
	onClick: () => void;
	expanded: boolean;
	btnRef?: Ref<HTMLButtonElement>;
}): JSX.Element {
	return (
		<button
			type="button"
			ref={props.btnRef}
			class={`chip chip-${props.tone ?? "dim"} chip-btn`}
			aria-haspopup="dialog"
			aria-expanded={props.expanded}
			onClick={props.onClick}
		>
			{props.children}
		</button>
	);
}

export function StatusDot(props: { tone?: StatusTone; title?: string }): JSX.Element {
	return <span class={`sdot sdot-${props.tone ?? "dim"}`} title={props.title} role={props.title ? "img" : undefined} aria-label={props.title} />;
}

export function callTone(state: string): StatusTone {
	if (state === "pending" || state === "streaming") return "live";
	if (state === "done") return "ok";
	if (state === "cancelled") return "dim";
	return "bad";
}

export function LiveDot(props: { state: string }): JSX.Element {
	return <StatusDot tone={callTone(props.state)} title={props.state} />;
}

export function EmptyState(props: { icon?: string; title: string; sub?: string; action?: ComponentChildren }): JSX.Element {
	return (
		<div class="empty">
			{props.icon !== undefined && (
				<span class="empty-icon">
					<Icon name={props.icon} size={20} />
				</span>
			)}
			<p class="empty-title">{props.title}</p>
			{props.sub !== undefined && <p class="empty-sub">{props.sub}</p>}
			{props.action}
		</div>
	);
}

// Loading placeholder: fills that pulse, no shimmer. `rows` stacks lines.
export function Skeleton(props: { rows?: number; height?: number; width?: string }): JSX.Element {
	const rows = props.rows ?? 1;
	return (
		<div class="skeleton" aria-busy="true" aria-label="Loading">
			{Array.from({ length: rows }, (_, i) => (
				<span
					key={i}
					class="skeleton-line"
					style={{ height: props.height ?? 14, width: props.width ?? (rows > 1 && i === rows - 1 ? "62%" : "100%") }}
				/>
			))}
		</div>
	);
}

// Progress ring. `value` is a 0..1 fraction; the arc starts at 12 o'clock.
export function Ring(props: { value: number; tone?: StatusTone; size?: number; stroke?: number; label?: string }): JSX.Element {
	const size = props.size ?? 38;
	const stroke = props.stroke ?? 5;
	const r = (size - stroke) / 2;
	const c = 2 * Math.PI * r;
	const v = Math.min(1, Math.max(0, Number.isFinite(props.value) ? props.value : 0));
	return (
		<svg class="ring" width={size} height={size} viewBox={`0 0 ${size} ${size}`} role="img" aria-label={props.label ?? `${Math.round(v * 100)}%`}>
			<circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--fill)" stroke-width={stroke} />
			<circle
				class="ring-arc"
				cx={size / 2}
				cy={size / 2}
				r={r}
				fill="none"
				stroke={TONE_COLOR[props.tone ?? "ok"]}
				stroke-width={stroke}
				stroke-linecap="round"
				stroke-dasharray={c}
				stroke-dashoffset={c * (1 - v)}
				transform={`rotate(-90 ${size / 2} ${size / 2})`}
			/>
		</svg>
	);
}

// Line sparkline scaled to its own min/max. `color` is a CSS colour,
// normally a token such as var(--accent).
export function Sparkline(props: { values: readonly number[]; width?: number; height?: number; color?: string; label?: string }): JSX.Element | null {
	const w = props.width ?? 92;
	const h = props.height ?? 34;
	if (props.values.length < 2) return null;
	const min = Math.min(...props.values);
	const max = Math.max(...props.values);
	const span = max - min || 1;
	const pad = 2;
	const d = props.values
		.map((v, i) => {
			const x = (i / (props.values.length - 1)) * w;
			const y = pad + (1 - (v - min) / span) * (h - pad * 2);
			return `${i === 0 ? "M" : "L"}${x.toFixed(1)} ${y.toFixed(1)}`;
		})
		.join(" ");
	return (
		<svg class="spark" width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={props.label ?? "trend"}>
			<path d={d} fill="none" stroke={props.color ?? "var(--accent)"} stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
		</svg>
	);
}

// Disclosure section: header row with a chevron that turns when open.
export function Collapsible(props: {
	title: string;
	sub?: string;
	right?: ComponentChildren;
	defaultOpen?: boolean;
	children?: ComponentChildren;
}): JSX.Element {
	const [open, setOpen] = useState(props.defaultOpen ?? false);
	return (
		<div class={`collapsible${open ? " open" : ""}`}>
			<div
				class="collapsible-h"
				onClick={() => setOpen((v) => !v)}
				role="button"
				tabindex={0}
				aria-expanded={open}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						setOpen((v) => !v);
					}
				}}
			>
				<Icon name="chevronRight" size={13} class="chev" />
				<span class="collapsible-title">{props.title}</span>
				{props.sub !== undefined && props.sub !== "" && <span class="collapsible-sub">{props.sub}</span>}
				<span class="spacer" />
				<span onClick={(e) => e.stopPropagation()}>{props.right}</span>
			</div>
			{open && <div class="collapsible-b">{props.children}</div>}
		</div>
	);
}

// Sortable table header cell: click toggles direction.
export function SortHeader<T extends string>(props: {
	label: string;
	column: T;
	active: T;
	dir: "asc" | "desc";
	onSort: (column: T) => void;
	align?: "left" | "right";
}): JSX.Element {
	const on = props.active === props.column;
	return (
		<th
			class={props.align === "right" ? "sortable num" : "sortable"}
			aria-sort={on ? (props.dir === "asc" ? "ascending" : "descending") : "none"}
			onClick={() => props.onSort(props.column)}
		>
			{props.label}
			{on && <Icon name={props.dir === "asc" ? "sortAsc" : "sortDesc"} size={11} class="sort-ic" />}
		</th>
	);
}
