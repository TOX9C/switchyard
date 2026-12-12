import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { callToListItem, listCalls, subscribeLogs } from "../api/logs.ts";
import { getOverview } from "../api/overview.ts";
import { getQuota } from "../api/quota.ts";
import { getUsage } from "../api/usage.ts";
import { clearAccountBench, clearAllAccountBenches, clearModelBench } from "../api/providers.ts";
import type { Call, CallListItem, OverviewResponse, QuotaSnapshot, UsageReport } from "../api/types.ts";
import { Button, Chip, ChipButton, Icon, Page, StatusDot, toast } from "../components.tsx";
import { formatCount, formatTokens, UNKNOWN } from "../format.ts";
import { accountHealth, attentionItems, dismissAttentionNotices, poolHealth, pruneDismissedNotices } from "./overview-model.ts";
import type { AttentionItem } from "./overview-model.ts";
import { AttentionSheet, attentionLabel, InlineError, QuotaHealth, RecentCalls, StatTile } from "./overview-parts.tsx";
import { quotaNow } from "./quotas-model.ts";

const RECENT_CALLS = 8;
const REFRESH_MS = 60_000;

function message(e: unknown, fallback: string): string {
	return e instanceof Error && e.message !== "" ? e.message : fallback;
}

function formatUsd(usd: number | null): string {
	if (usd === null || !Number.isFinite(usd)) return UNKNOWN;
	if (usd !== 0 && Math.abs(usd) < 0.01) return "<$0.01";
	return `$${usd.toFixed(2)}`;
}

function benchText(accounts: number, models: number): string {
	const parts = [accounts > 0 || models === 0 ? `${accounts} account${accounts === 1 ? "" : "s"}` : "", models > 0 ? `${models} model${models === 1 ? "" : "s"}` : ""];
	return `${parts.filter(Boolean).join(" · ")} benched`;
}

function isLive(c: Call): boolean {
	return c.state === "pending" || c.state === "streaming";
}

type Errors = { overview: string | null; quota: string | null; calls: string | null };
const NO_ERRORS: Errors = { overview: null, quota: null, calls: null };

