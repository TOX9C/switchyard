import type { ComponentChildren } from "preact";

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
			<WarnIcon />
			<span>{msg}</span>
		</div>
	);
}

export function Status(props: { status: string; httpStatus: number | null }) {
	const bad =
		props.status === "error" ||
		props.status === "cancelled" ||
		(props.httpStatus !== null && props.httpStatus >= 400);
	return (
		<span class={bad ? "status-err" : "status-ok num"}>
			{props.httpStatus !== null ? props.httpStatus : props.status}
		</span>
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
