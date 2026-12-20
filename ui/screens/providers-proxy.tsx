import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import type { ProviderEgressPatch, ProviderEgressView } from "../api/types.ts";
import { Button, PopUpButton } from "../components.tsx";
import { validateProxyUrlInput } from "./providers-model.ts";

type Mode = ProviderEgressView["mode"];

export function ProviderProxySetting(props: {
	egress: ProviderEgressView;
	disabled: boolean;
	onSave: (patch: ProviderEgressPatch) => Promise<boolean>;
}): JSX.Element {
	const [draftMode, setDraftMode] = useState<Mode | null>(null);
	const [proxyInput, setProxyInput] = useState("");
	const [localError, setLocalError] = useState<string | null>(null);

	useEffect(() => {
		setDraftMode(null);
		setProxyInput("");
		setLocalError(null);
	}, [props.egress.mode, props.egress.mode === "proxy" ? props.egress.proxyUrl : "", props.egress.mode === "proxy" ? props.egress.hasAuth : false]);

	const mode: Mode = draftMode ?? props.egress.mode;
	const savedProxy = props.egress.mode === "proxy" ? props.egress : null;
	const hasSavedProxy = savedProxy !== null;

	const help =
		mode === "direct"
			? "Connect directly without a proxy."
			: mode === "nodes"
				? "Uses the Clash subscription nodes in Settings → Network. Never falls back to direct."
				: savedProxy !== null
					? savedProxy.hasAuth
						? `Routing through ${savedProxy.proxyUrl} (credentials saved).`
						: `Routing through ${savedProxy.proxyUrl}.`
					: "Route this provider through an HTTP or HTTPS proxy URL. Credentials are sealed at rest.";

	const onModeChange = (next: string) => {
		if (next !== "direct" && next !== "nodes" && next !== "proxy") return;
		setLocalError(null);
		if (next === "proxy") {
			setDraftMode("proxy");
			return;
		}
		setDraftMode(next);
		setProxyInput("");
		void props.onSave({ mode: next }).then((ok) => {
			if (!ok) setDraftMode(null);
		});
	};

	const saveProxy = () => {
		const trimmed = proxyInput.trim();
		const problem = validateProxyUrlInput(trimmed);
		if (problem !== null) {
			setLocalError(problem);
			return;
		}
		setLocalError(null);
		void props.onSave({ mode: "proxy", proxyUrl: trimmed }).then((ok) => {
			if (ok) {
				setProxyInput("");
				setDraftMode(null);
			}
		});
	};

	const cancelEdit = () => {
		setDraftMode(null);
		setProxyInput("");
		setLocalError(null);
	};

	const showCancel = draftMode === "proxy" && (!hasSavedProxy || proxyInput !== "");

	return (
		<div class="pv-setting pv-setting-proxy">
			<div class="pv-setting-row">
				<span class="pv-setting-text">
					<span class="pv-setting-label">Proxy</span>
					<span class="pv-setting-sub">{help}</span>
				</span>
				<PopUpButton value={mode} label="Proxy" onChange={onModeChange}>
					<option value="direct">Direct</option>
					<option value="nodes">Subscription nodes</option>
					<option value="proxy">Custom HTTP(S) proxy</option>
				</PopUpButton>
			</div>
			{mode === "proxy" && (
				<form
					class="pv-proxy-form"
					autoComplete="off"
					onSubmit={(e) => {
						e.preventDefault();
						if (!props.disabled) saveProxy();
					}}
				>
					<input
						class="input mono pv-proxy-input"
						type="password"
						inputMode="url"
						autoComplete="new-password"
						spellcheck={false}
						aria-label="Custom proxy URL"
						aria-invalid={localError !== null}
						placeholder={hasSavedProxy ? "Paste a new http:// or https:// URL to replace" : "http://user:pass@host:port"}
						value={proxyInput}
						disabled={props.disabled}
						onInput={(e) => {
							setProxyInput((e.target as HTMLInputElement).value);
							if (localError !== null) setLocalError(null);
						}}
					/>
					<div class="pv-proxy-actions">
						{showCancel && (
							<Button size="sm" disabled={props.disabled} onClick={cancelEdit}>
								Cancel
							</Button>
						)}
						<Button variant="primary" size="sm" type="submit" disabled={props.disabled || proxyInput.trim() === ""}>
							Save proxy
						</Button>
					</div>
					{localError !== null && (
						<p class="field-error pv-proxy-error" role="alert">
							{localError}
						</p>
					)}
				</form>
			)}
		</div>
	);
}
