import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getQuota, refreshQuota } from "../api/quota.ts";
import type { PoolProjection, QuotaSnapshot } from "../api/types.ts";
import { Button, Card, Chip, EmptyState, Icon, Page, PopUpButton, providerLabel, SegmentedControl, Skeleton, toast } from "../components.tsx";
import { formatRelative } from "../format.ts";
import { Banner } from "./usage-banner.tsx";
import { AccountCard } from "./quotas-accounts.tsx";
import { accountLevels, groupByProvider, healthCounts } from "./quotas-model.ts";
import { PoolCard } from "./quotas-pool.tsx";
import { ProviderSection } from "./quotas-section.tsx";

const OPEN_KEY = "switchyard.quotas.open";
const TICK_MS = 30_000;

const VIEWS = [
	{ value: "pools", label: "Pools" },
	{ value: "accounts", label: "Accounts" },
] as const;
type View = (typeof VIEWS)[number]["value"];

function poolKey(pool: PoolProjection): string {
	return `${pool.providerId}:${pool.pool}`;
}

function sectionKey(providerId: string): string {
	return `section:${providerId}`;
}

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function loadOpenMap(): Record<string, boolean> {
	try {
		const raw = localStorage.getItem(OPEN_KEY);
		if (raw === null) return {};
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
		const out: Record<string, boolean> = {};
		for (const [k, v] of Object.entries(parsed)) if (typeof v === "boolean") out[k] = v;
		return out;
	} catch {
		return {};
	}
}

function saveOpenMap(map: Record<string, boolean>): void {
	try {
		localStorage.setItem(OPEN_KEY, JSON.stringify(map));
	} catch {
		// Storage unavailable (private mode); open state just won't persist.
	}
}

// Ticks so reset countdowns stay current without refetching.
function useNow(ms: number): number {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), ms);
		return () => clearInterval(id);
	}, [ms]);
	return now;
}

function Summary(props: { pools: readonly PoolProjection[]; label?: string }): JSX.Element {
	const c = healthCounts(props.pools);
	return (
		<div class="q-summary" aria-label={props.label ?? "Pool health"}>
			<Chip tone="ok">{c.healthy} healthy</Chip>
			{c.low > 0 && <Chip tone="warn">{c.low} low</Chip>}
			{c.exhausted > 0 && <Chip tone="bad">{c.exhausted} exhausted</Chip>}
		</div>
	);
}

function LoadingState(): JSX.Element {
	return (
		<div class="q-grid">
			{Array.from({ length: 4 }, (_, i) => (
				<Card key={i}>
					<Skeleton rows={5} height={14} />
				</Card>
			))}
		</div>
	);
}

