import type { ComponentChildren, JSX } from "preact";
import { usePresence } from "../components/hooks.ts";
import { Button, Card, Icon } from "../components.tsx";
import { formatValue, UNIT_LABEL, type IntSpec } from "./settings-model.ts";

// System Settings building blocks: a titled inset group of rows, each row a
// label on the left and its control on the right.

export function Group(props: { title: string; right?: ComponentChildren; foot?: ComponentChildren; children?: ComponentChildren }): JSX.Element {
	const id = `sgroup-${props.title.toLowerCase().replace(/\W+/g, "-")}`;
	return (
		<section class="sgroup" aria-labelledby={id}>
			<div class="sgroup-head">
				<h2 id={id} class="sgroup-title">
					{props.title}
				</h2>
				{props.right}
			</div>
			<Card class="sgroup-box">{props.children}</Card>
			{props.foot !== undefined && <p class="sgroup-foot">{props.foot}</p>}
		</section>
	);
}

export function Row(props: {
	label: ComponentChildren;
	help?: string;
	error?: string;
	htmlFor?: string;
	changed?: boolean;
	children?: ComponentChildren;
}): JSX.Element {
	const helpId = props.htmlFor !== undefined ? `${props.htmlFor}-help` : undefined;
	return (
		<div class={`srow${props.changed ? " changed" : ""}`}>
			<div class="srow-text">
				<label class="srow-label" for={props.htmlFor}>
					{props.label}
				</label>
				{props.error !== undefined ? (
					<p class="srow-error" id={helpId} role="alert">
						{props.error}
					</p>
				) : (
					props.help !== undefined && (
						<p class="srow-help" id={helpId}>
							{props.help}
						</p>
					)
				)}
			</div>
			<div class="srow-control">{props.children}</div>
		</div>
	);
}

// Integer input with its unit inside the field and a readable echo beside it.
export function IntField(props: { id: string; spec: IntSpec; raw: string; invalid: boolean; onInput: (raw: string) => void }): JSX.Element {
	const n = Number(props.raw);
	// Days read fine as typed; ms and bytes get a readable echo.
	const echo =
		props.spec.unit !== "days" && !props.invalid && props.raw.trim() !== "" && Number.isInteger(n) ? formatValue(props.spec, n) : null;
	return (
		<div class="int-field">
			{echo !== null && (
				<span class="int-echo" aria-hidden="true">
					{echo}
				</span>
			)}
			<span class={`int-box${props.invalid ? " invalid" : ""}`}>
				<input
					id={props.id}
					class="int-input"
					inputMode="numeric"
					autoComplete="off"
					spellcheck={false}
					aria-invalid={props.invalid}
					aria-describedby={`${props.id}-help`}
					value={props.raw}
					onInput={(e) => props.onInput((e.target as HTMLInputElement).value)}
				/>
				<span class="int-unit" aria-hidden="true">
					{UNIT_LABEL[props.spec.unit]}
				</span>
			</span>
		</div>
	);
}

export function Banner(props: { message: string; onRetry?: () => void }): JSX.Element {
	return (
		<div class="sbanner" role="alert">
			<Icon name="alert" size={15} />
			<span class="sbanner-text">{props.message}</span>
			{props.onRetry !== undefined && (
				<Button size="sm" onClick={props.onRetry}>
					Retry
				</Button>
			)}
		</div>
	);
}

// Appears while there are unsaved changes and springs up from the bottom
// edge of the content. Save is disabled while any field is invalid.
export function SaveBar(props: {
	count: number;
	invalid: number;
	saving: boolean;
	error: string | null;
	onSave: () => void;
	onRevert: () => void;
}): JSX.Element | null {
	const presence = usePresence(props.count > 0);
	if (!presence.mounted) return null;
	const status =
		props.error !== null
			? `Couldn't save: ${props.error}`
			: props.invalid > 0
				? `Fix ${props.invalid === 1 ? "1 field" : `${props.invalid} fields`} to save`
				: `${props.count === 1 ? "1 unsaved change" : `${props.count} unsaved changes`}`;
	return (
		<div
			class={`savebar ${presence.state}`}
			role="region"
			aria-label="Unsaved changes"
			onAnimationEnd={(e) => {
				if (e.target === e.currentTarget) presence.done();
			}}
		>
			<span class={`savebar-status${props.error !== null || props.invalid > 0 ? " bad" : ""}`} aria-live="polite">
				{status}
			</span>
			<Button variant="plain" size="sm" disabled={props.saving} onClick={props.onRevert}>
				Revert
			</Button>
			<Button variant="primary" size="sm" disabled={props.saving || props.invalid > 0} onClick={props.onSave}>
				{props.saving ? "Saving…" : "Save"}
			</Button>
		</div>
	);
}
