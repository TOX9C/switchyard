import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import { callToListItem, listCalls, subscribeLogs, type LogsPage } from "../api/logs.ts";
import type { Call, CallFacets, CallListItem } from "../api/types.ts";
import { Button, EmptyState, Icon, Page, PopUpButton, SearchField, SegmentedControl, Sheet } from "../components.tsx";
import { useMediaQuery } from "../components/hooks.ts";
import { LogDetail } from "./logdetail.tsx";
import {
	clearFacets,
	EMPTY_FILTERS,
	emptyCopy,
	hasFacetFilter,
	matchesLive,
	mergeRows,
	nextSort,
	stepDirection,
	stepSelection,
	toQuery,
	type FacetKey,
	type LogsFilters,
	type SortDir,
	type SortKey,
	type StateFilter,
} from "./logs-model.ts";
import { useCallSelection } from "./logs-selection.ts";
import { LogsCompactList, LogsTable } from "./logs-table.tsx";

const PAGE = 100;
const COMPACT_QUERY = "(max-width: 640px)";
const ENTER_MS = 700;
const NO_FACETS: CallFacets = { providers: [], models: [], accounts: [], clients: [] };

const STATE_OPTIONS = [
	{ value: "all", label: "All" },
	{ value: "running", label: "Running" },
	{ value: "failed", label: "Failed" },
] as const;

type LoadError = { kind: "load" | "stream"; message: string };

// Calls that arrive on the live stream after the first load slide in once.
// A row enters only on the render it first appears, so reloads, paging and
// the rows already on screen never animate.
function useEntering(liveIds: readonly string[], ready: boolean): ReadonlySet<string> {
	const seen = useRef(new Set<string>());
	const born = useRef(new Map<string, number>());
	const now = Date.now();
	for (const id of liveIds) {
		if (seen.current.has(id)) continue;
		seen.current.add(id);
		if (ready) born.current.set(id, now);
	}
	for (const [id, at] of born.current) if (now - at > ENTER_MS) born.current.delete(id);
	return new Set(born.current.keys());
}

