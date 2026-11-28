import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import {
	accountEmail,
	accountKeyTail,
	accountTitle,
	accountTokenExpiresAt,
	addAccount,
	clearAccountBench,
	clearModelBench,
	deleteAccount,
	getAccounts,
	getProviders,
	getStrategies,
	updateAccount,
	updateProvider,
} from "../api/providers.ts";
import type { AccountView, CatalogEntry, ProviderView } from "../api/types.ts";
import { Btn, Card, Chip, Empty, Field, Icon, IconBtn, ProviderLogo, StatusDot, Toggle } from "../components.tsx";
import { formatDateTime, formatTimeLeft } from "../format.ts";
import { OAuthBox } from "./oauth-box.tsx";
import { AddProviderDialog, ImportForm, KeysForm } from "./add-provider.tsx";

// Providers with a subscription sign-in flow, mirroring
// src/oauth/flows.ts SIGN_IN_FLOWS ("agy" is the legacy Antigravity id).
// /api/providers/catalog omits connected providers, so the card picks its
// connect form from this list plus ProviderView.custom / .oauthCapable.
const SIGN_IN_PROVIDERS: ReadonlySet<string> = new Set([
	"antigravity",
	"agy",
	"claude-code",
	"codex",
	"copilot",
	"kimi",
	"xai",
	"devin",
]);

// Subscription providers that also accept a pasted CLI auth file / token
// (every sign-in provider except Antigravity, which is OAuth-only).
const IMPORT_PROVIDERS: ReadonlySet<string> = new Set([
	"claude-code",
	"codex",
	"copilot",
	"kimi",
	"xai",
	"devin",
]);

type StrategyInfo = { name: string; description: string };

function strategyLabel(name: string): string {
	return name
		.split("-")
		.map((part) => (part === "" ? part : part[0]!.toUpperCase() + part.slice(1)))
		.join(" ");
}

function idShort(id: string): string {
	return id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id;
}

function benchReason(a: AccountView): boolean {
	return a.bench?.reason === "unauthorized" || a.bench?.reason === "payment_required";
}

function PriorityInput(props: { account: AccountView; disabled: boolean; onSave: (n: number) => void }): JSX.Element {
	const [value, setValue] = useState(String(props.account.priority));
	const save = () => {
		const n = Number(value);
		if (!Number.isInteger(n) || n === props.account.priority) {
			setValue(String(props.account.priority));
			return;
		}
		props.onSave(n);
	};
	return (
		<input
			class="input prov-pri"
			type="number"
			value={value}
			disabled={props.disabled}
			onInput={(e) => setValue((e.target as HTMLInputElement).value)}
			onBlur={save}
			onKeyDown={(e) => {
				if (e.key === "Enter") (e.target as HTMLInputElement).blur();
			}}
		/>
	);
}

