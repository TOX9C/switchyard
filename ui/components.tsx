import { useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { Icon } from "./icons.tsx";
import { logoSvg } from "./logos/index.ts";

export { Icon };

export const PROVIDER_COLORS: Record<string, string> = {
	antigravity: "#5b9cff",
	"claude-code": "#e07b53",
	nvidia: "#76b900",
	opencode: "#d4d4d8",
	"opencode-go": "#d4d4d8",
	"opencode-zen": "#d4d4d8",
};

export function providerColor(id: string): string {
	return PROVIDER_COLORS[id] ?? "#8a8a85";
}

// The Switchyard mark: lime rounded square with the switch-track glyph,
// matching ui/favicon.svg.
export function Brand(props: { size?: number }): JSX.Element {
	const s = props.size ?? 22;
	return (
		<svg width={s} height={s} viewBox="0 0 24 24" aria-hidden="true">
			<rect x="1" y="1" width="22" height="22" rx="6" fill="var(--accent)" />
			<path
				d="M6 8h7l5 4-5 4H6"
				fill="none"
				stroke="var(--bg)"
				stroke-width="2.2"
				stroke-linecap="round"
				stroke-linejoin="round"
			/>
			<circle cx="6" cy="8" r="1.6" fill="var(--bg)" />
			<circle cx="6" cy="16" r="1.6" fill="var(--bg)" />
		</svg>
	);
}

// Provider logo on a dark rounded tile; falls back to a monogram tile for
// unknown ids. `logo` accepts a catalog logo slug; otherwise `id` is tried.
// At size <= 14 the tile is dropped and the bare glyph is drawn instead.
export function ProviderLogo(props: { id: string; logo?: string; size?: number; class?: string }): JSX.Element {
	const size = props.size ?? 26;
	const svg = logoSvg(props.logo) ?? logoSvg(props.id);
	const cls = `plogo${props.class ? ` ${props.class}` : ""}`;
	if (size <= 14) {
		if (svg !== null) {
			return (
				<span
					class={`${cls} bare`}
					style={{ width: size, height: size }}
					aria-hidden="true"
					dangerouslySetInnerHTML={{ __html: svg }}
				/>
			);
		}
		return (
			<span class={`${cls} bare monogram`} style={{ width: size, height: size, fontSize: Math.max(8, Math.round(size * 0.55)) }}>
				{props.id.charAt(0).toUpperCase()}
			</span>
		);
	}
	const inner = Math.round(size * 0.56);
	return (
		<span class={cls} style={{ width: size, height: size }} title={props.id}>
			<span class="plogo-in" style={{ width: inner, height: inner }}>
				{svg !== null ? (
					<span class="plogo-svg" dangerouslySetInnerHTML={{ __html: svg }} />
				) : (
					<span class="plogo-mono" style={{ fontSize: Math.round(inner * 0.52) }}>{props.id.charAt(0).toUpperCase()}</span>
				)}
			</span>
		</span>
	);
}

export function Card(props: { children?: ComponentChildren; class?: string }): JSX.Element {
	return <section class={`card ${props.class ?? ""}`}>{props.children}</section>;
}

export function CardHeader(props: { title: string; sub?: string; right?: ComponentChildren }): JSX.Element {
	return (
		<header class="card-h">
			<div>
				<h3>{props.title}</h3>
				{props.sub !== undefined && props.sub !== "" && <p class="card-sub">{props.sub}</p>}
			</div>
			{props.right}
		</header>
	);
}

export function Chip(props: { children?: ComponentChildren; tone?: "ok" | "low" | "bad" | "dim" | "live" }): JSX.Element {
	return <span class={`chip chip-${props.tone ?? "dim"}`}>{props.children}</span>;
}

export function Seg<T extends string>(props: {
	options: readonly { value: T; label: string }[];
	value: T;
	onChange: (value: T) => void;
}): JSX.Element {
	return (
		<div class="seg" role="tablist">
			{props.options.map((opt) => (
				<button
					key={opt.value}
					type="button"
					role="tab"
					aria-selected={props.value === opt.value}
					class={props.value === opt.value ? "seg-item on" : "seg-item"}
					onClick={() => props.onChange(opt.value)}
				>
					{opt.label}
				</button>
			))}
		</div>
	);
}

export function Tabs<T extends string>(props: {
	options: readonly { value: T; label: string }[];
	value: T;
	onChange: (value: T) => void;
}): JSX.Element {
	return (
		<div class="tabs">
			{props.options.map((opt) => (
				<button
					key={opt.value}
					type="button"
					class={props.value === opt.value ? "tab on" : "tab"}
					onClick={() => props.onChange(opt.value)}
				>
					{opt.label}
				</button>
			))}
		</div>
	);
}

export function Btn(props: {
	children?: ComponentChildren;
	onClick?: () => void;
	variant?: "primary" | "ghost" | "danger";
	size?: "sm" | "md";
	disabled?: boolean;
	title?: string;
	type?: "button" | "submit";
}): JSX.Element {
	return (
		<button
			type={props.type ?? "button"}
			class={`btn btn-${props.variant ?? "ghost"} btn-${props.size ?? "md"}`}
			disabled={props.disabled}
			title={props.title}
			onClick={props.onClick}
		>
			{props.children}
		</button>
	);
}

export function IconBtn(props: {
	icon: string;
	onClick?: () => void;
	title?: string;
	disabled?: boolean;
	active?: boolean;
}): JSX.Element {
	return (
		<button
			type="button"
			class={props.active ? "icon-btn on" : "icon-btn"}
			title={props.title}
			aria-label={props.title}
			disabled={props.disabled}
			onClick={props.onClick}
		>
			<Icon name={props.icon} />
		</button>
	);
}

export function CopyButton(props: { text: string; label?: string }): JSX.Element {
	const [done, setDone] = useState(false);
	return (
		<button
			type="button"
			class="btn btn-ghost btn-sm"
			onClick={() => {
				void navigator.clipboard?.writeText(props.text).then(() => {
					setDone(true);
					setTimeout(() => setDone(false), 1200);
				});
			}}
		>
			<Icon name={done ? "check" : "copy"} size={12} /> {props.label ?? (done ? "Copied" : "Copy")}
		</button>
	);
}

export function Empty(props: { icon?: string; title: string; sub?: string }): JSX.Element {
	return (
		<div class="empty">
			{props.icon !== undefined && <Icon name={props.icon} size={22} />}
			<p class="empty-title">{props.title}</p>
			{props.sub !== undefined && <p class="empty-sub">{props.sub}</p>}
		</div>
	);
}

export type StatusTone = "ok" | "warn" | "bad" | "dim" | "live";

// Flat status dot; no glow or pulse.
export function StatusDot(props: { tone?: StatusTone; title?: string }): JSX.Element {
	return <span class={`sdot sdot-${props.tone ?? "dim"}`} title={props.title} />;
}

export function LiveDot(props: { state: string }): JSX.Element {
	const tone: StatusTone =
		props.state === "pending" || props.state === "streaming"
			? "live"
			: props.state === "done"
				? "ok"
				: props.state === "cancelled"
					? "dim"
					: "bad";
	return <StatusDot tone={tone} title={props.state} />;
}

export function Toggle(props: { on: boolean; onChange: (on: boolean) => void; label?: string }): JSX.Element {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={props.on}
			aria-label={props.label ?? "toggle"}
			class={props.on ? "toggle on" : "toggle"}
			onClick={() => props.onChange(!props.on)}
		>
			<span class="toggle-knob" />
		</button>
	);
}

