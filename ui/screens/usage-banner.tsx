import type { ComponentChildren, JSX } from "preact";
import { Icon } from "../components.tsx";

// Inline load-error banner. `action` sits at the right, usually a Retry
// button. Used by the Usage and Quotas screens. Warnings go in the title
// row as chips, never here.
export function Banner(props: { tone: "bad"; children: ComponentChildren; action?: ComponentChildren }): JSX.Element {
	return (
		<div class={`uq-banner uq-banner-${props.tone}`} role="alert">
			<Icon name="alert" size={15} class="uq-banner-ic" />
			<div class="uq-banner-text">{props.children}</div>
			{props.action}
		</div>
	);
}
