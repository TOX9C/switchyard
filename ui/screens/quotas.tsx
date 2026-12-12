import { useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getQuota, refreshQuota } from "../api/quota.ts";
import type { PoolProjection, QuotaSnapshot } from "../api/types.ts";
import { Button, Card, Chip, EmptyState, Icon, Page, PopoverChip, providerLabel, Skeleton, toast } from "../components.tsx";
import { formatRelative } from "../format.ts";
import { Banner } from "./usage-banner.tsx";
import { AccountTables } from "./quotas-accounts.tsx";
import { PoolCard } from "./quotas-card.tsx";
import { accountGroups, dateWindow, healthCounts, parsePrefs, poolName, providerTabs, quotaNow, type ViewPrefs } from "./quotas-model.ts";
import { ProviderTabs, QuotaToolbar } from "./quotas-toolbar.tsx";

const PREFS_KEY = "switchyard.quotas.view";
const TICK_MS = 30_000;
const CARDS_ID = "q-cards";

function loadPrefs(): ViewPrefs {
	try {
		const raw = localStorage.getItem(PREFS_KEY);
		return parsePrefs(raw === null ? null : JSON.parse(raw));
	} catch {
		return parsePrefs(null);
	}
}

function savePrefs(prefs: ViewPrefs): void {
	try {
		localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
	} catch {
		// Storage unavailable (private mode); the view just won't persist.
	}
}

// Ticks so countdowns and the forecast's start stay current without refetching.
function useNow(ms: number): number {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), ms);
		return () => clearInterval(id);
	}, [ms]);
	return now;
}

function Summary(props: {
	pools: readonly PoolProjection[];
	unsampled: readonly string[];
	now: number;
	refreshing: boolean;
	onRefresh: () => void;
}): JSX.Element {
	const c = healthCounts(props.pools, props.now);
	const n = props.unsampled.length;
	return (
		<div class="q-summary" aria-label="Pool health">
			{props.pools.length > 0 && <Chip tone="ok">{c.healthy} healthy</Chip>}
			{c.low > 0 && <Chip tone="warn">{c.low} low</Chip>}
			{c.exhausted > 0 && <Chip tone="bad">{c.exhausted} exhausted</Chip>}
			{c.stale > 0 && <Chip tone="warn">{c.stale} stale</Chip>}
			{n > 0 && (
				<PopoverChip label="Accounts not sampled" chip={<>{n} not sampled<Icon name="chevronDown" size={11} /></>}>
					<span>No quota snapshot yet for {props.unsampled.join(", ")}.</span>
					<Button size="sm" onClick={props.onRefresh} disabled={props.refreshing}>
						{props.refreshing ? "Sampling…" : "Sample now"}
					</Button>
				</PopoverChip>
			)}
		</div>
	);
}

function LoadingState(): JSX.Element {
	return (
		<div class="q-cards">
			{Array.from({ length: 2 }, (_, i) => (
				<Card key={i}>
					<Skeleton rows={6} height={16} />
				</Card>
			))}
		</div>
	);
}

function byDisplayName(a: PoolProjection, b: PoolProjection): number {
	return (
		providerLabel(a.providerId).localeCompare(providerLabel(b.providerId)) ||
		poolName(a.pool, a.providerId).localeCompare(poolName(b.pool, b.providerId))
	);
}

