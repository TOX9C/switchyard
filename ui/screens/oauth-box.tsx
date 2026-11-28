import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { oauthComplete, oauthPoll, oauthStart } from "../api/providers.ts";
import type { SignInStart } from "../api/types.ts";
import { Button, copyText, Field, Icon, StatusDot } from "../components.tsx";

// Subscription sign-in. Handles every SignInStart kind: paste-back redirect
// (Claude Code), browser redirect that completes on the server
// (Antigravity), and RFC 8628 device codes, which poll on their own.

type Phase = "idle" | "starting" | "started" | "completing";

function message(e: unknown, fallback: string): string {
	return e instanceof Error ? e.message : fallback;
}

function hostOf(url: string): string {
	try {
		return new URL(url).host;
	} catch {
		return "the sign-in page";
	}
}

function signedIn(res: { label: string; email: string | null }): string {
	return `Signed in as ${res.email ?? res.label}`;
}

export function OAuthBox(props: { providerId: string; device: boolean; onDone: (message: string) => void }): JSX.Element {
	const [start, setStart] = useState<SignInStart | null>(null);
	const [state, setState] = useState<string | null>(null);
	const [phase, setPhase] = useState<Phase>("idle");
	const [redirect, setRedirect] = useState("");
	const [error, setError] = useState<string | null>(null);
	const alive = useRef(true);
	useEffect(() => () => void (alive.current = false), []);

	const begin = async () => {
		setPhase("starting");
		setError(null);
		try {
			const res = await oauthStart(props.providerId);
			if (!alive.current) return;
			setStart(res.start);
			setState(res.state);
			setPhase("started");
			if (res.start.kind === "redirect") window.open(res.start.authUrl, "_blank", "noopener");
		} catch (e) {
			setError(message(e, "Couldn't start sign-in"));
			setPhase("idle");
		}
	};

	const complete = async () => {
		if (redirect.trim() === "") {
			setError("Paste the URL your browser landed on");
			return;
		}
		setPhase("completing");
		setError(null);
		try {
			const res = await oauthComplete(props.providerId, redirect.trim(), state ?? undefined);
			props.onDone(signedIn(res));
		} catch (e) {
			setError(message(e, "Couldn't finish sign-in"));
			setPhase("started");
		}
	};

	if (start === null) {
		return (
			<div class="oa">
				<p class="oa-lede">
					{props.device
						? "You'll get a short code to enter on the provider's site. This page notices when you approve it."
						: "The provider's sign-in page opens in a new tab. Come back here when you're done."}
				</p>
				<Button variant="primary" onClick={() => void begin()} disabled={phase === "starting"}>
					{phase === "starting" ? "Starting…" : props.device ? "Get a code" : "Open sign-in page"}
				</Button>
				{error !== null && <p class="field-error" role="alert">{error}</p>}
			</div>
		);
	}

	if (start.kind === "device") {
		return <DeviceCode key={state ?? ""} providerId={props.providerId} start={start} state={state ?? ""} onDone={props.onDone} onRestart={() => void begin()} />;
	}

	return (
		<div class="oa">
			<ol class="oa-steps">
				<li>
					<span class="oa-num">1</span>
					<div class="oa-step-body">
						<p>Sign in on the provider's page.</p>
						<div class="oa-row">
							<Button size="sm" onClick={() => window.open(start.authUrl, "_blank", "noopener")}>
								<Icon name="externalLink" size={12} /> Open again
							</Button>
							<Button size="sm" variant="plain" onClick={() => void copyText(start.authUrl, "Sign-in link copied")}>
								<Icon name="copy" size={12} /> Copy link
							</Button>
						</div>
					</div>
				</li>
				<li>
					<span class="oa-num">2</span>
					<div class="oa-step-body">
						{start.pasteBack ? (
							<>
								<Field label="Paste the URL you landed on" error={error} hint="It contains ?code=… or code#state.">
									<input
										class="input mono"
										value={redirect}
										autoFocus
										placeholder="https://…?code=…"
										onInput={(e) => setRedirect((e.target as HTMLInputElement).value)}
										onKeyDown={(e) => {
											if (e.key === "Enter") void complete();
										}}
									/>
								</Field>
								<div class="oa-row">
									<Button variant="primary" onClick={() => void complete()} disabled={phase === "completing"}>
										{phase === "completing" ? "Finishing…" : "Finish sign-in"}
									</Button>
								</div>
							</>
						) : (
							<>
								<p>Switchyard finishes the sign-in on its own once the browser tab says you're done.</p>
								<div class="oa-row">
									<Button variant="primary" onClick={() => props.onDone("Sign-in finished in the browser")}>I've signed in</Button>
								</div>
							</>
						)}
					</div>
				</li>
			</ol>
			<button type="button" class="oa-restart" onClick={() => void begin()}>
				Start over
			</button>
		</div>
	);
}

function DeviceCode(props: {
	providerId: string;
	start: Extract<SignInStart, { kind: "device" }>;
	state: string;
	onDone: (message: string) => void;
	onRestart: () => void;
}): JSX.Element {
	const { start } = props;
	const [error, setError] = useState<string | null>(null);
	const [checking, setChecking] = useState(false);
	const [expired, setExpired] = useState(false);
	const stopped = error !== null || expired;

	const check = async (): Promise<boolean> => {
		setChecking(true);
		try {
			const res = await oauthPoll(props.providerId, props.state);
			if (res.status === "done") {
				props.onDone(signedIn(res));
				return true;
			}
			return false;
		} catch (e) {
			setError(message(e, "Device sign-in failed"));
			return true;
		} finally {
			setChecking(false);
		}
	};

	// Poll at the provider's interval until approval, an error, or expiry.
	useEffect(() => {
		if (stopped) return;
		let cancelled = false;
		const tick = async () => {
			if (cancelled) return;
			if (Date.now() >= start.expiresAt) {
				setExpired(true);
				return;
			}
			if (await check()) return;
			if (!cancelled) timer = setTimeout(() => void tick(), Math.max(2000, start.intervalMs));
		};
		let timer = setTimeout(() => void tick(), Math.max(2000, start.intervalMs));
		return () => {
			cancelled = true;
			clearTimeout(timer);
		};
	}, [start, stopped]);

	return (
		<div class="oa">
			<div class="oa-code-card">
				<span class="oa-code-label">Your code</span>
				<code class="oa-code">{start.userCode}</code>
				<div class="oa-row oa-row-center">
					<Button size="sm" onClick={() => void copyText(start.userCode, "Code copied")}>
						<Icon name="copy" size={12} /> Copy code
					</Button>
					<Button size="sm" variant="primary" onClick={() => window.open(start.verificationUri, "_blank", "noopener")}>
						<Icon name="externalLink" size={12} /> Open {hostOf(start.verificationUri)}
					</Button>
				</div>
			</div>
			{!stopped && (
				<p class="oa-status" role="status">
					<StatusDot tone="live" /> Waiting for you to approve the code…
				</p>
			)}
			{expired && <p class="field-error" role="alert">The code expired. Get a new one to try again.</p>}
			{error !== null && <p class="field-error" role="alert">{error}</p>}
			<div class="oa-row">
				{stopped ? (
					<Button onClick={props.onRestart}>Get a new code</Button>
				) : (
					<Button size="sm" variant="plain" disabled={checking} onClick={() => void check()}>
						{checking ? "Checking…" : "Check now"}
					</Button>
				)}
			</div>
		</div>
	);
}
