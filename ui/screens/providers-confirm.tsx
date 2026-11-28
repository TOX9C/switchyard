import { render } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { Button } from "../components.tsx";
import { useFocusTrap } from "../components/hooks.ts";

// A macOS-style alert for destructive actions. Cancel holds focus first so
// Return never deletes by accident; Esc and the scrim cancel. A failed
// confirm keeps the alert open with the error under the message.
export function ConfirmDialog(props: {
	title: string;
	message: string;
	confirm: string;
	onConfirm: () => Promise<void>;
	onCancel: () => void;
}): JSX.Element {
	const box = useRef<HTMLDivElement>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	useFocusTrap(box, true);
	// After the trap's own focus: start on Cancel.
	useEffect(() => box.current?.querySelector<HTMLButtonElement>("button")?.focus(), []);

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key !== "Escape") return;
			e.preventDefault();
			e.stopPropagation();
			props.onCancel();
		};
		window.addEventListener("keydown", onKey, true);
		return () => window.removeEventListener("keydown", onKey, true);
	}, [props.onCancel]);

	const confirm = async () => {
		setBusy(true);
		setError(null);
		try {
			await props.onConfirm();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Request failed");
			setBusy(false);
		}
	};

	return (
		<BodyLayer>
			<div class="pv-alert-layer">
				<div class="pv-alert-scrim" onClick={props.onCancel} />
				<div class="pv-alert" ref={box} role="alertdialog" aria-modal="true" aria-labelledby="pv-alert-title" aria-describedby="pv-alert-msg">
					<h2 id="pv-alert-title" class="pv-alert-title">{props.title}</h2>
					<p id="pv-alert-msg" class="pv-alert-msg">{props.message}</p>
					{error !== null && <p class="field-error" role="alert">{error}</p>}
					<div class="pv-alert-actions">
						<Button onClick={props.onCancel}>Cancel</Button>
						<Button variant="destructive" onClick={() => void confirm()} disabled={busy}>
							{busy ? "Removing…" : props.confirm}
						</Button>
					</div>
				</div>
			</div>
		</BodyLayer>
	);
}

// Renders its children into a <body>-level host. Cards use backdrop-filter,
// which makes them the containing block for fixed descendants and would clip
// the alert's scrim to the card.
function BodyLayer(props: { children: ComponentChildren }): null {
	const host = useMemo(() => document.createElement("div"), []);
	useLayoutEffect(() => {
		document.body.append(host);
		return () => {
			render(null, host);
			host.remove();
		};
	}, [host]);
	useLayoutEffect(() => render(<>{props.children}</>, host));
	return null;
}
