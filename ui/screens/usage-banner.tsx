import type { ComponentChildren, JSX } from "preact";
import { Icon } from "../components.tsx";

// Inline banner for warnings and load errors. `action` sits at the right,
// usually a Retry button. Used by the Usage and Quotas screens.
export function Banner(props: { tone: "warn" | "bad"; children: ComponentChildren; action?: ComponentChildren }): JSX.Element {
	return (
		<div class={`uq-banner uq-banner-${props.tone}`} role={props.tone === "bad" ? "alert" : "status"}>
			<Icon name="alert" size={15} class="uq-banner-ic" />
			<div class="uq-banner-text">{props.children}</div>
			{props.action}
		</div>
	);
}
