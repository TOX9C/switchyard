import { useState } from "preact/hooks";
import { apiSend } from "../api.ts";
import { Chip, Dot, ErrorNote, Field } from "../components.tsx";
import { shownLabel, useDisplay } from "../display.ts";
import { formatDuration } from "../format.ts";
import { QuotaAccountDetail } from "../Quota.tsx";
import type {
	ConnectionView,
	CredentialView,
	KeyPolicy,
	ProviderModel,
	ProviderView,
	QuotaAccount,
} from "../types.ts";
import { connKey } from "./Providers.tsx";
import { CredentialsTable, type RunFn } from "./CredentialsTable.tsx";
import { ModelsSection, TestConnection } from "./ModelsTest.tsx";

// "auto" is a sentinel for the 60s default so the label list stays distinct
// from the explicit "1m" option (both are cooldownMs 60_000).
const RETRY_OPTIONS: [string, string, number][] = [
	["auto", "Auto (60s)", 60_000],
	["15000", "15s", 15_000],
	["30000", "30s", 30_000],
	["60000", "1m", 60_000],
	["120000", "2m", 120_000],
	["300000", "5m", 300_000],
	["600000", "10m", 600_000],
	["1800000", "30m", 1_800_000],
	["3600000", "1h", 3_600_000],
];

const STRATEGIES: [string, string][] = [
	["fill-first", "Fill first"],
	["least-used", "Least used"],
	["priority", "Priority"],
	["round-robin", "Round robin"],
	["random", "Random"],
];

export function ConnectionDetail(props: {
	provider: ProviderView;
	connection: ConnectionView;
	credentials: CredentialView[];
	models: ProviderModel[];
	quotaAccount: QuotaAccount | null;
	quotaPending: boolean;
	onRefreshQuota: () => void;
	onChanged: () => void;
}) {
	const { provider: p, connection: c } = props;
	const prefs = useDisplay();
	const base = `/api/providers/${p.id}/connections/${c.id}`;
	const [error, setError] = useState<unknown>(null);
	const [open, setOpen] = useState(false);
	const [checking, setChecking] = useState(false);
	const [checkMsg, setCheckMsg] = useState<string | null>(null);

	const run: RunFn = async (fn) => {
		setError(null);
		try {
			await fn();
			props.onChanged();
		} catch (e) {
			setError(e);
		}
	};

	const putPolicy = (patch: Partial<KeyPolicy>) =>
		run(() =>
			apiSend("PUT", base, { keyPolicy: { ...c.keyPolicy, ...patch } }),
		);

	const statusText = (k: CredentialView): string => {
		if (k.state.status === "invalid") return "invalid";
		if (k.state.cooldownUntil !== null && k.state.cooldownUntil > Date.now()) {
			return `cooling ${formatDuration(k.state.cooldownUntil - Date.now())}`;
		}
		return k.state.status;
	};

	const checkAgain = async () => {
		setChecking(true);
		setCheckMsg(null);
		try {
			const r = await apiSend<{
				result: string;
				disabled: { reason: string; at: number } | null;
			}>("POST", `${base}/check`);
			setCheckMsg(r.disabled === null ? "Working again" : "Still disabled");
			props.onChanged();
		} catch (e) {
			setError(e);
		} finally {
			setChecking(false);
		}
	};

	const connModels = props.models.filter(
		(m) => m.connectionId === connKey(p.id, c.id) || m.connectionId === null,
	);

	const keys = props.credentials.filter((k) => k.enabled);
	const now = Date.now();
	const ready = keys.filter(
		(k) => k.state.status !== "invalid" && !(k.state.cooldownUntil !== null && k.state.cooldownUntil > now),
	).length;
	const tone = c.disabled !== null ? "bad" : keys.length > 0 && ready === 0 ? "bad" : ready < keys.length ? "low" : "ok";
	const state = c.disabled !== null ? "turned off" : keys.length === 0 ? "no keys" : ready === 0 ? "no key ready" : "ready";

	return (
		<div class="conn">
			<div class="conn-row">
				<Dot tone={tone} />
				<span class="conn-name" title={c.label}>
					{shownLabel(c.label, prefs)}
				</span>
				<span class="chips">
					<Chip tone={tone}>{state}</Chip>
					{keys.length > 1 && (
						<Chip>
							{ready}/{keys.length} keys
						</Chip>
					)}
					{keys.length > 1 && <Chip>{STRATEGIES.find(([v]) => v === c.keyPolicy.strategy)?.[1] ?? c.keyPolicy.strategy}</Chip>}
					{c.proxy !== "inherit" && <Chip>proxy {c.proxy}</Chip>}
				</span>
				<button class="ghost sm" onClick={() => setOpen(true)}>
					Manage
				</button>
			</div>
			{c.disabled !== null && <div class="conn-reason muted fs-12">{c.disabled.reason}</div>}
			{open && (
				<>
					<div class="scrim" onClick={() => setOpen(false)} />
					<div class="panel" role="dialog" aria-label={`${p.name} ${c.label}`}>
						<div class="panel-head">
							<div>
								<div class="panel-title">{shownLabel(c.label, prefs)}</div>
								<div class="muted fs-12">{p.name}</div>
							</div>
							<button class="ghost sm" onClick={() => setOpen(false)}>
								Close
							</button>
						</div>
						<ErrorNote error={error} />
					{c.disabled !== null && (
						<div class="quiet-line" role="status">
							<Dot tone="bad" />
							<span class="grow">
								Turned off — {c.disabled.reason}
							</span>
							<button class="text-btn" disabled={checking} onClick={checkAgain}>
								{checking ? "checking…" : "check again"}
							</button>
							{checkMsg !== null && (
								<span class="muted fs-12">{checkMsg}</span>
							)}
						</div>
					)}
					<KeyPolicyForm policy={c.keyPolicy} onChange={putPolicy} />
					<ModelsSection
						providerId={p.id}
						connectionId={c.id}
						models={connModels}
						run={run}
					/>
					<TestConnection base={base} run={run} models={connModels.filter((m) => m.enabled).map((m) => m.model)} />
					<CredentialsTable
						base={base}
						credentials={props.credentials}
						statusText={statusText}
						run={run}
					/>
					<div>
						<div class="section-head">
							<h2>Quota</h2>
							<button class="text-btn" onClick={props.onRefreshQuota}>refresh</button>
						</div>
						{props.quotaPending ? (
							<div class="muted fs-12">Loading quota…</div>
						) : props.quotaAccount === null ? (
							<div class="empty">No quota data.</div>
						) : (
							<QuotaAccountDetail account={props.quotaAccount} />
						)}
					</div>
					</div>
				</>
			)}
		</div>
	);
}

