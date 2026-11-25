import { useEffect, useState } from "preact/hooks";
import { apiGet, apiSend } from "../api.ts";
import { Chip, ErrorNote } from "../components.tsx";
import { readDisplay, shownLabel, useDisplay, writeDisplay } from "../display.ts";
import type { AppSettings, KeyStrategy, Notification } from "../types.ts";
import { Proxy } from "./Proxy.tsx";
import { providerName } from "./Quotas.tsx";

const STRATEGIES: [KeyStrategy, string][] = [
	["fill-first", "Fill first"],
	["least-used", "Least used"],
	["priority", "Priority"],
	["round-robin", "Round robin"],
	["random", "Random"],
];

function Toggle(props: { on: boolean; label: string; onChange: (v: boolean) => void; disabled?: boolean }) {
	return (
		<button
			class={`switch${props.on ? " switch-on" : ""}`}
			role="switch"
			aria-checked={props.on}
			aria-label={props.label}
			disabled={props.disabled}
			onClick={() => props.onChange(!props.on)}
		>
			<span class="switch-knob" />
		</button>
	);
}

function Setting(props: { title: string; hint: string; children: preact.ComponentChildren }) {
	return (
		<div class="set-row">
			<div class="set-text">
				<div class="set-name">{props.title}</div>
				<div class="muted fs-12">{props.hint}</div>
			</div>
			<div class="set-control">{props.children}</div>
		</div>
	);
}

