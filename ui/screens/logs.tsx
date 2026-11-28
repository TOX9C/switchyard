import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { callToListItem, listCalls, subscribeLogs, type LogsPage, type LogsQuery } from "../api/logs.ts";
import type { Call, CallFacets, CallListItem } from "../api/types.ts";
import { Button, EmptyState, Icon, LiveDot, ProviderLogo, SegmentedControl, SortHeader, Page, Sheet } from "../components.tsx";
import { formatClock, formatDateTime, formatDuration, formatTokens, formatTps, UNKNOWN } from "../format.ts";
import { LogDetail } from "./logdetail.tsx";

type ChipFilter = "all" | "running" | "failed";
type SortKey = "state" | "time" | "provider" | "model" | "account" | "client" | "tokens" | "tps" | "ttft" | "duration" | "sticky";

const PAGE = 100;
const SERVER_SORTS = new Set<SortKey>(["time", "duration", "tps", "tokens"]);

const COLUMNS: { key: SortKey; label: string; num?: boolean }[] = [
	{ key: "time", label: "Time" },
	{ key: "state", label: "State" },
	{ key: "provider", label: "Provider" },
	{ key: "model", label: "Model" },
	{ key: "account", label: "Account" },
	{ key: "ttft", label: "TTFT", num: true },
	{ key: "tps", label: "TPS", num: true },
	{ key: "duration", label: "Duration", num: true },
	{ key: "tokens", label: "Tokens in/out", num: true },
	{ key: "client", label: "Client" },
];

type Filters = {
	chip: ChipFilter;
	provider: string;
	model: string;
	account: string;
	client: string;
	q: string;
};

const EMPTY_FILTERS: Filters = { chip: "all", provider: "", model: "", account: "", client: "", q: "" };

function stateParam(chip: ChipFilter): string {
	return chip === "running" ? "running" : chip === "failed" ? "failed" : "";
}

function matchesLive(f: Filters, call: { state: string; provider: string; model: string; accountId: string | null; client: string }): boolean {
	if (f.chip === "failed") return false;
	if (f.provider !== "" && call.provider !== f.provider) return false;
	if (f.model !== "" && call.model !== f.model) return false;
	if (f.account !== "" && call.accountId !== f.account) return false;
	if (f.client !== "" && call.client !== f.client) return false;
	return true;
}

function sortValue(row: CallListItem, key: SortKey): string | number | null {
	switch (key) {
		case "state": return row.state;
		case "time": return row.startedAt;
		case "provider": return row.provider;
		case "model": return row.model;
		case "account": return row.accountLabel ?? row.accountId ?? "";
		case "client": return row.client;
		case "tokens": return row.tokens?.total ?? null;
		case "tps": return row.tps;
		case "ttft": return row.ttftMs;
		case "duration": return row.durationMs;
		case "sticky": return row.sticky ?? "";
	}
}

function compareRows(a: CallListItem, b: CallListItem, key: SortKey, dir: 1 | -1): number {
	const av = sortValue(a, key);
	const bv = sortValue(b, key);
	if (av === null && bv === null) return b.startedAt - a.startedAt;
	if (av === null) return 1;
	if (bv === null) return -1;
	const cmp = typeof av === "number" && typeof bv === "number" ? av - bv : String(av).localeCompare(String(bv));
	return cmp !== 0 ? cmp * dir : b.startedAt - a.startedAt;
}

function tokenCell(row: CallListItem): JSX.Element {
	if (row.tokens === null) return <span class="dim">not recorded</span>;
	const t = row.tokens;
	const title = `in ${formatTokens(t.input.total)} · out ${formatTokens(t.output.total)} · cache r/w ${formatTokens(t.input.cacheRead)}/${formatTokens(t.input.cacheWrite)}${t.unclassified > 0 ? ` · unclassified ${formatTokens(t.unclassified)}` : ""}`;
	return (
		<span class="mono" title={title}>
			{formatTokens(t.input.total)} → {formatTokens(t.output.total)}
		</span>
	);
}

