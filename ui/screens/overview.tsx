import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { subscribeLogs } from "../api/logs.ts";
import { getOverview } from "../api/overview.ts";
import type { OverviewResponse } from "../api/types.ts";
import { Card, CardHeader, Empty, Icon, ProviderMark } from "../components.tsx";
import { isRecord } from "../api/http.ts";
import { formatCount, formatRelative, formatTokens, UNKNOWN } from "../format.ts";

// Defensive summaries for the parallel-worker overview payload: items are
// records whose exact fields land with /api/overview; we read common keys.
function pickString(item: Record<string, unknown>, keys: string[]): string | null {
	for (const k of keys) {
		const v = item[k];
		if (typeof v === "string" && v !== "") return v;
		if (typeof v === "number") return String(v);
	}
	return null;
}

function ProblemRow(props: { item: unknown; tone: "bad" | "low" }): JSX.Element {
	const rec = isRecord(props.item) ? props.item : {};
	const name =
		pickString(rec, ["label", "name", "accountLabel", "email"]) ??
		pickString(rec, ["accountId", "id", "providerId", "pool", "model"]) ??
		"item";
	const metaParts: string[] = [];
	const provider = pickString(rec, ["providerId", "provider"]);
	const model = pickString(rec, ["model"]);
	const reason = pickString(rec, ["reason", "error", "errorSummary", "failure", "summary"]);
	const until = typeof rec.until === "number" ? rec.until : typeof rec.resetAt === "number" ? rec.resetAt : null;
	if (provider !== null) metaParts.push(provider);
	if (model !== null) metaParts.push(model);
	if (reason !== null) metaParts.push(reason);
	if (until !== null) metaParts.push(`until ${formatRelative(until, Date.now())}`);
	return (
		<div class="problem">
			<span class={`dot ${props.tone}`} />
			{provider !== null && <ProviderMark id={provider} />}
			<span class="p-name">{name}</span>
			<span class="p-meta">{metaParts.join(" · ")}</span>
			<span class="spacer" />
		</div>
	);
}

function ProblemCard(props: { title: string; icon: string; items: unknown[]; tone: "bad" | "low"; empty?: string }): JSX.Element {
	return (
		<Card>
			<CardHeader title={props.title} sub={props.items.length === 0 ? props.empty : `${props.items.length} item${props.items.length === 1 ? "" : "s"}`} />
			{props.items.length === 0 ? (
				<div class="ok-banner"><Icon name="check" size={15} /> {props.empty ?? "None"}</div>
			) : (
				<div class="problem-list">
					{props.items.map((item, i) => <ProblemRow key={i} item={item} tone={props.tone} />)}
				</div>
			)}
		</Card>
	);
}

function tokenTotal(tokens: unknown): string {
	if (typeof tokens === "number" && Number.isFinite(tokens)) return formatTokens(tokens);
	if (isRecord(tokens)) {
		const total = tokens.total;
		if (typeof total === "number") return formatTokens(total);
		const parts = ["input", "output", "uncached", "cacheRead", "cacheWrite", "reasoning", "nonReasoning"]
			.map((k) => (typeof tokens[k] === "number" ? tokens[k] as number : 0));
		return formatTokens(parts.reduce((a, b) => a + b, 0));
	}
	return UNKNOWN;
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

	const problemCount =
		(data?.brokenAccounts.length ?? 0) +
		(data?.benchedAccounts.length ?? 0) +
		(data?.failedLastHour.count ?? 0) +
		(data?.exhaustedPools.length ?? 0);

	const todayRequests = data?.today.requests ?? null;
	const todayTokens = data === null ? null : tokenTotal(data.today.tokens);

	return (
		<div class="page">
			<header class="page-head">
				<div>
					<h1 class="page-title">Overview</h1>
					<p class="page-sub">{new Date().toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric" })}</p>
				</div>
				{inFlight > 0 && <span class="chip chip-live"><span class="live-dot live" />{inFlight} in flight</span>}
			</header>

			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error} — the overview API may still be rolling out; other screens are unaffected.</div>}
			{data === null && error === null && <Empty title="Loading…" />}

			{data !== null && (
				<>
					{problemCount === 0 ? (
						<div class="ok-banner" style={{ padding: "6px 0" }}>
							<Icon name="check" size={17} /> All clear — no broken accounts, benches, recent failures or exhausted pools.
						</div>
					) : (
						<div class="grid-2">
							<ProblemCard title="Broken accounts" icon="alert" tone="bad" items={data.brokenAccounts} empty="No broken accounts" />
							<ProblemCard title="Benched accounts" icon="clock" tone="low" items={data.benchedAccounts} empty="Nothing benched" />
							<ProblemCard title="Failed requests · last hour" icon="alert" tone="bad" items={data.failedLastHour.latest} empty="No failures in the last hour" />
							<ProblemCard title="Exhausted pools" icon="quota" tone="low" items={data.exhaustedPools} empty="No exhausted pools" />
						</div>
					)}

					<div class="tiles">
						<div class="tile">
							<div class="tile-k">Requests today</div>
							<div class="tile-v">{todayRequests === null ? UNKNOWN : formatCount(todayRequests)}</div>
							<div class="tile-s">{data.failedLastHour.count} failed in the last hour</div>
						</div>
						<div class="tile">
							<div class="tile-k">Tokens today</div>
							<div class="tile-v">{todayTokens ?? UNKNOWN}</div>
							<div class="tile-s">as reported by usage accounting</div>
						</div>
					</div>
				</>
			)}
		</div>
	);
}
