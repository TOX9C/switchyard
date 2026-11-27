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
	oauthComplete,
	oauthStart,
	updateAccount,
	updateProvider,
} from "../api/providers.ts";
import type { AccountView, ProviderView } from "../api/types.ts";
import { Btn, Card, Chip, Empty, Field, Icon, ProviderMark, Toggle } from "../components.tsx";
import { formatDateTime, formatTimeLeft } from "../format.ts";

const STRATEGIES = [
	{ value: "round-robin", label: "Round robin" },
	{ value: "fill-first", label: "Fill first" },
	{ value: "soonest-reset", label: "Soonest reset" },
] as const;

function AccountRow(props: { account: AccountView; now: number; onChanged: () => void }): JSX.Element {
	const { account: a, now, onChanged } = props;
	const [priority, setPriority] = useState(String(a.priority));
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

	const savePriority = () => {
		const n = Number(priority);
		if (!Number.isInteger(n) || n === a.priority) { setPriority(String(a.priority)); return; }
		void run(() => updateAccount(a.id, { priority: n }));
	};

	const keyTail = accountKeyTail(a);
	const email = accountEmail(a);
	const tokenExpiresAt = accountTokenExpiresAt(a);
	const title = accountTitle(a);
	// The API lists every recorded model state; only entries with a bench
	// timestamp are worth showing (active or recently expired).
	const modelBenches = a.models.filter((m) => m.until !== null);

	return (
		<div class="acct">
			<div class="acct-h">
				<span class="acct-name">{title}</span>
				{keyTail !== null && <span class="mono dim">{keyTail}</span>}
				{email !== null && <span class="dim">{email}</span>}
				<span class="acct-meta">
					{idShort(a.id)}
					{tokenExpiresAt !== null && ` · token ${tokenExpiresAt > now ? `expires ${formatTimeLeft(tokenExpiresAt, now)}` : "expired"}`}
					{a.lastUsedAt !== null && ` · last used ${formatDateTime(a.lastUsedAt)}`}
				</span>
				<span class="spacer" style={{ flex: 1 }} />
				<Toggle on={a.enabled} label={`Enable ${title}`} onChange={(on) => void run(() => updateAccount(a.id, { enabled: on }))} />
				<Btn size="sm" variant="danger" disabled={busy} onClick={() => void run(() => deleteAccount(a.id))}>Delete</Btn>
			</div>

			{a.bench !== null && (
				<div class="bench-list">
					<div class={a.bench.active ? "bench" : "bench dim"}>
						<Icon name="alert" size={13} />
						<span>Account benched{a.bench.reason !== null ? ` — ${a.bench.reason}` : ""}</span>
						<span class="dim">{a.bench.active ? formatTimeLeft(a.bench.until, now) : "expired"}</span>
						<span class="spacer" style={{ flex: 1 }} />
						<Btn size="sm" disabled={busy} onClick={() => void run(() => clearAccountBench(a.id))}>Clear bench</Btn>
					</div>
				</div>
			)}

			{modelBenches.length > 0 && (
				<div class="bench-list">
					{modelBenches.map((b) => (
						<div class={b.active ? "bench" : "bench dim"} key={b.model}>
							<Icon name="alert" size={13} />
							<span class="model">{b.model}</span>
							<span>
								{b.reason ?? "benched"}
								{b.lastError !== null ? ` · HTTP ${b.lastError.status ?? "?"} — ${b.lastError.summary}` : ""}
							</span>
							<span class="dim">{b.active ? formatTimeLeft(b.until ?? 0, now) : "expired"}</span>
							<span class="spacer" style={{ flex: 1 }} />
							<Btn size="sm" disabled={busy} onClick={() => void run(() => clearModelBench(a.id, b.model))}>Clear</Btn>
						</div>
					))}
				</div>
			)}

			<div class="acct-actions">
				<Field label="Priority" hint="Lower wins within a provider">
					<input
						class="input"
						style={{ maxWidth: 90 }}
						type="number"
						value={priority}
						onInput={(e) => setPriority((e.target as HTMLInputElement).value)}
						onBlur={savePriority}
						onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
					/>
				</Field>
				{error !== null && <span class="field-error">{error}</span>}
			</div>
		</div>
	);
}

function idShort(id: string): string {
	return id.length > 18 ? `${id.slice(0, 10)}…${id.slice(-4)}` : id;
}

function AddKeyForm(props: { providerId: string; onAdded: () => void }): JSX.Element {
	const [label, setLabel] = useState("");
	const [secret, setSecret] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState(false);

	const submit = async () => {
		if (secret.trim() === "") { setError("API key is required"); return; }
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
		<div>
			<div class="add-key">
				<Field label="Label (optional)">
					<input class="input" value={label} onInput={(e) => setLabel((e.target as HTMLInputElement).value)} placeholder="work key" />
				</Field>
				<Field label="API key" error={error}>
					<input class="input mono" type="password" value={secret} onInput={(e) => setSecret((e.target as HTMLInputElement).value)} placeholder="sk-…" />
				</Field>
				<Btn variant="primary" onClick={() => void submit()} disabled={busy}>{done ? "Added" : "Add key"}</Btn>
			</div>
		</div>
	);
}