export function LogsScreen(): JSX.Element {
	const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
	const [qInput, setQInput] = useState("");
	const [sortKey, setSortKey] = useState<SortKey>("time");
	const [sortDir, setSortDir] = useState<"asc" | "desc">("desc");
	const [page, setPage] = useState<LogsPage | null>(null);
	const [calls, setCalls] = useState<CallListItem[]>([]);
	const [live, setLive] = useState<Map<string, Call>>(new Map());
	const [selected, setSelected] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [now, setNow] = useState(() => Date.now());
	const reqSeq = useRef(0);

	const serverSort = (SERVER_SORTS.has(sortKey) ? sortKey : "time") as NonNullable<LogsQuery["sort"]>;
	const serverOrder = SERVER_SORTS.has(sortKey) ? sortDir : "desc";

	// Debounced text search.
	useEffect(() => {
		const t = setTimeout(() => {
			setFilters((f) => (f.q === qInput ? f : { ...f, q: qInput }));
		}, 300);
		return () => clearTimeout(t);
	}, [qInput]);

	const load = useMemo(
		() =>
			async (offset: number, append: boolean, signal?: AbortSignal) => {
				const seq = ++reqSeq.current;
				setLoading(true);
				try {
					const res = await listCalls(
						{
							state: stateParam(filters.chip) || undefined,
							provider: filters.provider || undefined,
							model: filters.model || undefined,
							account: filters.account || undefined,
							client: filters.client || undefined,
							q: filters.q || undefined,
							sort: serverSort,
							order: serverOrder,
							limit: PAGE,
							offset,
						},
						signal,
					);
					if (seq !== reqSeq.current) return;
					setPage(res);
					setCalls((prev) => (append ? [...prev, ...res.calls] : res.calls));
					setError(null);
				} catch (e) {
					if (seq === reqSeq.current) setError(e instanceof Error ? e.message : "failed to load logs");
				} finally {
					if (seq === reqSeq.current) setLoading(false);
				}
			},
		[filters, serverSort, serverOrder],
	);

	useEffect(() => {
		const ac = new AbortController();
		void load(0, false, ac.signal);
		return () => ac.abort();
	}, [load]);

	// Live stream: pending/streaming calls overlay the table; terminal events
	// refetch so done/failed rows land with their final metrics.
	useEffect(() => {
		let refetchTimer: ReturnType<typeof setTimeout> | null = null;
		const unsub = subscribeLogs({
			onUpsert: (call) => {
				if (call.state === "pending" || call.state === "streaming") {
					setLive((m) => {
						const next = new Map(m);
						next.set(call.id, call);
						return next;
					});
				} else {
					setLive((m) => {
						if (!m.has(call.id)) return m;
						const next = new Map(m);
						next.delete(call.id);
						return next;
					});
					if (refetchTimer === null) {
						refetchTimer = setTimeout(() => {
							refetchTimer = null;
							void load(0, false);
						}, 400);
					}
				}
			},
			onDelete: (ids) => {
				const gone = new Set(ids);
				setCalls((prev) => prev.filter((c) => !gone.has(c.id)));
				setLive((m) => {
					let changed = false;
					const next = new Map(m);
					for (const id of ids) if (next.delete(id)) changed = true;
					return changed ? next : m;
				});
			},
			onError: () => setError("live stream disconnected"),
		});
		return () => {
			unsub();
			if (refetchTimer !== null) clearTimeout(refetchTimer);
		};
	}, [load]);

	// Tick once a second while calls are in flight so durations advance.
	useEffect(() => {
		if (live.size === 0) return;
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [live.size]);

	const facets: CallFacets = page?.facets ?? { providers: [], models: [], accounts: [], clients: [] };

	const rows = useMemo(() => {
		const fetchedIds = new Set(calls.map((c) => c.id));
		const liveRows: CallListItem[] = [];
		for (const call of live.values()) {
			if (fetchedIds.has(call.id) || !matchesLive(filters, call)) continue;
			liveRows.push(callToListItem(call, now));
		}
		liveRows.sort((a, b) => b.startedAt - a.startedAt);
		const merged = [...liveRows, ...calls];
		if (SERVER_SORTS.has(sortKey)) return merged;
		return [...merged].sort((a, b) => compareRows(a, b, sortKey, sortDir === "asc" ? 1 : -1));
	}, [calls, live, filters, sortKey, sortDir, now]);

	const toggleSort = (key: SortKey) => {
		if (sortKey === key) {
			setSortDir((d) => (d === "asc" ? "desc" : "asc"));
		} else {
			setSortKey(key);
			setSortDir(key === "time" ? "desc" : "asc");
		}
	};

	const setFilter = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));

	const total = page?.total ?? 0;

	return (
		<Page
			title="Logs"
			subtitle={`${total.toLocaleString("en-US")} calls${live.size > 0 ? ` · ${live.size} in flight` : ""}`}
			actions={
				<SegmentedControl
					label="Call state"
					options={[{ value: "all", label: "All" }, { value: "running", label: "Running" }, { value: "failed", label: "Failed" }]}
					value={filters.chip}
					onChange={(chip) => setFilter({ chip })}
				/>
			}
		>

			<div class="card logs-toolbar">
				<div class="logs-filters">
					<select class="select" value={filters.provider} onChange={(e) => setFilter({ provider: (e.target as HTMLSelectElement).value })}>
						<option value="">All providers</option>
						{facets.providers.map((p) => <option key={p} value={p}>{p}</option>)}
					</select>
					<select class="select" value={filters.model} onChange={(e) => setFilter({ model: (e.target as HTMLSelectElement).value })}>
						<option value="">All models</option>
						{facets.models.map((m) => <option key={m} value={m}>{m}</option>)}
					</select>
					<select class="select" value={filters.account} onChange={(e) => setFilter({ account: (e.target as HTMLSelectElement).value })}>
						<option value="">All accounts</option>
						{facets.accounts.map((a) => <option key={a.id} value={a.id}>{a.label || a.id}</option>)}
					</select>
					<select class="select" value={filters.client} onChange={(e) => setFilter({ client: (e.target as HTMLSelectElement).value })}>
						<option value="">All clients</option>
						{facets.clients.map((c) => <option key={c} value={c}>{c}</option>)}
					</select>
					<div class="logs-search">
						<Icon name="search" size={13} class="icon" />
						<input
							class="input"
							placeholder="Search id, model, error…"
							value={qInput}
							onInput={(e) => setQInput((e.target as HTMLInputElement).value)}
						/>
					</div>
				</div>

				{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			</div>

			<div class="tbl-wrap logs-tbl-wrap">
				<table class="tbl logs-tbl">
					<thead>
						<tr>
							<th>ID</th>
							{COLUMNS.map((col) => (
								<SortHeader
									key={col.key}
									label={col.label}
									column={col.key}
									active={sortKey}
									dir={sortDir}
									onSort={toggleSort}
									align={col.num ? "right" : "left"}
								/>
							))}
						</tr>
					</thead>
					<tbody>
						{rows.map((row) => (
							<tr key={row.id} class="clickable" onClick={() => setSelected(row.id)}>
								<td class="mono dim" title={row.id}>{row.id.slice(0, 8)}</td>
								<td class="mono" title={formatDateTime(row.startedAt)}>{formatClock(row.startedAt)}</td>
								<td>
									<span class="state-cell">
										<LiveDot state={row.state} />
										<span class="mono">{row.state}</span>
										{row.sticky !== null && <span class={`sticky-tag ${row.sticky === "rebound" ? "rebound" : ""}`}>{row.sticky}</span>}
									</span>
								</td>
								<td><span class="state-cell"><ProviderLogo id={row.provider} size={14} />{row.provider}</span></td>
								<td class="mono truncate" title={row.model}>{row.model}</td>
								<td class="truncate" title={row.accountLabel ?? row.accountId ?? ""}>{row.accountLabel ?? row.accountId ?? UNKNOWN}</td>
								<td class="num">{row.ttftMs === null ? UNKNOWN : formatDuration(row.ttftMs)}</td>
								<td class="num">{formatTps(row.tps)}</td>
								<td class="num">{formatDuration(row.durationMs)}</td>
								<td class="num">{tokenCell(row)}</td>
								<td class="truncate" style={{ maxWidth: 140 }} title={row.client}>{row.client}</td>
							</tr>
						))}
						{rows.length === 0 && !loading && (
							<tr><td colspan={11}><EmptyState icon="inbox" title="No calls" sub="Requests through /v1 will appear here live." /></td></tr>
						)}
						{loading && rows.length === 0 && (
							<tr><td colspan={11}><EmptyState title="Loading…" /></td></tr>
						)}
					</tbody>
				</table>
			</div>

			{calls.length < total && (
				<div class="load-more">
					<Button onClick={() => void load(calls.length, true)} disabled={loading}>
						{loading ? "Loading…" : `Load more (${calls.length} of ${total.toLocaleString("en-US")})`}
					</Button>
				</div>
			)}

			<Sheet open={selected !== null} onClose={() => setSelected(null)} label="Call detail">
				{selected !== null && <LogDetail id={selected} onClose={() => setSelected(null)} onNavigate={(id) => setSelected(id)} />}
			</Sheet>
		</Page>
	);
}