export function Settings() {
	const prefs = useDisplay();
	const [s, setS] = useState<AppSettings | null>(null);
	const [notes, setNotes] = useState<Notification[]>([]);
	const [error, setError] = useState<unknown>(null);
	const [saved, setSaved] = useState<string | null>(null);
	const [minutes, setMinutes] = useState("");
	const [sample, setSample] = useState("");

	useEffect(() => {
		apiGet<AppSettings>("/api/settings")
			.then((v) => {
				setS(v);
				setMinutes(String(v.affinityMinutes));
				setSample(String(v.quotaSampleMinutes));
			})
			.catch(setError);
		apiGet<{ notifications: Notification[] }>("/api/notifications")
			.then((r) => setNotes(r.notifications))
			.catch(() => setNotes([]));
	}, []);

	const save = async (patch: Partial<AppSettings>, what: string) => {
		setError(null);
		try {
			const next = await apiSend<AppSettings>("PUT", "/api/settings", patch);
			setS(next);
			setMinutes(String(next.affinityMinutes));
			setSample(String(next.quotaSampleMinutes));
			setSaved(what);
			if (patch.autoDisableAccounts === false) setNotes([]);
		} catch (e) {
			setError(e);
		}
	};

	const commitMinutes = () => {
		const n = Number(minutes);
		if (s === null || !Number.isInteger(n) || n < 0 || n > 240) {
			setMinutes(String(s?.affinityMinutes ?? ""));
			return;
		}
		if (n !== s.affinityMinutes) void save({ affinityMinutes: n }, "Stickiness");
	};

	const commitSample = () => {
		const n = Number(sample);
		const valid = Number.isInteger(n) && (n === 0 || (n >= 5 && n <= 1440));
		if (s === null || !valid) {
			setSample(String(s?.quotaSampleMinutes ?? ""));
			return;
		}
		if (n !== s.quotaSampleMinutes) void save({ quotaSampleMinutes: n }, "Quota history");
	};

	return (
		<div class="settings">
			<div class="page-head">
				<h1>Settings</h1>
				{saved !== null && <span class="muted fs-12">{saved} saved</span>}
			</div>
			<ErrorNote error={error} />

			<section class="card">
				<h2 class="set-title">Routing</h2>
				{s === null ? (
					<div class="empty sm">Loading…</div>
				) : (
					<>
						<Setting
							title="Conversation stickiness"
							hint="Minutes a conversation stays on the same account so its prompt cache keeps working. 0 turns it off. Antigravity's cache lasts about 5 minutes."
						>
							<span class="row">
								<input
									class="num-input iw-64"
									type="number"
									min={0}
									max={240}
									value={minutes}
									onInput={(e) => setMinutes((e.target as HTMLInputElement).value)}
									onBlur={commitMinutes}
									onKeyDown={(e) => e.key === "Enter" && commitMinutes()}
									aria-label="Stickiness minutes"
								/>
								<span class="muted fs-12">min</span>
							</span>
						</Setting>
						<Setting
							title="Quota-aware rotation"
							hint="Accounts with no quota left for the requested model go to the back of the line until they reset."
						>
							<Toggle label="Quota-aware rotation" on={s.quotaAwareRouting} onChange={(v) => void save({ quotaAwareRouting: v }, "Rotation")} />
						</Setting>
						<Setting
							title="Account order"
							hint="Which account a new conversation starts on. Soonest reset first spends quota that would otherwise be lost when it resets; least recent spreads conversations evenly."
						>
							<select
								value={s.accountOrder}
								onChange={(e) =>
									void save(
										{ accountOrder: (e.target as HTMLSelectElement).value as AppSettings["accountOrder"] },
										"Account order",
									)
								}
								aria-label="Account order"
							>
								<option value="soonest-reset">Soonest reset first</option>
								<option value="least-recent">Least recently used</option>
							</select>
						</Setting>
						<Setting
							title="Quota history"
							hint="How often Switchyard reads every account's quota in the background so Quota Management can draw history and burn rate. 0 turns it off; quotas then refresh only when you open the screen."
						>
							<span class="row">
								<input
									class="num-input iw-64"
									type="number"
									min={0}
									max={1440}
									value={sample}
									onInput={(e) => setSample((e.target as HTMLInputElement).value)}
									onBlur={commitSample}
									onKeyDown={(e) => e.key === "Enter" && commitSample()}
									aria-label="Quota history minutes"
								/>
								<span class="muted fs-12">min</span>
							</span>
						</Setting>
						<Setting title="Default key strategy" hint="Used for connections you add from now on. Existing connections keep theirs.">
							<select
								value={s.defaultKeyStrategy}
								onChange={(e) =>
									void save({ defaultKeyStrategy: (e.target as HTMLSelectElement).value as KeyStrategy }, "Key strategy")
								}
								aria-label="Default key strategy"
							>
								{STRATEGIES.map(([v, l]) => (
									<option key={v} value={v}>
										{l}
									</option>
								))}
							</select>
						</Setting>
					</>
				)}
			</section>

			<section class="card">
				<h2 class="set-title">Account health</h2>
				{s !== null && (
					<>
						<Setting
							title="Turn off broken accounts"
							hint="Antigravity and Claude accounts whose sign-in or model list fails stop receiving requests until a check passes. Turning this off puts them all back in use."
						>
							<Toggle label="Turn off broken accounts" on={s.autoDisableAccounts} onChange={(v) => void save({ autoDisableAccounts: v }, "Account health")} />
						</Setting>
						<Setting title="Check accounts at startup" hint="Renew every sign-in and refresh model lists when Switchyard starts.">
							<Toggle label="Check accounts at startup" on={s.startupChecks} onChange={(v) => void save({ startupChecks: v }, "Startup checks")} />
						</Setting>
					</>
				)}
				{notes.length > 0 && (
					<div class="set-list">
						{notes.map((n) => (
							<div class="set-item" key={n.id}>
								<Chip tone="bad">off</Chip>
								<span class="grow">
									<strong>{shownLabel(n.label, prefs)}</strong>{" "}
									<span class="muted">
										{providerName(n.providerId)} · {n.reason}
									</span>
								</span>
								{n.dismissed && <span class="muted fs-12">dismissed</span>}
							</div>
						))}
					</div>
				)}
			</section>

			<section class="card">
				<h2 class="set-title">Display</h2>
				<Setting title="Hide email addresses" hint="Show accounts as mr********@*****.com on every screen. Saved in this browser only.">
					<Toggle label="Hide email addresses" on={prefs.maskEmails} onChange={(v) => writeDisplay({ ...readDisplay(), maskEmails: v })} />
				</Setting>
				<Setting title="Compact numbers" hint="1.2M instead of 1,234,567. Saved in this browser only.">
					<Toggle label="Compact numbers" on={prefs.compactNumbers} onChange={(v) => writeDisplay({ ...readDisplay(), compactNumbers: v })} />
				</Setting>
				<div class="muted fs-12 set-foot">Times use this device's time zone; usage days follow the server's time zone.</div>
			</section>

			<section class="card">
				<Proxy />
			</section>
		</div>
	);
}
