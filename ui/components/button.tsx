import type { ComponentChildren, JSX } from "preact";
import { Icon } from "../icons.tsx";
import { toast } from "./toast.tsx";

// One button family. primary: the one filled action per view. secondary:
// glass, the default. plain: text-only, for inline and table actions.
// destructive: red text, for removals behind a confirm.
export type ButtonVariant = "primary" | "secondary" | "plain" | "destructive";

export function Button(props: {
	children?: ComponentChildren;
	onClick?: () => void;
	variant?: ButtonVariant;
	size?: "sm" | "md";
	disabled?: boolean;
	title?: string;
	type?: "button" | "submit";
	// Renders an <a> with the same look and press feedback, for navigation.
	href?: string;
	// Makes the button a toggle: sets aria-pressed and the pressed look.
	pressed?: boolean;
}): JSX.Element {
	const cls = `btn btn-${props.variant ?? "secondary"} btn-${props.size ?? "md"}`;
	if (props.href !== undefined) {
		return (
			<a class={cls} href={props.href} title={props.title}>
				{props.children}
			</a>
		);
	}
	return (
		<button
			type={props.type ?? "button"}
			class={cls}
			disabled={props.disabled}
			title={props.title}
			aria-pressed={props.pressed}
			onClick={props.onClick}
		>
			{props.children}
		</button>
	);
}

// Icon-only control; `title` is both its tooltip and its accessible name.
export function IconButton(props: {
	icon: string;
	title: string;
	onClick?: () => void;
	disabled?: boolean;
	active?: boolean;
	glass?: boolean;
}): JSX.Element {
	return (
		<button
			type="button"
			class={`icon-btn${props.active ? " on" : ""}${props.glass ? " glass" : ""}`}
			title={props.title}
			aria-label={props.title}
			aria-pressed={props.active}
			disabled={props.disabled}
			onClick={props.onClick}
		>
			<Icon name={props.icon} size={15} />
		</button>
	);
}

export async function copyText(text: string, what = "Copied"): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
		toast(what);
	} catch {
		toast("Copy failed", "bad");
	}
}

export function CopyButton(props: { text: string; label?: string }): JSX.Element {
	return (
		<Button variant="secondary" size="sm" onClick={() => void copyText(props.text)}>
			<Icon name="copy" size={12} /> {props.label ?? "Copy"}
		</Button>
	);
}
