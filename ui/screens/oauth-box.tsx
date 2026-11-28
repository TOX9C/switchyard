import { useState } from "preact/hooks";
import type { JSX } from "preact";
import { oauthComplete, oauthPoll, oauthStart } from "../api/providers.ts";
import type { SignInStart } from "../api/types.ts";
import { Button, Icon } from "../components.tsx";

// OAuth sign-in box for subscription providers. Handles all SignInStart
// kinds: paste-back redirect (Claude Code), browser redirect that completes
// on the server (Antigravity), and RFC 8628 device codes.
export function OAuthBox(props: { providerId: string; onDone: () => void }): JSX.Element {
	const [start, setStart] = useState<SignInStart | null>(null);
	const [oauthState, setOauthState] = useState<string | null>(null);
	const [redirect, setRedirect] = useState("");
	const [busy, setBusy] = useState<"start" | "complete" | "poll" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState(false);

	const begin = async () => {
		setBusy("start");
		setError(null);
		try {
			const res = await oauthStart(props.providerId);
			setStart(res.start);
			setOauthState(res.state);
			if (res.start.kind === "redirect") {
				window.open(res.start.authUrl, "_blank", "noopener");
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : "failed to start sign-in");
		} finally {
			setBusy(null);
		}
	};

	const complete = async () => {
		if (redirect.trim() === "") { setError("Paste the redirect URL first"); return; }
		setBusy("complete");
		setError(null);
		try {
			await oauthComplete(props.providerId, redirect.trim(), oauthState ?? undefined);
			setDone(true);
			setRedirect("");
			props.onDone();
		} catch (e) {
			setError(e instanceof Error ? e.message : "failed to complete sign-in");
		} finally {
			setBusy(null);
		}
	};

	const poll = async () => {
		if (oauthState === null) return;
		setBusy("poll");
		setError(null);
		try {
			const res = await oauthPoll(props.providerId, oauthState);
			if (res.status === "done") {
				setDone(true);
				props.onDone();
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : "device sign-in failed");
		} finally {
			setBusy(null);
		}
	};

	const pasteBack = start?.kind === "redirect" && start.pasteBack;
	const authUrl = start?.kind === "redirect" ? start.authUrl : null;

	return (
		<div class="oauth-box">
			<div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
				<Icon name="link" size={14} />
				<strong style={{ fontSize: "13px" }}>OAuth sign-in</strong>
				<span class="dim" style={{ fontSize: "12px" }}>
					{start?.kind === "device"
						? "Enter this code on the provider's page, then check status."
						: pasteBack
							? "Sign in with your account, then paste the redirect URL below."
							: "Finish sign-in in the browser window, then refresh."}
				</span>
				<span class="spacer" style={{ flex: 1 }} />
				<Button size="sm" onClick={() => void begin()} disabled={busy !== null}>{busy === "start" ? "Starting…" : start === null ? "Sign in" : "Restart"}</Button>
			</div>
			{authUrl !== null && (
				<div class="mono dim" style={{ fontSize: "11px", wordBreak: "break-all" }}>{authUrl}</div>
			)}
			{start?.kind === "device" && (
				<div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
					<a class="mono" href={start.verificationUri} target="_blank" rel="noopener noreferrer">{start.verificationUri}</a>
					<code class="mono" style={{ fontSize: "13px" }}>{start.userCode}</code>
					<Button size="sm" onClick={() => void poll()} disabled={busy !== null}>{busy === "poll" ? "Checking…" : done ? "Done" : "Check status"}</Button>
				</div>
			)}
			{start?.kind === "redirect" && !start.pasteBack && (
				<Button size="sm" onClick={props.onDone} disabled={busy !== null}>{done ? "Done" : "Refresh"}</Button>
			)}
			{pasteBack && (
				<div style={{ display: "flex", gap: 8 }}>
					<input
						class="input mono"
						style={{ flex: 1 }}
						placeholder="Paste redirect URL (…?code=…)"
						value={redirect}
						onInput={(e) => setRedirect((e.target as HTMLInputElement).value)}
					/>
					<Button size="sm" variant="primary" onClick={() => void complete()} disabled={busy !== null}>{busy === "complete" ? "…" : done ? "Done" : "Complete"}</Button>
				</div>
			)}
			{error !== null && <span class="field-error">{error}</span>}
		</div>
	);
}
