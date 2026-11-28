import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getAccounts, getProviders, getStrategies, updateProvider } from "../api/providers.ts";
import type { AccountView, ProviderView } from "../api/types.ts";
import { Button, Card, Chip, EmptyState, Icon, Page, PopUpButton, ProviderLogo, Skeleton, StatusDot, Toggle, toast } from "../components.tsx";
import { NARROW_QUERY } from "../components/hooks.ts";
import { AddProviderSheet } from "./add-provider.tsx";
import { AccountList } from "./providers-accounts.tsx";
import { hashParam, providerHealth, sortAccounts, strategyLabel, targetFromProvider, withHashParam } from "./providers-model.ts";
import type { ConnectTarget } from "./providers-model.ts";

// Providers: a grid of provider cards; the selected one opens below as a
// detail card with its settings and accounts. #/providers?p=<id> keeps the
// selection; #/providers?add=1 opens the Add provider sheet.

type StrategyInfo = { name: string; description: string };
type SheetState = { open: boolean; target: ConnectTarget | null };

function replaceHash(key: string, value: string | null): void {
	const next = withHashParam(window.location.hash, key, value);
	if (next !== window.location.hash) history.replaceState(null, "", next === "" ? "#/providers" : next);
}

function plural(n: number, word: string): string {
	return `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;
}

export function ProvidersScreen(): JSX.Element {
	const [providers, setProviders] = useState<ProviderView[] | null>(null);
	const [accounts, setAccounts] = useState<AccountView[]>([]);
	const [strategies, setStrategies] = useState<StrategyInfo[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());
	const [selected, setSelected] = useState<string | null>(() => hashParam(window.location.hash, "p"));
	const [sheet, setSheet] = useState<SheetState>(() => ({ open: hashParam(window.location.hash, "add") === "1", target: null }));
	const detail = useRef<HTMLDivElement>(null);

	const reload = () => {
		Promise.all([getProviders(), getAccounts()])
			.then(([p, a]) => {
				setProviders(p.providers);
				setAccounts(a.accounts);
				setError(null);
			})
			.catch((e) => setError(e instanceof Error ? e.message : "Couldn't load providers"));
	};

	useEffect(() => {
		reload();
		getStrategies()
			.then((r) => setStrategies(r.strategies))
			.catch(() => {}); // the picker falls back to the current strategy alone
		const tick = setInterval(() => setNow(Date.now()), 30_000);
		// Overview's toolbar links to #/providers?add=1 while this screen may
		// already be mounted.
		const onHash = () => {
			if (hashParam(window.location.hash, "add") === "1") setSheet({ open: true, target: null });
		};
		window.addEventListener("hashchange", onHash);
		return () => {
			clearInterval(tick);
			window.removeEventListener("hashchange", onHash);
		};
	}, []);

	const byProvider = useMemo(() => {
		const map = new Map<string, AccountView[]>();
		for (const a of accounts) map.set(a.provider, [...(map.get(a.provider) ?? []), a]);
		return map;
	}, [accounts]);

	const current = providers?.find((p) => p.id === selected) ?? providers?.[0] ?? null;

	const select = (id: string) => {
		setSelected(id);
		replaceHash("p", id);
		if (window.matchMedia(NARROW_QUERY).matches) {
			requestAnimationFrame(() => detail.current?.scrollIntoView({ behavior: "smooth", block: "start" }));
		}
	};

	const openAdd = (target: ConnectTarget | null) => setSheet({ open: true, target });
	const closeAdd = () => {
		setSheet((s) => ({ ...s, open: false }));
		replaceHash("add", null);
	};

	const totalAccounts = providers?.reduce((n, p) => n + p.accounts.total, 0) ?? 0;

	return (
		<Page
			title="Providers"
			subtitle={providers === null ? undefined : `${plural(providers.length, "provider")} · ${plural(totalAccounts, "account")}`}
			actions={
				<Button variant="primary" onClick={() => openAdd(null)}>
					<Icon name="plus" size={13} weight={2.2} /> Add provider
				</Button>
			}
		>
			{error !== null && (
				<div class="pv-banner" role="alert">
					<Icon name="alert" size={14} />
					<span>{error}</span>
					<span class="spacer" />
					<Button size="sm" onClick={reload}>Retry</Button>
				</div>
			)}

			{providers === null && error === null && (
				<div class="pv-grid" aria-busy="true">
					{Array.from({ length: 4 }, (_, i) => (
						<Card key={i} class="pv-tile pv-tile-skel">
							<Skeleton height={36} width="36px" />
							<Skeleton rows={2} height={11} />
						</Card>
					))}
				</div>
			)}

			{providers !== null && providers.length === 0 && (
				<Card>
					<EmptyState
						icon="providers"
						title="No providers connected"
						sub="Connect a subscription or paste an API key to start routing."
						action={<Button variant="primary" onClick={() => openAdd(null)}>Add provider</Button>}
					/>
				</Card>
			)}

			{providers !== null && providers.length > 0 && (
				<div class="pv-grid" role="listbox" aria-label="Providers">
					{providers.map((p) => (
						<ProviderTile key={p.id} provider={p} selected={p.id === current?.id} onSelect={() => select(p.id)} />
					))}
				</div>
			)}

			{current !== null && (
				<div ref={detail} class="pv-detail-anchor">
					<ProviderDetail
						key={current.id}
						provider={current}
						accounts={sortAccounts(byProvider.get(current.id) ?? [])}
						strategies={strategies}
						now={now}
						onChanged={reload}
						onAddAccount={() => openAdd(targetFromProvider(current))}
					/>
				</div>
			)}

			<AddProviderSheet open={sheet.open} target={sheet.target} onClose={closeAdd} onAdded={reload} />
		</Page>
	);
}

function ProviderTile(props: { provider: ProviderView; selected: boolean; onSelect: () => void }): JSX.Element {
	const p = props.provider;
	const h = providerHealth(p);
	return (
		<button
			type="button"
			role="option"
			aria-selected={props.selected}
			class={`card card-link pv-tile${props.selected ? " on" : ""}${p.enabled ? "" : " off"}`}
			onClick={props.onSelect}
		>
			<span class="pv-tile-top">
				<ProviderLogo id={p.id} size={36} />
				<span class="pv-tile-count">
					<span class="pv-tile-num">{p.accounts.total.toLocaleString()}</span>
					<span class="pv-tile-unit">{p.accounts.total === 1 ? "account" : "accounts"}</span>
				</span>
			</span>
			<span class="pv-tile-name">{p.label || p.id}</span>
			<span class="pv-tile-health">
				<StatusDot tone={h.tone} />
				<span>{h.summary}</span>
				<span class="pv-tile-strategy">{strategyLabel(p.strategy)}</span>
			</span>
		</button>
	);
}

function ProviderDetail(props: {
	provider: ProviderView;
	accounts: AccountView[];
	strategies: StrategyInfo[];
	now: number;
	onChanged: () => void;
	onAddAccount: () => void;
}): JSX.Element {
	const p = props.provider;
	const h = providerHealth(p);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [enabled, setEnabled] = useState<boolean | null>(null);
	const [strategy, setStrategy] = useState<string | null>(null);
	const name = p.label || p.id;

	const save = async (patch: { enabled?: boolean; strategy?: string }) => {
		setBusy(true);
		setError(null);
		try {
			await updateProvider(p.id, patch);
			props.onChanged();
		} catch (e) {
			setError(e instanceof Error ? e.message : "Couldn't update the provider");
			toast(`Couldn't update ${name}`, "bad");
			setEnabled(null);
			setStrategy(null);
		} finally {
			setBusy(false);
		}
	};
	// Drop optimistic values once the reload brings the stored ones.
	useEffect(() => {
		setEnabled(null);
		setStrategy(null);
	}, [p.enabled, p.strategy]);

	const shownStrategy = strategy ?? p.strategy;
	const options = props.strategies.some((s) => s.name === p.strategy) ? props.strategies : [{ name: p.strategy, description: "" }, ...props.strategies];
	const strategyHelp = props.strategies.find((s) => s.name === shownStrategy)?.description ?? "";

	return (
		<Card class="pv-detail">
			<header class="pv-detail-h">
				<ProviderLogo id={p.id} size={44} />
				<div class="pv-detail-id">
					<h2 class="pv-detail-name">{name}</h2>
					<div class="pv-detail-meta">
						<span class="mono">{p.id}</span>
						{p.aliases.map((al) => (
							<Chip key={al}>alias {al}</Chip>
						))}
						{p.defaultProtocol !== null && <Chip>{p.defaultProtocol}</Chip>}
						{p.baseUrl !== null && (
							<span class="mono pv-url" title={p.baseUrl}>
								{p.baseUrl}
							</span>
						)}
					</div>
				</div>
				<Button variant="primary" size="sm" onClick={props.onAddAccount}>
					<Icon name="plus" size={12} weight={2.2} /> Add account
				</Button>
			</header>

			<div class="pv-settings">
				<div class="pv-setting">
					<span class="pv-setting-text">
						<span class="pv-setting-label">Route to {name}</span>
						<span class="pv-setting-sub">When off, requests skip every account below.</span>
					</span>
					<Toggle
						on={enabled ?? p.enabled}
						label={`Route to ${name}`}
						disabled={busy}
						onChange={(on) => {
							setEnabled(on);
							void save({ enabled: on });
						}}
					/>
				</div>
				<div class="pv-setting">
					<span class="pv-setting-text">
						<span class="pv-setting-label">Account order</span>
						<span class="pv-setting-sub">{strategyHelp || "How the next account is picked."}</span>
					</span>
					<PopUpButton
						value={shownStrategy}
						label="Account order"
						onChange={(v) => {
							setStrategy(v);
							void save({ strategy: v });
						}}
					>
						{options.map((s) => (
							<option key={s.name} value={s.name}>
								{strategyLabel(s.name)}
							</option>
						))}
					</PopUpButton>
				</div>
				{error !== null && (
					<p class="field-error pv-settings-error" role="alert">
						{error}
					</p>
				)}
			</div>

			<div class="pv-accounts-h">
				<h3>Accounts</h3>
				<span class="pv-counts">
					<Chip tone="ok">{h.healthy.toLocaleString()} healthy</Chip>
					{h.benched > 0 && <Chip tone="warn">{h.benched} benched</Chip>}
					{h.broken > 0 && <Chip tone="bad">{h.broken} broken</Chip>}
					{h.off > 0 && <Chip>{h.off} off</Chip>}
				</span>
			</div>
			<AccountList accounts={props.accounts} now={props.now} onChanged={props.onChanged} onAdd={props.onAddAccount} />
		</Card>
	);
}
