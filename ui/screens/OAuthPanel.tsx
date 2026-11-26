import { useState } from "preact/hooks";
import { apiSend } from "../api.ts";
import { Dot, ErrorNote, ExternalIcon } from "../components.tsx";
import type { OAuthBegin, ProviderView } from "../types.ts";

export const OAUTH_PROVIDERS: Record<string, true> = {
	"claude-code": true,
	antigravity: true,
};

export function OAuthPanel(props: {
	provider: ProviderView;
	onDone: () => void;
	connectionId?: string;
}) {
	const conns = props.provider.connections;
	const [cid, setCid] = useState(conns[0]?.id ?? "");
	const [customCid, setCustomCid] = useState("");
	const [pending, setPending] = useState<OAuthBegin | null>(null);
	const [callback, setCallback] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<unknown>(null);
	const [done, setDone] = useState<string | null>(null);

	const fixed = props.connectionId !== undefined;
	const connectionId = fixed ? props.connectionId : customCid !== "" ? customCid : cid;

	const begin = async () => {
		setBusy(true);
		setError(null);
		setDone(null);
		try {
			const r = await apiSend<OAuthBegin>(
				"POST",
				`/api/oauth/${props.provider.id}/begin`,
				{ connectionId },
			);
			setPending(r);
			window.open(r.authorizeUrl, "_blank", "noopener");
		} catch (e) {
			setError(e);
		} finally {
			setBusy(false);
		}
	};

	const complete = async () => {
		if (pending === null) return;
		setBusy(true);
		setError(null);
		try {
			await apiSend("POST", "/api/oauth/complete", {
				state: pending.state,
				callback,
			});
			setDone(fixed ? "Signed in again. This account is ready to use." : "Signed in. Credential stored for " + connectionId + ".");
			setPending(null);
			setCallback("");
			props.onDone();
		} catch (e) {
			setError(e);
		} finally {
			setBusy(false);
		}
	};

	return (
		<div class={fixed ? "account-oauth" : "box box-sm w-640"}>
			{fixed ? (
				<button disabled={busy} onClick={begin}>
					{busy && pending === null ? "Opening…" : pending === null ? "Sign in again" : "Restart sign-in"} <ExternalIcon />
				</button>
			) : (
				<div class="row">
					<span class="strong">Sign in — {props.provider.name}</span>
					{conns.length > 0 && (
						<select value={cid} onChange={(e) => { setCid((e.target as HTMLSelectElement).value); setCustomCid(""); }}>
							{conns.map((c) => (
								<option key={c.id} value={c.id}>
									{c.id}
								</option>
							))}
						</select>
					)}
					<input
						class="mono-inline iw-140"
						placeholder="connection id"
						value={customCid}
						onInput={(e) => setCustomCid((e.target as HTMLInputElement).value)}
					/>
					<button disabled={busy || connectionId === ""} onClick={begin}>
						Open sign-in <ExternalIcon />
					</button>
				</div>
			)}
			{pending !== null && (
				<div class="row mt-12">
					<input
						class="grow mono-inline"
						aria-label="OAuth callback URL"
						placeholder="Paste the callback URL here"
						value={callback}
						onInput={(e) => setCallback((e.target as HTMLInputElement).value)}
					/>
					<button class="primary" disabled={busy || callback === ""} onClick={complete}>
						{busy ? "Completing…" : "Complete sign-in"}
					</button>
				</div>
			)}
			{done !== null && (
				<div class="notice notice-ok" role="status">
					<Dot tone="ok" />
					<span>{done}</span>
				</div>
			)}
			<ErrorNote error={error} />
		</div>
	);
}