function OAuthBox(props: { providerId: string; onDone: () => void }): JSX.Element {
	const [authUrl, setAuthUrl] = useState<string | null>(null);
	const [redirect, setRedirect] = useState("");
	const [busy, setBusy] = useState<"start" | "complete" | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [done, setDone] = useState(false);

	const start = async () => {
		setBusy("start");
		setError(null);
		try {
			const res = await oauthStart(props.providerId);
			setAuthUrl(res.authUrl);
			window.open(res.authUrl, "_blank", "noopener");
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
			await oauthComplete(props.providerId, redirect.trim());
			setDone(true);
			setRedirect("");
			props.onDone();
		} catch (e) {
			setError(e instanceof Error ? e.message : "failed to complete sign-in");
		} finally {
			setBusy(null);
		}
	};

	return (
		<div class="oauth-box">
			<div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
				<Icon name="link" size={14} />
				<strong style={{ fontSize: "13px" }}>OAuth sign-in</strong>
				<span class="dim" style={{ fontSize: "12px" }}>Sign in with your account, then paste the redirect URL below.</span>
				<span class="spacer" style={{ flex: 1 }} />
				<Btn size="sm" onClick={() => void start()} disabled={busy !== null}>{busy === "start" ? "Starting…" : "Sign in"}</Btn>
			</div>
			{authUrl !== null && (
				<div class="mono dim" style={{ fontSize: "11px", wordBreak: "break-all" }}>{authUrl}</div>
			)}
			<div style={{ display: "flex", gap: 8 }}>
				<input
					class="input mono"
					style={{ flex: 1 }}
					placeholder="Paste redirect URL (…?code=…)"
					value={redirect}
					onInput={(e) => setRedirect((e.target as HTMLInputElement).value)}
				/>
				<Btn size="sm" variant="primary" onClick={() => void complete()} disabled={busy !== null}>{busy === "complete" ? "…" : done ? "Done" : "Complete"}</Btn>
			</div>
			{error !== null && <span class="field-error">{error}</span>}
		</div>
	);
}

function ProviderCard(props: {
	provider: ProviderView;
	accounts: AccountView[];
	now: number;
	onChanged: () => void;
}): JSX.Element {
	const { provider: p, now, onChanged } = props;
	const [open, setOpen] = useState(false);
	const [strategy, setStrategy] = useState(p.strategy || "round-robin");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const counts = p.accounts;
	const summary = `${counts.total} account${counts.total === 1 ? "" : "s"} · ${counts.enabled} enabled · ${counts.benched} benched · ${counts.broken} broken`;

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

	return (
		<Card class={open ? "prov-card open" : "prov-card"}>
			<div class="prov-head" onClick={() => setOpen((v) => !v)}>
				<Icon name="chevronRight" size={14} class="chev" />
				<ProviderMark id={p.id} size={10} />
				<div>
					<div class="prov-title">{p.label || p.id}</div>
					<div class="prov-summary">{summary}</div>
				</div>
				<span class="spacer" style={{ flex: 1 }} />
				<span onClick={(e) => e.stopPropagation()}>
					<Toggle on={p.enabled} label={`Enable ${p.label || p.id}`} onChange={(on) => {
						setBusy(true);
						void updateProvider(p.id, { enabled: on }).then(onChanged).catch((e) => setError(e instanceof Error ? e.message : "failed")).finally(() => setBusy(false));
					}} />
				</span>
			</div>
			{open && (
				<div class="prov-body">
					<div class="prov-meta">
						<span class="mono dim">{p.id}</span>
						{p.aliases.map((al) => <Chip key={al}>{al}</Chip>)}
						{p.baseUrl !== null && <span class="mono dim truncate" title={p.baseUrl}>{p.baseUrl}</span>}
						{p.defaultProtocol !== null && <Chip>{p.defaultProtocol}</Chip>}
					</div>

					<div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
						<span class="field-label" style={{ minWidth: 60 }}>Strategy</span>
						<select class="select" style={{ maxWidth: 220 }} value={strategy} disabled={busy} onChange={(e) => void saveStrategy((e.target as HTMLSelectElement).value)}>
							{STRATEGIES.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
						</select>
						<span class="dim" style={{ fontSize: "12px" }}>Account selection within this provider</span>
						{error !== null && <span class="field-error">{error}</span>}
					</div>

					{p.oauthCapable && <OAuthBox providerId={p.id} onDone={onChanged} />}

					{props.accounts.length === 0 ? (
						<Empty icon="key" title="No accounts" sub={p.oauthCapable ? "Sign in with OAuth to add an account." : "Add an API key to start routing."} />
					) : (
						props.accounts.map((a) => (
							<AccountRow key={a.id} account={a} now={now} onChanged={onChanged} />
						))
					)}

					{!p.oauthCapable && <AddKeyForm providerId={p.id} onAdded={onChanged} />}
				</div>
			)}
		</Card>
	);
}

export function ProvidersScreen(): JSX.Element {
	const [providers, setProviders] = useState<ProviderView[] | null>(null);
	const [accounts, setAccounts] = useState<AccountView[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());

	const reload = () => {
		Promise.all([getProviders(), getAccounts()])
			.then(([p, a]) => { setProviders(p.providers); setAccounts(a.accounts); setError(null); })
			.catch((e) => setError(e instanceof Error ? e.message : "failed to load providers"));
	};

	useEffect(() => {
		reload();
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
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{providers === null && error === null && <Empty title="Loading…" />}
			{providers !== null && providers.length === 0 && (
				<Card><Empty icon="providers" title="No providers" sub="Providers are configured via provider_config settings." /></Card>
			)}
			{(providers ?? []).map((p) => (
				<ProviderCard
					key={p.id}
					provider={p}
					accounts={(byProvider.get(p.id) ?? []).sort((a, b) => a.priority - b.priority || accountTitle(a).localeCompare(accountTitle(b)))}
					now={now}
					onChanged={reload}
				/>
			))}
		</div>
	);
}
