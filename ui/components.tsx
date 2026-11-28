import { useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { Icon } from "./icons.tsx";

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
	return PROVIDER_COLORS[id] ?? "#8a8a93";
}

export function ProviderMark(props: { id: string; size?: number }): JSX.Element {
	const size = props.size ?? 8;
	// Large marks carry the provider's initial until real logos land.
	const letter = size >= 16 ? props.id.charAt(0).toUpperCase() : null;
	return (
		<span
			class="pmark"
			style={{
				background: providerColor(props.id),
				width: size,
				height: size,
				...(letter === null ? {} : { display: "inline-grid", placeItems: "center", borderRadius: 6, color: "#000", fontSize: Math.round(size * 0.5), fontWeight: 600, flexShrink: 0 }),
			}}
		>{letter}</span>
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

export function LiveDot(props: { state: string }): JSX.Element {
	const cls =
		props.state === "pending" || props.state === "streaming"
			? "live-dot live"
			: props.state === "done"
				? "live-dot ok"
				: props.state === "cancelled"
					? "live-dot dim"
					: "live-dot bad";
	return <span class={cls} title={props.state} />;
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