function AccountRows(props: { account: AccountView; now: number; onChanged: () => void }): JSX.Element {
	const { account: a, now, onChanged } = props;
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const run = async (fn: () => Promise<unknown>) => {
		setBusy(true);
		setError(null);
		try {
			await fn();
			onChanged();
		} catch (e) {
			setError(e instanceof Error ? e.message : "request failed");
		} finally {
			setBusy(false);
		}
	};

	const title = accountTitle(a);
	const keyTail = accountKeyTail(a);
	const email = accountEmail(a);
	const tokenExpiresAt = accountTokenExpiresAt(a);
	const modelBenches = a.models.filter((m) => m.until !== null);
	const hasBench = a.bench !== null || modelBenches.length > 0;

	return (
		<>
			<tr>
				<td>
					<div class="acct-name">{title}</div>
					<div class="acct-meta">
						{idShort(a.id)}
						{a.lastUsedAt !== null && ` · used ${formatDateTime(a.lastUsedAt)}`}
					</div>
				</td>
				<td>
					{keyTail !== null && <span class="mono">{keyTail}</span>}
					{email !== null && <span class="dim">{email}</span>}
					{keyTail === null && email === null && <span class="dim">—</span>}
					{tokenExpiresAt !== null && (
						<div class={tokenExpiresAt > now ? "acct-meta" : "acct-meta acct-exp"}>
							{tokenExpiresAt > now ? `token ${formatTimeLeft(tokenExpiresAt, now)}` : "token expired"}
						</div>
					)}
				</td>
				<td class="c">
					<Toggle on={a.enabled} label={`Enable ${title}`} onChange={(on) => void run(() => updateAccount(a.id, { enabled: on }))} />
				</td>
				<td class="c">
					<PriorityInput account={a} disabled={busy} onSave={(n) => void run(() => updateAccount(a.id, { priority: n }))} />
				</td>
				<td class="bench-cell">
					{!hasBench && <span class="dim">—</span>}
					{a.bench !== null && (
						<div class={a.bench.active ? "bench-line" : "bench-line dim"}>
							<StatusDot tone={a.bench.active ? "warn" : "dim"} />
							<span>account{a.bench.reason !== null ? ` · ${a.bench.reason}` : ""}</span>
							<span class="dim">{a.bench.active ? formatTimeLeft(a.bench.until, now) : "expired"}</span>
							<Btn size="sm" disabled={busy} onClick={() => void run(() => clearAccountBench(a.id))}>Clear</Btn>
						</div>
					)}
					{modelBenches.map((b) => (
						<div class={b.active ? "bench-line" : "bench-line dim"} key={b.model}>
							<StatusDot tone={b.active ? "warn" : "dim"} />
							<span class="mono">{b.model}</span>
							<span class="dim">
								{b.reason ?? "benched"}
								{b.lastError !== null ? ` · HTTP ${b.lastError.status ?? "?"} — ${b.lastError.summary}` : ""}
							</span>
							<span class="dim">{b.active ? formatTimeLeft(b.until ?? 0, now) : "expired"}</span>
							<Btn size="sm" disabled={busy} onClick={() => void run(() => clearModelBench(a.id, b.model))}>Clear</Btn>
						</div>
					))}
				</td>
				<td class="c">
					<IconBtn icon="trash" title={`Delete ${title}`} disabled={busy} onClick={() => void run(() => deleteAccount(a.id))} />
				</td>
			</tr>
			{error !== null && (
				<tr class="acct-err">
					<td colSpan={6}>
						<span class="field-error">{error}</span>
					</td>
				</tr>
			)}
		</>
	);
}

function AddKeyForm(props: { providerId: string; onAdded: () => void }): JSX.Element {
	const [label, setLabel] = useState("");
	const [secret, setSecret] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState(false);

	const submit = async () => {
		if (secret.trim() === "") {
			setError("API key is required");
			return;
		}
		setBusy(true);
		setError(null);
		try {
			await addAccount({
				provider: props.providerId,
				apiKey: secret.trim(),
				...(label.trim() === "" ? {} : { label: label.trim() }),
			});
			setSecret("");
			setLabel("");
			setDone(true);
			setTimeout(() => setDone(false), 1500);
			props.onAdded();
		} catch (e) {
			setError(e instanceof Error ? e.message : "failed to add key");
		} finally {
			setBusy(false);
		}
	};

	return (
		<div class="add-key">
			<Field label="Label (optional)">
				<input class="input" value={label} onInput={(e) => setLabel((e.target as HTMLInputElement).value)} placeholder="work key" />
			</Field>
			<Field label="API key" error={error}>
				<input class="input mono" type="password" value={secret} onInput={(e) => setSecret((e.target as HTMLInputElement).value)} placeholder="sk-…" />
			</Field>
			<Btn variant="primary" onClick={() => void submit()} disabled={busy}>{done ? "Added" : "Add key"}</Btn>
		</div>
	);
}