function KeyPolicyForm(props: {
	policy: KeyPolicy;
	onChange: (patch: Partial<KeyPolicy>) => void;
}) {
	const kp = props.policy;
	const known = RETRY_OPTIONS.some(([, , ms]) => ms === kp.cooldownMs);
	const retryValue =
		kp.cooldownMs === 60_000 ? "auto" : known ? String(kp.cooldownMs) : "custom";
	return (
		<div>
			<h2 class="mt-12">Key policy</h2>
			<div class="policy-grid">
				<Field label="Strategy">
					<select
						value={kp.strategy}
						onChange={(e) =>
							props.onChange({ strategy: (e.target as HTMLSelectElement).value as KeyPolicy["strategy"] })
						}
					>
						{STRATEGIES.map(([v, l]) => (
							<option key={v} value={v}>
								{l}
							</option>
						))}
					</select>
				</Field>
				{kp.strategy === "round-robin" && (
					<Field label="Sticky limit">
						<input
							class="num-input"
							type="number"
							min={1}
							max={1000}
							value={kp.stickyLimit}
							onChange={(e) => {
								const n = Number((e.target as HTMLInputElement).value);
								if (Number.isInteger(n) && n >= 1 && n <= 1000)
									props.onChange({ stickyLimit: n });
							}}
						/>
					</Field>
				)}
				<Field label="Retry delay">
					<select
						value={retryValue}
						onChange={(e) => {
							const v = (e.target as HTMLSelectElement).value;
							if (v === "custom") return;
							props.onChange({ cooldownMs: RETRY_OPTIONS.find(([k]) => k === v)?.[2] ?? 60_000 });
						}}
					>
						{!known && (
							<option value="custom">{formatDuration(kp.cooldownMs)} (custom)</option>
						)}
						{RETRY_OPTIONS.map(([key, label]) => (
							<option key={key} value={key}>
								{label}
							</option>
						))}
					</select>
				</Field>
				<Field label="Pause between key attempts (ms)">
					<input
						class="num-input"
						type="number"
						min={0}
						max={30000}
						value={kp.retryDelayMs}
						onChange={(e) => {
							const n = Number((e.target as HTMLInputElement).value);
							if (Number.isInteger(n) && n >= 0 && n <= 30_000)
								props.onChange({ retryDelayMs: n });
						}}
					/>
				</Field>
			</div>
		</div>
	);
}