export function OverviewScreen(): JSX.Element {
	const [overview, setOverview] = useState<OverviewResponse | null>(null);
	const [quota, setQuota] = useState<QuotaSnapshot | null>(null);
	const [usageToday, setUsageToday] = useState<UsageReport | null>(null);
	const [usage24h, setUsage24h] = useState<UsageReport | null>(null);
	const [calls, setCalls] = useState<CallListItem[] | null>(null);
	const [live, setLive] = useState<ReadonlyMap<string, Call>>(new Map());
	const [streaming, setStreaming] = useState(true);
	const [errors, setErrors] = useState<Errors>(NO_ERRORS);
	const [now, setNow] = useState(() => Date.now());
	const [clearing, setClearing] = useState<string | null>(null);
	const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
	const [sheetOpen, setSheetOpen] = useState(false);

	const fail = (key: keyof Errors, fallback: string) => (e: unknown) =>
		setErrors((prev) => ({ ...prev, [key]: message(e, fallback) }));
	const ok = (key: keyof Errors) => setErrors((prev) => (prev[key] === null ? prev : { ...prev, [key]: null }));

	const load = useCallback(() => {
		setNow(Date.now());
		getOverview()
			.then((o) => {
				setOverview(o);
				ok("overview");
			})
			.catch(fail("overview", "Couldn't load the overview."));
		getQuota()
			.then((q) => {
				setQuota(q);
				ok("quota");
			})
			.catch(fail("quota", "Couldn't load quota."));
		listCalls({ includeFacets: false, limit: RECENT_CALLS, sort: "time", order: "desc" })
			.then((page) => {
				setCalls(page.calls);
				ok("calls");
			})
			.catch(fail("calls", "Couldn't load recent calls."));
		// Usage only feeds cost and sparklines; tiles fall back to "—".
		getUsage("today").then(setUsageToday).catch(() => {});
		getUsage("24h").then(setUsage24h).catch(() => {});
	}, []);

	useEffect(() => {
		load();
		const t = setInterval(load, REFRESH_MS);
		return () => clearInterval(t);
	}, [load]);

	useEffect(
		() =>
			subscribeLogs({
				onUpsert: (call) => {
					setStreaming(true);
					setLive((m) => {
						if (isLive(call) === m.has(call.id)) return m;
						const next = new Map(m);
						if (isLive(call)) next.set(call.id, call);
						else next.delete(call.id);
						return next;
					});
					if (isLive(call)) return;
					const item = callToListItem(call, Date.now());
					setCalls((prev) => {
						const rest = (prev ?? []).filter((c) => c.id !== call.id);
						return [item, ...rest].sort((a, b) => b.startedAt - a.startedAt).slice(0, RECENT_CALLS);
					});
				},
				onDelete: (ids) => {
					const gone = new Set(ids);
					setCalls((prev) => prev?.filter((c) => !gone.has(c.id)) ?? prev);
					setLive((m) => (ids.some((id) => m.has(id)) ? new Map([...m].filter(([id]) => !gone.has(id))) : m));
				},
				onError: () => setStreaming(false),
				onResync: () => {
					setStreaming(true);
					setLive(new Map());
					load();
				},
			}),
		[load],
	);

	const rows = useMemo(() => {
		if (calls === null) return null;
		const fetched = new Set(calls.map((c) => c.id));
		const running = [...live.values()].filter((c) => !fetched.has(c.id)).map((c) => callToListItem(c, now));
		return [...running, ...calls].sort((a, b) => b.startedAt - a.startedAt).slice(0, RECENT_CALLS);
	}, [calls, live, now]);

	const allAttention = useMemo(() => (overview === null ? [] : attentionItems(overview, now)), [overview, now]);
	const attention = useMemo(() => allAttention.filter((item) => !dismissed.has(item.key)), [allAttention, dismissed]);

	useEffect(() => {
		setDismissed((prev) => {
			const next = pruneDismissedNotices(allAttention, prev);
			return next.size === prev.size ? prev : next;
		});
	}, [allAttention]);

	useEffect(() => {
		if (attention.length === 0) setSheetOpen(false);
	}, [attention.length]);

	const quotaTime = quotaNow(quota, now);
	const pools = useMemo(() => (quota === null ? null : poolHealth(quota.pools, quotaTime)), [quota, quotaTime]);
	const accounts = useMemo(() => (quota === null ? null : accountHealth(quota.accounts, quotaTime)), [quota, quotaTime]);

	const clearBench = async (item: AttentionItem) => {
		if (item.accountId === undefined) return;
		const accountId = item.accountId;
		setClearing(item.key);
		try {
			await (item.model === undefined ? clearAccountBench(accountId) : clearModelBench(accountId, item.model));
			toast("Bench cleared");
			load();
		} catch (e) {
			toast(message(e, "Couldn't clear the bench"), "bad");
		} finally {
			setClearing(null);
		}
	};

	const clearAll = async () => {
		setClearing("all");
		try {
			await clearAllAccountBenches();
			setDismissed((prev) => dismissAttentionNotices(attention, prev));
			toast("Benches cleared; notices dismissed");
			load();
		} catch (e) {
			toast(message(e, "Couldn't clear all attention items"), "bad");
		} finally {
			setClearing(null);
		}
	};

	const series = usage24h?.series ?? [];
	const today = overview?.today ?? null;
	const cost = usageToday?.totals.cost ?? null;
	const benched = overview === null ? 0 : overview.accounts.benched.length;
	const modelsBenched = overview === null ? 0 : overview.accounts.modelBenches.length;
	const attentionTone = attention.some((i) => i.tone === "bad") ? "bad" : "warn";
	const failedLastHour = overview?.failedCalls.lastHour ?? null;

	return (
		<Page
			title="Overview"
			subtitle={new Date(now).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}
			accessory={
				overview === null ? undefined : attention.length === 0 ? (
					<Chip>All systems normal</Chip>
				) : (
					<ChipButton tone={attentionTone} expanded={sheetOpen} onClick={() => setSheetOpen(true)}>
						<StatusDot tone={attentionTone} />
						{attentionLabel(attention.length)}
						<Icon name="chevronRight" size={11} />
					</ChipButton>
				)
			}
			actions={
				<Button variant="primary" href="#/providers?add=1">
					<Icon name="plus" size={13} />
					Add provider
				</Button>
			}
		>
			{errors.overview !== null && <InlineError message={errors.overview} onRetry={load} />}

			<div class="ov-stats">
				<StatTile
					label="Requests today"
					value={today === null ? null : formatCount(today.requests)}
					detail={today === null ? "" : today.failures === 0 ? "none failed" : `${formatCount(today.failures)} failed`}
					spark={series.map((p) => p.requests)}
				/>
				<StatTile
					label="Tokens today"
					value={today === null ? null : formatTokens(today.totalTokens)}
					detail={today === null ? "" : `${formatTokens(today.inputTokens)} in · ${formatTokens(today.outputTokens)} out`}
					spark={series.map((p) => p.inputTokens + p.outputTokens)}
					sparkColor="var(--teal)"
				/>
				<StatTile
					label="Estimated cost"
					value={usageToday === null && today === null ? null : formatUsd(cost?.usd ?? null)}
					detail={cost !== null && cost.unpricedTokens > 0 ? `${formatTokens(cost.unpricedTokens)} tokens unpriced` : "today, at current rates"}
				/>
				<StatTile
					label="Failures, last hour"
					value={failedLastHour === null ? null : formatCount(failedLastHour)}
					tone={failedLastHour !== null && failedLastHour > 0 ? "bad" : undefined}
					detail={
						overview === null ? (
							""
						) : benched + modelsBenched === 0 ? (
							benchText(0, 0)
						) : (
							<button type="button" class="ov-stat-link" aria-haspopup="dialog" aria-expanded={sheetOpen} onClick={() => setSheetOpen(true)}>
								{benchText(benched, modelsBenched)} ›
							</button>
						)
					}
					spark={series.map((p) => p.failures)}
					sparkColor="var(--red)"
				/>
			</div>

			<div class="ov-cols">
				<RecentCalls calls={rows} streaming={streaming} now={now} error={errors.calls} onRetry={load} />
				<QuotaHealth pools={pools} accounts={accounts} now={quotaTime} error={errors.quota} onRetry={load} />
			</div>
			<AttentionSheet
				open={sheetOpen}
				onClose={() => setSheetOpen(false)}
				items={attention}
				busy={clearing}
				onClear={(i) => void clearBench(i)}
				onClearAll={() => void clearAll()}
			/>
		</Page>
	);
}
