import type { ComponentChildren, JSX } from "preact";
import { Icon, ProviderLogo, providerLabel } from "../components.tsx";

// One provider's pools or accounts behind a disclosure header. Children stay
// mounted while closed so the rows animate shut instead of vanishing.
export function ProviderSection(props: {
	providerId: string;
	detail: string;
	accessory?: ComponentChildren;
	open: boolean;
	onToggle: () => void;
	children: ComponentChildren;
}): JSX.Element {
	const bodyId = `q-sec-${props.providerId}`.replace(/[^a-zA-Z0-9-]/g, "-");
	return (
		<section class="q-section">
			<header class="q-section-h">
				<button type="button" class="q-section-btn" aria-expanded={props.open} aria-controls={bodyId} onClick={props.onToggle}>
					<Icon name="chevronRight" size={13} weight={2.4} />
					<span class="q-section-logo" aria-hidden="true">
						<ProviderLogo id={props.providerId} size={20} />
					</span>
					<h2>{providerLabel(props.providerId)}</h2>
					<span class="q-section-detail">{props.detail}</span>
				</button>
				{props.accessory !== undefined && <div class="q-section-acc">{props.accessory}</div>}
			</header>
			<div class={props.open ? "q-section-body open" : "q-section-body"} id={bodyId} inert={!props.open}>
				<div class="q-section-in">{props.children}</div>
			</div>
		</section>
	);
}
