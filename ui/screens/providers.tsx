import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getAccounts, getProviders, getStrategies, syncProviderModels, updateProvider, updateProviderModel, updateProviderModels } from "../api/providers.ts";
import type { AccountView, ProviderEgressPatch, ProviderView } from "../api/types.ts";
import { Button, Card, Chip, EmptyState, Icon, Page, PopUpButton, ProviderLogo, SearchField, Skeleton, StatusDot, Toggle, toast } from "../components.tsx";
import { NARROW_QUERY } from "../components/hooks.ts";
import { AddProviderSheet } from "./add-provider.tsx";
import { AccountList, useAccountTests } from "./providers-accounts.tsx";
import { KeyLimitSetting } from "./providers-limit.tsx";
import { ProviderProxySetting } from "./providers-proxy.tsx";
import { filterModels, hashParam, providerHealth, sortAccounts, strategyLabel, syncModelsMessage, targetFromProvider, withHashParam } from "./providers-model.ts";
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

	const generation = useRef(0);
	const reload = async () => {
		const request = ++generation.current;
		try {
			const [p, a] = await Promise.all([getProviders(), getAccounts()]);
			if (request !== generation.current) return;
			setProviders(p.providers);
			setAccounts(a.accounts);
			setNow(Date.now());
			setError(null);
		} catch (e) {
			if (request === generation.current) setError(e instanceof Error ? e.message : "Couldn't load providers");
		}
	};

	const tests = useAccountTests(reload);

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
						<ProviderTile key={p.id} provider={p} accounts={byProvider.get(p.id)} selected={p.id === current?.id} onSelect={() => select(p.id)} />
					))}
				</div>
			)}

			{current !== null && (
				<div ref={detail} class="pv-detail-anchor">
					<ProviderDetail
						key={current.id}
						tests={tests}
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

function ProviderTile(props: { provider: ProviderView; accounts?: AccountView[]; selected: boolean; onSelect: () => void }): JSX.Element {
	const p = props.provider;
	const h = providerHealth(p, props.accounts);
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

function ProviderModels(props: { provider: ProviderView; onChanged: () => void }): JSX.Element {
	const p = props.provider;
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [modelEnabled, setModelEnabled] = useState<Record<string, boolean>>({});
	const [query, setQuery] = useState("");
	const enabledCount = p.availableModels.filter((model) => model.enabled).length;
	const name = p.label || p.id;

	const run = async (fn: () => Promise<unknown>, done?: string): Promise<boolean> => {
		setBusy(true);
		setError(null);
		try {
			await fn();
			if (done !== undefined) toast(done);
			props.onChanged();
			return true;
		} catch (e) {
			setError(e instanceof Error ? e.message : "Couldn't update models");
			toast(`Couldn't update ${name} models`, "bad");
			return false;
		} finally {
			setBusy(false);
		}
	};
	const syncModels = async () => {
		const response = await syncProviderModels(p.id);
		toast(syncModelsMessage(p.availableModels, response.provider.availableModels));
	};
	const toggleModel = async (model: string, on: boolean) => {
		setModelEnabled((current) => ({ ...current, [model]: on }));
		if (!(await run(() => updateProviderModel(p.id, model, on)))) {
			setModelEnabled((current) => {
				const next = { ...current };
				delete next[model];
				return next;
			});
		}
	};
	const setAll = async (models: readonly string[], on: boolean) => {
		const overrides = Object.fromEntries(models.map((model) => [model, on]));
		setModelEnabled((current) => ({ ...current, ...overrides }));
		const what = models.length === p.availableModels.length ? "all models" : `${models.length} model${models.length === 1 ? "" : "s"}`;
		if (!(await run(() => updateProviderModels(p.id, models, on), `${on ? "Enabled" : "Disabled"} ${what} for all keys`))) {
			setModelEnabled((current) => Object.fromEntries(Object.entries(current).filter(([model]) => !(model in overrides))));
		}
	};
	useEffect(() => setModelEnabled({}), [p.availableModels]);

	const shown = filterModels(p.availableModels, query);
	const isOn = (model: string) => modelEnabled[model] ?? p.availableModels.find((row) => row.model === model)?.enabled ?? true;
	const toEnable = shown.filter((row) => !isOn(row.model)).map((row) => row.model);
	const toDisable = shown.filter((row) => isOn(row.model)).map((row) => row.model);
	const scope = query.trim() === "" ? "all" : "shown";

	return (
		<section class={`pv-section${open ? " open" : ""}`}>
			<button type="button" class="pv-section-h" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
				<Icon class="pv-section-chevron" name="chevronRight" size={14} />
				<span class="pv-section-title">Models</span>
				<span class="pv-section-summary">{p.availableModels.length === 0 ? "Not synced" : `${enabledCount} of ${p.availableModels.length} on`}</span>
			</button>
			{open && (
				<div class="pv-section-body">
					<div class="pv-section-tools">
						<span class="pv-section-sub">One catalog shared by every {name} key.</span>
						<Button size="sm" disabled={busy} onClick={() => void run(syncModels)}>
							<Icon name="refresh" size={12} /> Sync models
						</Button>
					</div>
					{error !== null && <p class="field-error" role="alert">{error}</p>}
					{p.availableModels.length > 0 && (
						<div class="pv-models-tools">
							<SearchField value={query} onInput={setQuery} placeholder="Search models" label={`Search ${name} models`} />
							<span class="pv-models-count">{scope === "all" ? `${p.availableModels.length} models` : `${shown.length} of ${p.availableModels.length}`}</span>
							<span class="spacer" />
							<Button size="sm" disabled={busy || toEnable.length === 0} onClick={() => void setAll(toEnable, true)}>
								Enable {scope}
							</Button>
							<Button size="sm" disabled={busy || toDisable.length === 0} onClick={() => void setAll(toDisable, false)}>
								Disable {scope}
							</Button>
						</div>
					)}
					{p.availableModels.length > 0 && shown.length === 0 ? (
						<p class="pv-models-empty">
							No models match “{query.trim()}”.{" "}
							<button type="button" class="pv-link" onClick={() => setQuery("")}>Clear search</button>
						</p>
					) : p.availableModels.length > 0 ? (
						<ul class="pv-models" aria-label={`Models shared by all ${name} keys`}>
							{shown.map((row) => {
								const modelOn = modelEnabled[row.model] ?? row.enabled;
								return (
									<li key={row.model} class={modelOn ? "" : "dim"}>
										<Toggle on={modelOn} label={`Use ${row.model} for all ${name} keys`} disabled={busy} onChange={(value) => void toggleModel(row.model, value)} />
										<span class="mono pv-model" title={row.model}>{row.model}</span>
										<span class="pv-model-why">{modelOn ? "Available to all keys" : "Off for all keys"}</span>
									</li>
								);
							})}
						</ul>
					) : (
						<p class="pv-models-empty">No models synced yet. Sync once for this provider.</p>
					)}
				</div>
			)}
		</section>
	);
}

function ProviderDetail(props: {
	tests: ReturnType<typeof useAccountTests>;
	provider: ProviderView;
	accounts: AccountView[];
	strategies: StrategyInfo[];
	now: number;
	onChanged: () => void;
	onAddAccount: () => void;
}): JSX.Element {
	const p = props.provider;
	const h = providerHealth(p, props.accounts);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [enabled, setEnabled] = useState<boolean | null>(null);
	const [strategy, setStrategy] = useState<string | null>(null);
	const [keysOpen, setKeysOpen] = useState(h.failed > 0);
	const name = p.label || p.id;

	const save = async (patch: { enabled?: boolean; strategy?: string; maxConcurrent?: number; egress?: ProviderEgressPatch }): Promise<boolean> => {
		setBusy(true);
		setError(null);
		try {
			await updateProvider(p.id, patch);
			props.onChanged();
			if (patch.egress !== undefined) toast("Provider proxy saved");
			return true;
		} catch (e) {
			setError(e instanceof Error ? e.message : "Couldn't update the provider");
			toast(`Couldn't update ${name}`, "bad");
			setEnabled(null);
			setStrategy(null);
			return false;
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
						{p.egress.mode === "nodes" && <Chip>nodes proxy</Chip>}
						{p.egress.mode === "proxy" && <Chip>proxy {p.egress.proxyUrl}</Chip>}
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
				<KeyLimitSetting limit={p.maxConcurrent} disabled={busy} onSave={(limit) => void save({ maxConcurrent: limit })} />
				<ProviderProxySetting egress={p.egress} disabled={busy} onSave={(egress) => save({ egress })} />
				{error !== null && (
					<p class="field-error pv-settings-error" role="alert">
						{error}
					</p>
				)}
			</div>

			<section class={`pv-section${keysOpen ? " open" : ""}`}>
				<button type="button" class="pv-section-h" aria-expanded={keysOpen} onClick={() => setKeysOpen((value) => !value)}>
					<Icon class="pv-section-chevron" name="chevronRight" size={14} />
					<span class="pv-section-title">Keys</span>
					<span class="pv-section-summary">{props.accounts.length.toLocaleString()}</span>
					<span class="pv-counts">
						<Chip tone="ok">{h.healthy.toLocaleString()} healthy</Chip>
						{h.failed > 0 && <Chip tone="bad">{h.failed} failed</Chip>}
						{h.benched > 0 && <Chip tone="warn">{h.benched} benched</Chip>}
						{h.broken > 0 && <Chip tone="bad">{h.broken} broken</Chip>}
						{h.off > 0 && <Chip>{h.off} off</Chip>}
					</span>
				</button>
				{keysOpen && <AccountList tests={props.tests} active={p.enabled} accounts={props.accounts} now={props.now} onChanged={props.onChanged} onAdd={props.onAddAccount} />}
			</section>
			<ProviderModels provider={p} onChanged={props.onChanged} />
		</Card>
	);
}