export function QuotasScreen(): JSX.Element {
	const [snapshot, setSnapshot] = useState<QuotaSnapshot | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [view, setView] = useState<View>("pools");
	const [providerFilter, setProviderFilter] = useState("");
	const [openMap, setOpenMap] = useState<Record<string, boolean>>(loadOpenMap);
	const [nonce, setNonce] = useState(0);
	const now = useNow(TICK_MS);

	useEffect(() => {
		const ac = new AbortController();
		getQuota(ac.signal)
			.then((s) => {
				setSnapshot(s);
				setError(null);
			})
			.catch((e: unknown) => {
				if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "Could not load quotas");
			});
		return () => ac.abort();
	}, [nonce]);

	const providers = useMemo(() => {
		const set = new Set<string>();
		for (const p of snapshot?.pools ?? []) set.add(p.providerId);
		for (const a of snapshot?.accounts ?? []) set.add(a.providerId);
		return [...set].sort();
	}, [snapshot]);

	const labels = useMemo(() => new Map((snapshot?.accounts ?? []).map((a) => [a.accountId, a.label ?? a.accountId])), [snapshot]);
	const match = (providerId: string) => providerFilter === "" || providerId === providerFilter;
	const pools = (snapshot?.pools ?? []).filter((p) => match(p.providerId));
	const accounts = (snapshot?.accounts ?? [])
		.filter((a) => match(a.providerId))
		.sort((a, b) => (a.label ?? a.accountId).localeCompare(b.label ?? b.accountId));
	const latest = (snapshot?.accounts ?? []).reduce((m, a) => Math.max(m, a.latestAt), 0);

	const onRefresh = async () => {
		setRefreshing(true);
		try {
			const res = await refreshQuota();
			setSnapshot(res);
			setError(null);
			const base = `Sampled ${res.accountsSampled} accounts, ${res.windows} windows`;
			if (res.errors.length > 0) toast(`${base}. ${res.errors.length} failed: ${res.errors[0]!.error}`, "bad");
			else toast(base);
		} catch (e) {
			toast(e instanceof Error ? `Sampling failed: ${e.message}` : "Sampling failed", "bad");
		} finally {
			setRefreshing(false);
		}
	};

	const toggleOpen = (key: string, open: boolean) => {
		const next = { ...openMap, [key]: !open };
		setOpenMap(next);
		saveOpenMap(next);
	};
	const sectionOpen = (providerId: string) => openMap[sectionKey(providerId)] ?? true;
	const poolGroups = groupByProvider(pools, providerLabel);
	const accountGroups = groupByProvider(accounts, providerLabel);
	const accountsIn = (providerId: string) => (snapshot?.accounts ?? []).filter((a) => a.providerId === providerId).length;

	const subtitle =
		snapshot === null
			? undefined
			: `${pools.length} pool${pools.length === 1 ? "" : "s"} across ${accounts.length} account${accounts.length === 1 ? "" : "s"}${latest > 0 ? ` · sampled ${formatRelative(latest, now)}` : ""}`;

	return (
		<Page
			title="Quotas"
			subtitle={subtitle}
			accessory={snapshot !== null && pools.length > 0 ? <Summary pools={pools} /> : undefined}
			actions={
				<>
					<SegmentedControl label="View" options={VIEWS} value={view} onChange={setView} />
					{providers.length > 1 && (
						<PopUpButton label="Provider" value={providerFilter} onChange={setProviderFilter} active={providerFilter !== ""}>
							<option value="">All providers</option>
							{providers.map((p) => (
								<option key={p} value={p}>{providerLabel(p)}</option>
							))}
						</PopUpButton>
					)}
					<Button variant="primary" size="sm" onClick={() => void onRefresh()} disabled={refreshing} title="Sample every account's quota now">
						<Icon name="refresh" size={12} /> {refreshing ? "Sampling…" : "Sample now"}
					</Button>
				</>
			}
		>
			{error !== null && (
				<Banner tone="bad" action={<Button size="sm" onClick={() => setNonce((n) => n + 1)}>Retry</Button>}>
					Couldn't load quotas. {error}
				</Banner>
			)}

			{snapshot === null && error === null && <LoadingState />}
			{snapshot !== null && pools.length === 0 && accounts.length === 0 && (
				<Card>
					<EmptyState
						icon="quota"
						title="No quota data yet"
						sub="Pools appear once the sampler records quota windows for an account."
						action={<Button onClick={() => void onRefresh()} disabled={refreshing}>Sample now</Button>}
					/>
				</Card>
			)}

			{snapshot !== null && view === "pools" && pools.length > 0 && (
				<div class="q-sections">
					{poolGroups.map((g) => {
						const open = sectionOpen(g.providerId);
						return (
							<ProviderSection
								key={g.providerId}
								providerId={g.providerId}
								detail={`${plural(g.items.length, "pool")} · ${plural(accountsIn(g.providerId), "account")}`}
								accessory={<Summary pools={g.items} label={`${providerLabel(g.providerId)} pool health`} />}
								open={open}
								onToggle={() => toggleOpen(sectionKey(g.providerId), open)}
							>
								<div class="q-grid">
									{g.items.map((p) => {
										const key = poolKey(p);
										const levels = accountLevels(p.accounts);
										const historyOpen = openMap[key] ?? levels.low + levels.out > 0;
										return <PoolCard key={key} pool={p} labels={labels} now={now} historyOpen={historyOpen} onToggleHistory={() => toggleOpen(key, historyOpen)} />;
									})}
								</div>
							</ProviderSection>
						);
					})}
				</div>
			)}
			{snapshot !== null && view === "accounts" && accounts.length > 0 && (
				<div class="q-sections">
					{accountGroups.map((g) => {
						const open = sectionOpen(g.providerId);
						return (
							<ProviderSection
								key={g.providerId}
								providerId={g.providerId}
								detail={plural(g.items.length, "account")}
								open={open}
								onToggle={() => toggleOpen(sectionKey(g.providerId), open)}
							>
								<div class="q-grid">
									{g.items.map((a) => (
										<AccountCard key={a.accountId} account={a} now={now} />
									))}
								</div>
							</ProviderSection>
						);
					})}
				</div>
			)}
		</Page>
	);
}