export function Field(props: {
	label: string;
	children?: ComponentChildren;
	hint?: string;
	error?: string | null;
}): JSX.Element {
	return (
		<label class="field">
			<span class="field-label">{props.label}</span>
			{props.children}
			{props.error ? <span class="field-error">{props.error}</span> : props.hint ? <span class="field-hint">{props.hint}</span> : null}
		</label>
	);
}

// Collapsible section: header row with a chevron that rotates 90deg when
// open; the body spans the full width below (never a stretched grid sibling).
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
			<div class="collapsible-h" onClick={() => setOpen((v) => !v)} role="button" tabindex={0}
				onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen((v) => !v); } }}>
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

// Sortable table header cell: click toggles direction (desc -> asc -> desc).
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

const PROVIDER_LABELS: Readonly<Record<string, string>> = {
	antigravity: "Antigravity",
	"claude-code": "Claude Code",
	codex: "Codex",
	copilot: "GitHub Copilot",
	devin: "Devin",
	kimi: "Kimi",
	nvidia: "NVIDIA",
	"opencode-go": "OpenCode Go",
	"opencode-zen": "OpenCode Zen",
	xai: "xAI",
};

// Display name for a provider id; unknown ids show as-is.
export function providerLabel(id: string): string {
	return PROVIDER_LABELS[id] ?? id;
}