export function QuotasScreen(): JSX.Element {
	const [snapshot, setSnapshot] = useState<QuotaSnapshot | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [samplingTab, setSamplingTab] = useState<string | null>(null);
	const refreshing = samplingTab !== null;
	const [prefs, setPrefs] = useState<ViewPrefs>(loadPrefs);
	const [shift, setShift] = useState(0);
	const [nonce, setNonce] = useState(0);
	const now = quotaNow(snapshot, useNow(TICK_MS));

	useEffect(() => {
		const ac = new AbortController();
		getQuota(prefs.burnHours, ac.signal)
			.then((s) => {
				// An earlier load can finish after a manual refresh.
				setSnapshot((prev) => prev !== null && prev.now > s.now ? prev : s);
				setError(null);
			})
			.catch((e: unknown) => {
				if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "Could not load quotas");
			});
		return () => ac.abort();
	}, [nonce, prefs.burnHours]);

	useEffect(() => savePrefs(prefs), [prefs]);
	const onPrefs = (patch: Partial<ViewPrefs>) => setPrefs((prev) => ({ ...prev, ...patch }));

	const allPools = snapshot?.pools ?? [];
	const allAccounts = snapshot?.accounts ?? [];
	const tabs = useMemo(() => providerTabs(allPools, allAccounts, providerLabel), [snapshot]);
	const tab = tabs.some((t) => t.providerId === prefs.tab) ? prefs.tab : "";
	const pools = allPools.filter((p) => tab === "" || p.providerId === tab).sort(byDisplayName);
	const accounts = allAccounts.filter((a) => tab === "" || a.providerId === tab);
	const accountCount = accounts.length;
	const unsampled = accounts.filter((a) => a.latestAt === null).map((a) => a.label ?? a.accountId);
	const groups = useMemo(() => accountGroups(allAccounts, tab, providerLabel, now), [snapshot, tab, now]);
	const labels = useMemo(() => new Map(allAccounts.map((a) => [a.accountId, a.label ?? a.accountId])), [snapshot]);
	const latest = accounts.reduce((m, a) => Math.max(m, a.latestAt ?? 0), 0);
	const range = useMemo(() => dateWindow(now, shift), [now, shift]);
	// Stats look at least as far ahead as the default window, so paging back
	// does not shorten "Pool empty" and friends.
	const horizon = Math.max(range.end, dateWindow(now, 0).end);

	const onRefresh = async () => {
		setSamplingTab(tab);
		try {
			const res = await refreshQuota(prefs.burnHours, tab === "" ? undefined : tab);
			setSnapshot(res);
			setError(null);
			const base = `${res.joined ? "Shared sample completed. " : ""}Sampled ${res.accountsSampled} ${tab === "" ? "" : `${providerLabel(tab)} `}account${res.accountsSampled === 1 ? "" : "s"}, ${res.windows} windows`;
			if (res.status === "busy") toast("Quota sampling is already running.");
			else if (res.status === "failed") toast("Quota sampling failed. Showing the last recorded data.", "bad");
			else if (res.errors.length > 0) toast(`${base}. ${res.errors.length} failed: ${res.errors[0]!.error}`, "bad");
			else toast(base);
		} catch (e) {
			toast(e instanceof Error ? `Sampling failed: ${e.message}` : "Sampling failed", "bad");
		} finally {
			setSamplingTab(null);
		}
	};

	const sampled = now - latest < 1000 ? "just now" : formatRelative(latest, now);
	const subtitle =
		snapshot === null
			? undefined
			: `${pools.length} pool${pools.length === 1 ? "" : "s"} across ${accountCount} account${accountCount === 1 ? "" : "s"}${latest > 0 ? ` · sampled ${sampled}` : ""}`;

	return (
		<Page
			title="Quotas"
			subtitle={subtitle}
			accessory={
				snapshot !== null && (pools.length > 0 || unsampled.length > 0) ? (
					<Summary pools={pools} unsampled={unsampled} now={now} refreshing={refreshing} onRefresh={() => void onRefresh()} />
				) : undefined
			}
			actions={
				<Button variant="primary" size="sm" onClick={() => void onRefresh()} disabled={refreshing} title={tab === "" ? "Sample every account's quota now" : `Sample ${providerLabel(tab)} quotas now`}>
					<Icon name="refresh" size={12} /> {refreshing ? "Sampling…" : "Sample now"}
				</Button>
			}
		>
			{error !== null && (
				<Banner tone="bad" action={<Button size="sm" onClick={() => setNonce((n) => n + 1)}>Retry</Button>}>
					Couldn't load quotas. {error}
				</Banner>
			)}

			{accounts.map(({ accountId, providerId, label, sampleFailure, latestAt }) => sampleFailure && (
				<Banner key={accountId} tone="bad" action={
					<Button size="sm" href={`#/providers?p=${encodeURIComponent(providerId)}`}>Test account</Button>
				}>
					<strong>{label || accountId}</strong> · {sampleFailure.count} failed quota {sampleFailure.count === 1 ? "check" : "checks"} ({sampleFailure.category}).
					{" "}{latestAt === null ? "No successful sample yet." : `Last successful sample ${formatRelative(latestAt, now)}.`}
				</Banner>
			))}
			{snapshot === null && error === null && <LoadingState />}
			{snapshot !== null && allPools.length === 0 && allAccounts.length === 0 && (
				<Card>
					<EmptyState
						icon="quota"
						title="No quota data yet"
						sub="Pools appear once the sampler records quota windows for an account."
						action={<Button onClick={() => void onRefresh()} disabled={refreshing}>Sample now</Button>}
					/>
				</Card>
			)}

			{snapshot !== null && tabs.length > 0 && (
				<div class="q-controls">
					<ProviderTabs tabs={tabs} total={allAccounts.length} value={tab} onChange={(t) => onPrefs({ tab: t })} controls={CARDS_ID} />
					<QuotaToolbar prefs={prefs} onPrefs={onPrefs} window={range} shift={shift} onShift={setShift} />
				</div>
			)}
			{snapshot !== null && tabs.length > 0 && (
				<div class="q-cards" id={CARDS_ID}>
					{pools.map((p) => (
						<PoolCard key={`${p.providerId}:${p.pool}`} pool={p} labels={labels} now={now} shift={shift} horizon={horizon} prefs={prefs} />
					))}
					{pools.length === 0 && (
						<Card>
							<EmptyState icon="quota" title={`No pools for ${providerLabel(tab)} yet`} sub="Its accounts have not reported a quota window." />
						</Card>
					)}
				</div>
			)}
			{snapshot !== null && groups.length > 0 && <AccountTables groups={groups} now={now} samplingTab={samplingTab} />}
		</Page>
	);
}
