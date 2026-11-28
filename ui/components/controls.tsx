import { useRef } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { Icon } from "../icons.tsx";
import { useSlidingIndicator } from "./hooks.ts";

export type SegmentOption<T extends string> = { readonly value: T; readonly label: string };

// A radio group drawn as a macOS segmented control. The thumb is one
// element that springs between segments. Arrow keys move the selection.
export function SegmentedControl<T extends string>(props: {
	options: readonly SegmentOption<T>[];
	value: T;
	onChange: (value: T) => void;
	label?: string;
}): JSX.Element {
	const root = useRef<HTMLDivElement>(null);
	const thumb = useRef<HTMLSpanElement>(null);
	useSlidingIndicator(root, thumb, props.value);

	const move = (dir: 1 | -1) => {
		const i = props.options.findIndex((o) => o.value === props.value);
		const next = props.options[(i + dir + props.options.length) % props.options.length];
		if (next === undefined) return;
		props.onChange(next.value);
		root.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(next.value)}"]`)?.focus();
	};

	return (
		<div
			class="seg"
			role="radiogroup"
			aria-label={props.label}
			ref={root}
			onKeyDown={(e) => {
				if (e.key === "ArrowRight" || e.key === "ArrowDown") {
					e.preventDefault();
					move(1);
				} else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
					e.preventDefault();
					move(-1);
				}
			}}
		>
			<span class="seg-thumb" ref={thumb} aria-hidden="true" />
			{props.options.map((opt) => {
				const on = props.value === opt.value;
				return (
					<button
						key={opt.value}
						data-key={opt.value}
						type="button"
						role="radio"
						aria-checked={on}
						tabindex={on ? 0 : -1}
						class={on ? "seg-item on" : "seg-item"}
						onClick={() => props.onChange(opt.value)}
					>
						{opt.label}
					</button>
				);
			})}
		</div>
	);
}

export function Toggle(props: { on: boolean; onChange: (on: boolean) => void; label: string; disabled?: boolean }): JSX.Element {
	return (
		<button
			type="button"
			role="switch"
			aria-checked={props.on}
			aria-label={props.label}
			disabled={props.disabled}
			class={props.on ? "toggle on" : "toggle"}
			onClick={() => props.onChange(!props.on)}
		>
			<span class="toggle-knob" />
		</button>
	);
}

// A native <select> dressed as a macOS pop-up button, so keyboard, screen
// reader and mobile pickers all stay native.
export function PopUpButton(props: {
	value: string;
	onChange: (value: string) => void;
	label: string;
	children: ComponentChildren;
	active?: boolean;
}): JSX.Element {
	return (
		<span class={props.active ? "popup on" : "popup"}>
			<select
				aria-label={props.label}
				value={props.value}
				onChange={(e) => props.onChange((e.target as HTMLSelectElement).value)}
			>
				{props.children}
			</select>
			<Icon name="chevronDown" size={11} weight={2.2} class="popup-chev" />
		</span>
	);
}

// Pill search field. The shell focuses the first [data-search] field on
// "/" or ⌘K, and Esc clears it.
export function SearchField(props: {
	value: string;
	onInput: (value: string) => void;
	placeholder?: string;
	label?: string;
}): JSX.Element {
	return (
		<label class="search">
			<Icon name="search" size={13} weight={2.2} />
			<input
				type="search"
				data-search
				aria-label={props.label ?? props.placeholder ?? "Search"}
				placeholder={props.placeholder ?? "Search"}
				value={props.value}
				onInput={(e) => props.onInput((e.target as HTMLInputElement).value)}
				onKeyDown={(e) => {
					if (e.key === "Escape" && props.value !== "") {
						e.stopPropagation();
						props.onInput("");
					}
				}}
			/>
			{props.value === "" && <kbd aria-hidden="true">⌘K</kbd>}
		</label>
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