function FilterBar(props: { filters: LogsFilters; facets: CallFacets; onChange: (patch: Partial<LogsFilters>) => void; onClear: () => void }): JSX.Element {
	const f = props.filters;
	const pop = (key: FacetKey, label: string, all: string, options: readonly { value: string; label: string }[]) => (
		<PopUpButton label={label} value={f[key]} active={f[key] !== ""} onChange={(v) => props.onChange({ [key]: v })}>
			<option value="">{all}</option>
			{/* Keep a set value selectable even when the current page has no rows for it. */}
			{f[key] !== "" && !options.some((o) => o.value === f[key]) && <option value={f[key]}>{f[key]}</option>}
			{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
		</PopUpButton>
	);
	const plain = (values: readonly string[]) => values.map((v) => ({ value: v, label: v }));
	return (
		<div class="logs-filters" role="group" aria-label="Filters">
			{pop("provider", "Provider", "All providers", plain(props.facets.providers))}
			{pop("model", "Model", "All models", plain(props.facets.models))}
			{pop("account", "Account", "All accounts", props.facets.accounts.map((a) => ({ value: a.id, label: a.label || a.id })))}
			{pop("client", "Client", "All clients", plain(props.facets.clients))}
			{hasFacetFilter(f) && <Button variant="plain" size="sm" onClick={props.onClear}>Clear</Button>}
		</div>
	);
}

function Empty(props: { filters: LogsFilters; onClear: () => void; onAll: () => void }): JSX.Element {
	const copy = emptyCopy(props.filters);
	const action =
		copy.action === "clear" ? <Button size="sm" onClick={props.onClear}>Clear filters</Button>
		: copy.action === "all" ? <Button size="sm" onClick={props.onAll}>Show all calls</Button>
		: <Button size="sm" href="#/providers">Open Providers</Button>;
	return (
		<div class="card logs-empty">
			<EmptyState icon={copy.action === "providers" ? "inbox" : "search"} title={copy.title} sub={copy.sub} action={action} />
		</div>
	);
}

export function LogsScreen(): JSX.Element {
	const [filters, setFilters] = useState<LogsFilters>(EMPTY_FILTERS);
	const [qInput, setQInput] = useState("");
	const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: "time", dir: "desc" });
	const [page, setPage] = useState<LogsPage | null>(null);
	const [calls, setCalls] = useState<CallListItem[]>([]);
	const [live, setLive] = useState<ReadonlyMap<string, Call>>(new Map());
	const [error, setError] = useState<LoadError | null>(null);
	const [loading, setLoading] = useState(true);
	const [now, setNow] = useState(() => Date.now());
	const reqSeq = useRef(0);
	const compact = useMediaQuery(COMPACT_QUERY);
	const selection = useCallSelection();

	useEffect(() => {
		const t = setTimeout(() => setFilters((f) => (f.q === qInput.trim() ? f : { ...f, q: qInput.trim() })), 300);
		return () => clearTimeout(t);
	}, [qInput]);

	const load = useMemo(
		() => async (offset: number, append: boolean, signal?: AbortSignal) => {
			const seq = ++reqSeq.current;
			setLoading(true);
			try {
				const res = await listCalls(toQuery(filters, sort.key, sort.dir, offset, PAGE), signal);
				if (seq !== reqSeq.current) return;
				setPage(res);
				setCalls((prev) => (append ? [...prev, ...res.calls] : res.calls));
				setError(null);
			} catch (e) {
				if (seq === reqSeq.current && signal?.aborted !== true) {
					// A failed reload must not leave the previous filter's rows on screen.
					if (!append) setCalls([]);
					setError({ kind: "load", message: e instanceof Error ? e.message : "The logs could not be loaded." });
				}
			} finally {
				if (seq === reqSeq.current) setLoading(false);
			}
		},
		[filters, sort],
	);

	useEffect(() => {
		const ac = new AbortController();
		void load(0, false, ac.signal);
		return () => ac.abort();
	}, [load]);

	// In-flight calls overlay the list; a call that finishes triggers one
	// debounced refetch so it lands with its final metrics.
	useEffect(() => {
		let refetch: ReturnType<typeof setTimeout> | null = null;
		const drop = (m: ReadonlyMap<string, Call>, ids: readonly string[]) => {
			if (!ids.some((id) => m.has(id))) return m;
			const next = new Map(m);
			for (const id of ids) next.delete(id);
			return next;
		};
		const unsub = subscribeLogs({
			onUpsert: (call) => {
				setError((e) => (e?.kind === "stream" ? null : e));
				if (call.state === "pending" || call.state === "streaming") {
					setLive((m) => new Map(m).set(call.id, call));
					return;
				}
				setLive((m) => drop(m, [call.id]));
				refetch ??= setTimeout(() => {
					refetch = null;
					void load(0, false);
				}, 400);
			},
			onDelete: (ids) => {
				const gone = new Set(ids);
				setCalls((prev) => prev.filter((c) => !gone.has(c.id)));
				setLive((m) => drop(m, ids));
			},
			onError: () => setError((e) => e ?? { kind: "stream", message: "Live updates disconnected. Reconnecting…" }),
			onResync: () => {
				setError((e) => (e?.kind === "stream" ? null : e));
				setLive(new Map());
				void load(0, false);
			},
		});
		return () => {
			unsub();
			if (refetch !== null) clearTimeout(refetch);
		};
	}, [load]);

	useEffect(() => {
		if (live.size === 0) return;
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, [live.size]);

	const liveRows = useMemo(
		() => [...live.values()].filter((c) => matchesLive(filters, c)).map((c) => callToListItem(c, now)),
		[live, filters, now],
	);
	const rows = useMemo(() => mergeRows(liveRows, calls, sort.key, sort.dir), [liveRows, calls, sort]);
	const entering = useEntering(liveRows.map((r) => r.id), page !== null);
	const ids = useMemo(() => rows.map((r) => r.id), [rows]);

	const step = (dir: 1 | -1) => {
		const id = stepSelection(ids, selection.selected, dir);
		if (id !== null) selection.move(id);
	};

	// While the sheet is open, ↑/↓ and j/k move the selection.
	useEffect(() => {
		if (selection.selected === null) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]") !== null) return;
			const dir = stepDirection(e.key);
			if (dir === null) return;
			e.preventDefault();
			step(dir);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	});

	useEffect(() => {
		if (selection.selected === null) return;
		document.querySelector(`[data-call="${CSS.escape(selection.selected)}"]`)?.scrollIntoView({ block: "nearest" });
	}, [selection.selected, compact]);

	const patch = (p: Partial<LogsFilters>) => setFilters((f) => ({ ...f, ...p }));
	const clearAll = () => {
		setQInput("");
		setFilters((f) => ({ ...clearFacets(f), q: "" }));
	};
	const total = page?.total ?? 0;
	const index = selection.selected === null ? -1 : ids.indexOf(selection.selected);
	const failed = error?.kind === "load" && calls.length === 0;
	const subtitle =
		failed ? "Calls unavailable"
		: page === null || (loading && rows.length === 0) ? "Loading…"
		: `${total.toLocaleString("en-US")} calls${live.size > 0 ? ` · ${live.size} running` : ""}`;
	const rowsProps = { rows, selected: selection.selected, entering, onOpen: selection.open, loading };

	return (
		<Page
			title="Logs"
			subtitle={subtitle}
			actions={
				<div class="logs-actions">
					<SegmentedControl<StateFilter> label="Call state" options={STATE_OPTIONS} value={filters.state} onChange={(state) => patch({ state })} />
					<SearchField value={qInput} onInput={setQInput} placeholder="Search id, model, error" label="Search calls" />
				</div>
			}
		>
			<FilterBar filters={filters} facets={page?.facets ?? NO_FACETS} onChange={patch} onClear={() => setFilters(clearFacets)} />

			{error !== null && (
				<div class="note logs-error" role="alert">
					<Icon name="alert" size={14} />
					<span class="logs-error-text">{error.kind === "load" ? `Couldn’t load calls. ${error.message}` : error.message}</span>
					<Button size="sm" onClick={() => void load(0, false)}>Retry</Button>
				</div>
			)}

			{rows.length === 0 && !loading ? (
				error?.kind === "load" ? null : <Empty filters={filters} onClear={clearAll} onAll={() => patch({ state: "all" })} />
			) : compact ? (
				<LogsCompactList {...rowsProps} />
			) : (
				<LogsTable {...rowsProps} sort={sort} onSort={(key) => setSort((s) => nextSort(s, key))} />
			)}

			{calls.length > 0 && calls.length < total && (
				<div class="load-more">
					<Button onClick={() => void load(calls.length, true)} disabled={loading}>
						{loading ? "Loading…" : `Load more · ${calls.length.toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`}
					</Button>
				</div>
			)}

			<Sheet open={selection.selected !== null} onClose={selection.close} label="Call detail">
				{selection.selected !== null && (
					<LogDetail
						id={selection.selected}
						onClose={selection.close}
						onNavigate={selection.move}
						onStep={step}
						canPrev={index > 0}
						canNext={ids.length > 0 && index < ids.length - 1}
					/>
				)}
			</Sheet>
		</Page>
	);
}
