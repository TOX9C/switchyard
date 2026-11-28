import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { subscribeLogs } from "../api/logs.ts";
import { getOverview } from "../api/overview.ts";
import type {
	OverviewBenchEntry,
	OverviewExhaustedPool,
	OverviewFailedCall,
	OverviewModelBenchEntry,
	OverviewResponse,
} from "../api/types.ts";
import { Card, CardHeader, Empty, Icon, ProviderLogo } from "../components.tsx";
import { formatCount, formatPercent, formatRelative, formatTokens } from "../format.ts";

function BenchRow(props: { item: OverviewBenchEntry | OverviewModelBenchEntry; tone: "bad" | "low" }): JSX.Element {
	const model = "model" in props.item ? props.item.model : null;
	return (
		<div class="problem">
			<span class={`dot ${props.tone}`} />
			<ProviderLogo id={props.item.provider} size={18} />
			<span class="p-name">{props.item.label}</span>
			<span class="p-meta">
				{props.item.provider}
				{model !== null && ` · ${model}`}
				{props.item.reason !== null && ` · ${props.item.reason}`}
				{` · until ${formatRelative(props.item.until, Date.now())}`}
			</span>
			<span class="spacer" />
		</div>
	);
}

function FailedCallRow(props: { item: OverviewFailedCall }): JSX.Element {
	const c = props.item;
	const meta = [
		c.provider,
		c.accountLabel,
		c.status !== null ? `HTTP ${c.status}` : null,
		c.failure,
		c.errorSummary,
		formatRelative(c.startedAt, Date.now()),
	].filter((part): part is string => part !== null && part !== "");
	return (
		<div class="problem">
			<span class="dot bad" />
			<ProviderLogo id={c.provider} size={18} />
			<span class="p-name mono">{c.model}</span>
			<span class="p-meta">{meta.join(" · ")}</span>
			<span class="spacer" />
		</div>
	);
}

function PoolRow(props: { item: OverviewExhaustedPool }): JSX.Element {
	const p = props.item;
	const meta = [
		p.providerId,
		p.accountLabel ?? p.accountId,
		p.model,
		p.usedFraction !== null ? `${formatPercent(p.usedFraction)} used` : null,
		p.resetAt !== null ? `resets ${formatRelative(p.resetAt, Date.now())}` : null,
	].filter((part): part is string => part !== null && part !== "");
	return (
		<div class="problem">
			<span class="dot low" />
			<ProviderLogo id={p.providerId} size={18} />
			<span class="p-name mono">{p.pool}</span>
			<span class="p-meta">{meta.join(" · ")}</span>
			<span class="spacer" />
		</div>
	);
}

function ProblemCard(props: {
	title: string;
	count: number;
	empty: string;
	children: ComponentChildren;
}): JSX.Element {
	return (
		<Card>
			<CardHeader title={props.title} sub={props.count === 0 ? props.empty : `${props.count} item${props.count === 1 ? "" : "s"}`} />
			{props.count === 0 ? (
				<div class="ok-banner"><Icon name="check" size={15} /> {props.empty}</div>
			) : (
				<div class="problem-list">{props.children}</div>
			)}
		</Card>
	);
}

export function OverviewScreen(): JSX.Element {
	const [data, setData] = useState<OverviewResponse | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [inFlight, setInFlight] = useState(0);

	useEffect(() => {
		getOverview()
			.then(setData)
			.catch((e) => setError(e instanceof Error ? e.message : "failed to load overview"));
	}, []);

	// Live pill: count of pending/streaming calls from the log stream.
	const liveIds = useRef(new Set<string>());
	useEffect(() => {
		const unsub = subscribeLogs({
			onUpsert: (call) => {
				const live = call.state === "pending" || call.state === "streaming";
				const had = liveIds.current.has(call.id);
				if (live && !had) {
					liveIds.current.add(call.id);
					setInFlight(liveIds.current.size);
				} else if (!live && had) {
					liveIds.current.delete(call.id);
					setInFlight(liveIds.current.size);
				}
			},
			onDelete: (ids) => {
				let changed = false;
				for (const id of ids) if (liveIds.current.delete(id)) changed = true;
				if (changed) setInFlight(liveIds.current.size);
			},
		});
		return unsub;
	}, []);

	const problemCount = data === null
		? 0
		: data.accounts.broken.length +
			data.accounts.benched.length +
			data.accounts.modelBenches.length +
			data.failedCalls.latest.length +
			data.exhaustedPools.length;

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Overview</h1>
					<p class="page-sub">{new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}</p>
				</div>
				{inFlight > 0 && <span class="chip chip-live"><span class="live-dot live" />{inFlight} in flight</span>}
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{data === null && error === null && <Empty title="Loading…" />}

			{data !== null && (
				<>
					{problemCount === 0 ? (
						<div class="ok-banner" style={{ padding: "6px 0" }}>
							<Icon name="check" size={17} /> All clear — no broken accounts, benches, recent failures or exhausted pools.
						</div>
					) : (
						<div class="grid-2">
							<ProblemCard title="Broken accounts" count={data.accounts.broken.length} empty="No broken accounts">
								{data.accounts.broken.map((b) => <BenchRow key={b.accountId} item={b} tone="bad" />)}
							</ProblemCard>
							<ProblemCard title="Benched accounts" count={data.accounts.benched.length} empty="Nothing benched">
								{data.accounts.benched.map((b) => <BenchRow key={b.accountId} item={b} tone="low" />)}
							</ProblemCard>
							<ProblemCard title="Model benches" count={data.accounts.modelBenches.length} empty="No model benches">
								{data.accounts.modelBenches.map((b) => <BenchRow key={`${b.accountId}:${b.model}`} item={b} tone="low" />)}
							</ProblemCard>
							<ProblemCard title="Failed requests · last hour" count={data.failedCalls.lastHour} empty="No failures in the last hour">
								{data.failedCalls.latest.map((c) => <FailedCallRow key={c.id} item={c} />)}
							</ProblemCard>
							<ProblemCard title="Exhausted pools" count={data.exhaustedPools.length} empty="No exhausted pools">
								{data.exhaustedPools.map((p) => <PoolRow key={`${p.providerId}:${p.accountId}:${p.pool}`} item={p} />)}
							</ProblemCard>
						</div>
					)}

					<div class="tiles">
						<div class="tile">
							<div class="tile-k">Requests today</div>
							<div class="tile-v">{formatCount(data.today.requests)}</div>
							<div class="tile-s">{data.today.failures} failed today · {data.failedCalls.lastHour} failed in the last hour</div>
						</div>
						<div class="tile">
							<div class="tile-k">Tokens today</div>
							<div class="tile-v">{formatTokens(data.today.totalTokens)}</div>
							<div class="tile-s">{formatTokens(data.today.inputTokens)} in · {formatTokens(data.today.outputTokens)} out</div>
						</div>
					</div>
				</>
			)}
		</div>
	);
}