// The connect form matching how this provider takes credentials: keys
// textarea for catalog API-key providers, OAuth + token import for
// subscription providers, a single-key form for custom endpoints.
function ConnectForm(props: { provider: ProviderView; onAdded: () => void }): JSX.Element {
	const p = props.provider;
	if (SIGN_IN_PROVIDERS.has(p.id)) {
		const entry: CatalogEntry = {
			id: p.id,
			name: p.label || p.id,
			logo: "",
			group: "subscription",
			methods: IMPORT_PROVIDERS.has(p.id) ? ["oauth", "token-import"] : ["oauth"],
			description: "",
		};
		return (
			<div class="prov-connect">
				<OAuthBox providerId={p.id} onDone={props.onAdded} />
				{IMPORT_PROVIDERS.has(p.id) && <ImportForm entry={entry} onAdded={props.onAdded} />}
			</div>
		);
	}
	if (p.custom) {
		return (
			<div class="prov-connect">
				<AddKeyForm providerId={p.id} onAdded={props.onAdded} />
			</div>
		);
	}
	const entry: CatalogEntry = {
		id: p.id,
		name: p.label || p.id,
		logo: "",
		group: "api-key",
		methods: ["api-key"],
		description: "",
	};
	return (
		<div class="prov-connect">
			<KeysForm entry={entry} onAdded={props.onAdded} />
		</div>
	);
}

function ProviderCard(props: {
	provider: ProviderView;
	accounts: AccountView[];
	now: number;
	strategies: StrategyInfo[];
	onChanged: () => void;
}): JSX.Element {
	const { provider: p, accounts, now, strategies, onChanged } = props;
	const [open, setOpen] = useState(true);
	const [adding, setAdding] = useState(false);
	const [strategy, setStrategy] = useState(p.strategy);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const benched = accounts.filter((a) => a.bench?.active === true);
	const broken = benched.filter(benchReason);
	const healthy = accounts.filter((a) => a.enabled && a.bench?.active !== true).length;
	const strategyOptions =
		strategies.some((s) => s.name === strategy) || strategy === ""
			? strategies
			: [{ name: strategy, description: "" }, ...strategies];
	const strategyTitle = strategies.find((s) => s.name === strategy)?.description ?? "";

	const saveStrategy = async (value: string) => {
		setStrategy(value);
		setBusy(true);
		setError(null);
		try {
			await updateProvider(p.id, { strategy: value });
			onChanged();
		} catch (e) {
			setError(e instanceof Error ? e.message : "failed to update provider");
		} finally {
			setBusy(false);
		}
	};

	const toggleProvider = (on: boolean) => {
		setBusy(true);
		setError(null);
		void updateProvider(p.id, { enabled: on })
			.then(onChanged)
			.catch((e) => setError(e instanceof Error ? e.message : "failed to update provider"))
			.finally(() => setBusy(false));
	};

	const stop = (e: Event) => e.stopPropagation();

	return (
		<Card class={open ? "prov open" : "prov"}>
			<div
				class="prov-h"
				role="button"
				tabIndex={0}
				onClick={() => setOpen((v) => !v)}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						setOpen((v) => !v);
					}
				}}
			>
				<Icon name="chevronRight" size={13} class="chev" />
				<ProviderLogo id={p.id} size={26} />
				<div class="prov-id">
					<span class="prov-name">{p.label || p.id}</span>
					<span class="prov-sub">
						{p.accounts.total} account{p.accounts.total === 1 ? "" : "s"}
					</span>
				</div>
				<span class="prov-chips">
					<Chip tone="ok">{healthy} healthy</Chip>
					{benched.length > 0 && <Chip tone="low">{benched.length} benched</Chip>}
					{broken.length > 0 && <Chip tone="bad">{broken.length} broken</Chip>}
				</span>
				<span class="spacer" />
				<span onClick={stop}>
					<select
						class="select prov-strategy"
						value={strategy}
						disabled={busy}
						title={strategyTitle}
						onChange={(e) => void saveStrategy((e.target as HTMLSelectElement).value)}
					>
						{strategyOptions.map((s) => (
							<option key={s.name} value={s.name} title={s.description}>
								{strategyLabel(s.name)}
							</option>
						))}
					</select>
					{error !== null && <span class="field-error prov-err">{error}</span>}
				</span>
			</div>
			{open && (
				<div class="prov-b">
					<div class="prov-meta">
						<span class="mono dim">{p.id}</span>
						{p.aliases.map((al) => (
							<Chip key={al}>{al}</Chip>
						))}
						{p.baseUrl !== null && (
							<span class="mono dim truncate" title={p.baseUrl}>{p.baseUrl}</span>
						)}
						{p.defaultProtocol !== null && <Chip>{p.defaultProtocol}</Chip>}
						<span class="spacer" />
						<span class="prov-enabled">
							<span class="field-label">Provider enabled</span>
							<Toggle on={p.enabled} label={`Enable ${p.label || p.id}`} onChange={toggleProvider} />
						</span>
					</div>

					{accounts.length === 0 ? (
						<Empty
							icon="key"
							title="No accounts"
							sub={SIGN_IN_PROVIDERS.has(p.id) ? "Sign in or import a token to add an account." : "Add an API key to start routing."}
						/>
					) : (
						<div class="prov-tbl-wrap">
							<table class="tbl prov-tbl">
								<thead>
									<tr>
										<th>Account</th>
										<th>Credential</th>
										<th class="c">On</th>
										<th class="c">Priority</th>
										<th>Bench</th>
										<th class="c" />
									</tr>
								</thead>
								<tbody>
									{accounts.map((a) => (
										<AccountRows key={a.id} account={a} now={now} onChanged={onChanged} />
									))}
								</tbody>
							</table>
						</div>
					)}

					<div class="prov-add">
						<Btn size="sm" onClick={() => setAdding((v) => !v)}>
							<Icon name={adding ? "x" : "plus"} size={12} /> {adding ? "Close" : "Add account"}
						</Btn>
					</div>
					{adding && <ConnectForm provider={p} onAdded={onChanged} />}
				</div>
			)}
		</Card>
	);
}

