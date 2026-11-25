import type { ComponentChildren } from "preact";
import type { Tone } from "./quota.ts";

export function WarnIcon() {
	return (
		<svg
			width="14"
			height="14"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			stroke-width="1.5"
			aria-hidden="true"
		>
			<path d="M8 2 L15 14 L1 14 Z" />
			<path d="M8 6.5 v3.5" />
			<circle cx="8" cy="12" r="0.4" fill="currentColor" stroke="none" />
		</svg>
	);
}

export function ExternalIcon() {
	return (
		<svg
			width="12"
			height="12"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			stroke-width="1.5"
			aria-hidden="true"
		>
			<path d="M6 3 H3 v10 h10 v-3" />
			<path d="M10 3 h3 v3" />
			<path d="M9 7 L14 2" />
		</svg>
	);
}

export function ErrorNote(props: { error: unknown }) {
	if (props.error === null || props.error === undefined) return null;
	const msg = props.error instanceof Error ? props.error.message : String(props.error);
	return (
		<div class="notice" role="alert">
			<Dot tone="bad" />
			<span>{msg}</span>
		</div>
	);
}

export function Status(props: { status: string; httpStatus: number | null }) {
	const bad =
		props.status === "error" ||
		props.status === "cancelled" ||
		(props.httpStatus !== null && props.httpStatus >= 400);
	const tone: Tone = props.status === "running" ? "idle" : bad ? "bad" : "ok";
	return (
		<span class="status num">
			<Dot tone={tone} />
			{props.httpStatus !== null ? props.httpStatus : props.status}
		</span>
	);
}

// The only place colour may appear: a small status dot.
export function Dot(props: { tone: Tone; label?: string }) {
	return (
		<span
			class={`dot dot-${props.tone}`}
			role={props.label === undefined ? undefined : "img"}
			aria-label={props.label}
			aria-hidden={props.label === undefined ? "true" : undefined}
		/>
	);
}

const toneForBar = (f: number): Tone => (f <= 0 ? "bad" : f < 0.15 ? "low" : "ok");

// Quota bar: full = 100% left.
export function Bar(props: { fraction: number; size?: 2 | 4 }) {
	const p = Math.round(Math.min(1, Math.max(0, props.fraction)) * 100);
	return (
		<span
			class={`bar bar-${props.size ?? 2} bar-${toneForBar(props.fraction)}`}
			role="img"
			aria-label={`${p}% left`}
		>
			<span class="bar-fill" style={{ width: `${p}%` }} />
		</span>
	);
}

// Signature element: a hexagon outline in a soft white glow. `level` (0..1)
// sets the glow's brightness, so fewer ready accounts means a dimmer glow.
export function Beacon(props: { level: number }) {
	const level = Math.min(1, Math.max(0, props.level));
	return (
		<div class="beacon" aria-hidden="true">
			<div class="beacon-glow" style={{ opacity: 0.25 + 0.75 * level }} />
			<svg class="beacon-hex" viewBox="0 0 100 100" width="64" height="64">
				<polygon
					points="50,4 90,27 90,73 50,96 10,73 10,27"
					fill="#000"
					stroke="#FAFAFA"
					stroke-width="1.5"
				/>
			</svg>
		</div>
	);
}

export function Field(props: {
	label: string;
	children: ComponentChildren;
}) {
	return (
		<label class="field">
			<span>{props.label}</span>
			{props.children}
		</label>
	);
}

export function providerModel(e: {
	providerId: string;
	connectionId: string;
	model: string;
}): string {
	const p =
		e.providerId + (e.connectionId ? `@${e.connectionId}` : "");
	return `${p} / ${e.model}`;
}

// Coloured status/value chip (green ok, amber low, red bad, grey idle).
export function Chip(props: { tone?: Tone; children: ComponentChildren; title?: string }) {
	return (
		<span class={`chip chip-${props.tone ?? "idle"}`} title={props.title}>
			{props.children}
		</span>
	);
}

export function Chevron(props: { open: boolean }) {
	return (
		<svg
			class={`chev${props.open ? " chev-open" : ""}`}
			width="12"
			height="12"
			viewBox="0 0 16 16"
			fill="none"
			stroke="currentColor"
			stroke-width="1.8"
			aria-hidden="true"
		>
			<path d="M6 3 L11 8 L6 13" />
		</svg>
	);
}

export function Toggle(props: { on: boolean; label: string; small?: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
	return (
		<button
			class={`switch${props.on ? " switch-on" : ""}${props.small ? " switch-sm" : ""}`}
			role="switch"
			aria-checked={props.on}
			aria-label={props.label}
			disabled={props.disabled}
			onClick={() => props.onChange(!props.on)}
		>
			<span class="switch-knob" />
		</button>
	);
}