export function ProvidersScreen(): JSX.Element {
	const [providers, setProviders] = useState<ProviderView[] | null>(null);
	const [accounts, setAccounts] = useState<AccountView[]>([]);
	const [strategies, setStrategies] = useState<StrategyInfo[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());
	const [adding, setAdding] = useState(false);

	const reload = () => {
		Promise.all([getProviders(), getAccounts()])
			.then(([p, a]) => {
				setProviders(p.providers);
				setAccounts(a.accounts);
				setError(null);
			})
			.catch((e) => setError(e instanceof Error ? e.message : "failed to load providers"));
	};

	useEffect(() => {
		reload();
		getStrategies()
			.then((r) => setStrategies(r.strategies))
			.catch(() => {});
		const t = setInterval(() => setNow(Date.now()), 30_000);
		return () => clearInterval(t);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const byProvider = useMemo(() => {
		const map = new Map<string, AccountView[]>();
		for (const a of accounts) {
			const list = map.get(a.provider) ?? [];
			list.push(a);
			map.set(a.provider, list);
		}
		return map;
	}, [accounts]);

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Providers</h1>
					<p class="page-sub">Accounts, benches and routing strategy per upstream</p>
				</div>
				<span class="spacer" style={{ flex: 1 }} />
				<Btn variant="primary" onClick={() => setAdding(true)}>
					<Icon name="plus" size={14} /> Add provider
				</Btn>
			</header>
			{adding && <AddProviderDialog onClose={() => setAdding(false)} onAdded={reload} />}

			{error !== null && (
				<div class="note">
					<Icon name="alert" size={14} /> {error}
				</div>
			)}
			{providers === null && error === null && <Empty title="Loading…" />}
			{providers !== null && providers.length === 0 && (
				<Card>
					<Empty icon="providers" title="No providers" sub="Use Add provider to connect one." />
				</Card>
			)}
			{(providers ?? []).map((p) => (
				<ProviderCard
					key={p.id}
					provider={p}
					accounts={(byProvider.get(p.id) ?? []).sort((a, b) => a.priority - b.priority || accountTitle(a).localeCompare(accountTitle(b)))}
					now={now}
					strategies={strategies}
					onChanged={reload}
				/>
			))}
		</div>
	);
}
