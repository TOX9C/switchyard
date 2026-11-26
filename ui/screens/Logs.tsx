import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { apiGet } from "../api.ts";
import { ErrorNote, Status, providerModel } from "../components.tsx";
import { formatLatency, formatTime, formatTokens, formatTps } from "../format.ts";
import { subscribeLogs } from "../logs.ts";
import type { LogEntry, LogFacets, LogRow } from "../types.ts";
import { LogDetail } from "./LogDetail.tsx";

const PAGE = 100;

type Filters = {
	q: string;
	status: string;
	provider: string;
	model: string;
	key: string;
	client: string;
	sort: "time" | "latency" | "tps" | "tokens";
	dir: "asc" | "desc";
};

const EMPTY: Filters = { q: "", status: "", provider: "", model: "", key: "", client: "", sort: "time", dir: "desc" };

const SORTS: Array<[string, string]> = [
	["time:desc", "Newest first"],
	["time:asc", "Oldest first"],
	["latency:desc", "Slowest"],
	["latency:asc", "Fastest"],
	["tps:desc", "Highest TPS"],
	["tps:asc", "Lowest TPS"],
	["tokens:desc", "Most tokens"],
];

function query(f: Filters, offset: number): string {
	const p = new URLSearchParams();
	if (f.q.trim() !== "") p.set("q", f.q.trim());
	if (f.status !== "" && f.status !== "running") p.set("status", f.status);
	if (f.provider !== "") p.set("provider", f.provider);
	if (f.model !== "") p.set("model", f.model);
	if (f.key !== "") p.set("key", f.key);
	if (f.client !== "") p.set("client", f.client);
	p.set("sort", f.sort);
	p.set("dir", f.dir);
	p.set("limit", String(PAGE));
	p.set("offset", String(offset));
	return p.toString();
}

// A running request passes the same filters the archive applies on disk.
function liveMatches(e: LogEntry, f: Filters): boolean {
	const q = f.q.trim().toLowerCase();
	const key = e.credentialLabels[e.credentialLabels.length - 1] ?? "";
	return (
		(f.status === "" || f.status === "running") &&
		(f.provider === "" || e.providerId === f.provider) &&
		(f.model === "" || e.model === f.model) &&
		(f.key === "" || key === f.key) &&
		(f.client === "" || e.client === f.client) &&
		(q === "" || [e.model, e.client, key, e.providerId, e.requestId].some((s) => s.toLowerCase().includes(q)))
	);
}

function Elapsed(props: { since: string }) {
	const [now, setNow] = useState(Date.now());
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(t);
	}, []);
	return <>{formatLatency(Math.max(0, now - Date.parse(props.since)))}</>;
}

function KeyCell(props: { label: string | null; attempts: number }) {
	if (props.label === null) return <span class="muted">—</span>;
	const earlier = props.attempts - 1;
	return (
		<span title={earlier > 0 ? `${earlier} earlier ${earlier === 1 ? "key" : "keys"} failed first` : undefined}>
			{props.label}
			{earlier > 0 && <span class="muted"> +{earlier}</span>}
		</span>
	);
}

function Tokens(props: { input: number | null | undefined; output: number | null | undefined }) {
	if (props.input == null && props.output == null) return <span class="muted">—</span>;
	return (
		<span title={`${(props.input ?? 0).toLocaleString()} in · ${(props.output ?? 0).toLocaleString()} out`}>
			{formatTokens(props.input ?? 0)}
			<span class="muted"> / </span>
			{formatTokens(props.output ?? 0)}
		</span>
	);
}

export function Logs() {
	const [f, setF] = useState<Filters>(EMPTY);
	const [rows, setRows] = useState<LogRow[]>([]);
	const [total, setTotal] = useState(0);
	const [stats, setStats] = useState<{ rows: number; bytes: number } | null>(null);
	const [facets, setFacets] = useState<LogFacets | null>(null);
	const [live, setLive] = useState<LogEntry[]>([]);
	const [paused, setPaused] = useState(false);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<unknown>(null);
	const [selected, setSelected] = useState<string | null>(null);
	const fRef = useRef(f);
	fRef.current = f;
	const pausedRef = useRef(paused);
	pausedRef.current = paused;
	const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	const load = (filters: Filters, offset: number) => {
		setLoading(true);
		setError(null);
		apiGet<{ rows: LogRow[]; total: number; stats: { rows: number; bytes: number } }>(`/api/logs?${query(filters, offset)}`)
			.then((r) => {
				if (fRef.current !== filters) return;
				setRows((prev) => (offset === 0 ? r.rows : [...prev, ...r.rows]));
				setTotal(r.total);
				setStats(r.stats);
			})
			.catch(setError)
			.finally(() => setLoading(false));
	};

	const loadFacets = () => apiGet<LogFacets>("/api/logs/facets").then(setFacets).catch(() => {});

	useEffect(() => {
		const t = setTimeout(() => load(f, 0), f.q === "" ? 0 : 250);
		return () => clearTimeout(t);
	}, [f]);

	useEffect(() => {
		loadFacets();
		// Running requests come from the live stream; a finished one triggers
		// a refetch of the first page so it lands in the archive list.
		let seen = new Set<string>();
		return subscribeLogs((entries) => {
			setLive(entries.filter((e) => e.status === "running"));
			const done = entries.filter((e) => e.status !== "running").map((e) => e.requestId);
			const fresh = done.some((id) => !seen.has(id));
			seen = new Set(done);
			if (!fresh || pausedRef.current) return;
			if (refreshTimer.current !== null) clearTimeout(refreshTimer.current);
			refreshTimer.current = setTimeout(() => {
				load(fRef.current, 0);
				loadFacets();
			}, 600);
		});
	}, []);

	const liveShown = useMemo(() => live.filter((e) => liveMatches(e, f)), [live, f]);
	const set = (patch: Partial<Filters>) => setF((cur) => ({ ...cur, ...patch }));
	const dirty = JSON.stringify(f) !== JSON.stringify(EMPTY);
	const statusOnlyRunning = f.status === "running";
	const select = (label: string, value: string, options: string[], onChange: (v: string) => void, all: string) => (
		<select value={value} onChange={(e) => onChange((e.target as HTMLSelectElement).value)} aria-label={label}>
			<option value="">{all}</option>
			{options.map((o) => (
				<option key={o} value={o}>
					{o}
				</option>
			))}
		</select>
	);

	return (
		<div class="logs">
			<div class="page-head">
				<h1>Logs</h1>
				<div class="row">
					<span class="muted logs-count">
						{liveShown.length > 0 && <span class="run-count">{liveShown.length} running · </span>}
						{total.toLocaleString()} {total === 1 ? "request" : "requests"}
						{stats !== null && ` · ${formatTokens(stats.bytes)}B on disk`}
					</span>
					<button onClick={() => setPaused(!paused)}>{paused ? "Resume" : "Pause"}</button>
				</div>
			</div>

			<div class="rail logs-rail">
				<input
					class="search"
					type="search"
					placeholder="Search model, key, client, error…"
					value={f.q}
					onInput={(e) => set({ q: (e.target as HTMLInputElement).value })}
					aria-label="Search logs"
				/>
				<select value={f.status} onChange={(e) => set({ status: (e.target as HTMLSelectElement).value })} aria-label="Status">
					<option value="">Any status</option>
					<option value="running">Running</option>
					<option value="success">Success</option>
					<option value="error">Error</option>
					<option value="cancelled">Cancelled</option>
				</select>
				{select("Provider", f.provider, facets?.providers ?? [], (v) => set({ provider: v }), "All providers")}
				{select("Model", f.model, facets?.models ?? [], (v) => set({ model: v }), "All models")}
				{select("Key", f.key, facets?.keys ?? [], (v) => set({ key: v }), "All keys")}
				{select("Client", f.client, facets?.clients ?? [], (v) => set({ client: v }), "All clients")}
				<select
					value={`${f.sort}:${f.dir}`}
					onChange={(e) => {
						const [sort, dir] = (e.target as HTMLSelectElement).value.split(":") as [Filters["sort"], Filters["dir"]];
						set({ sort, dir });
					}}
					aria-label="Sort"
				>
					{SORTS.map(([v, l]) => (
						<option key={v} value={v}>
							{l}
						</option>
					))}
				</select>
				<button class="ghost" disabled={!dirty} onClick={() => setF(EMPTY)}>
					Clear
				</button>
			</div>
			{paused && <div class="note">Paused. New requests are not added until you resume.</div>}
			<ErrorNote error={error} />

			<table class="tbl logs-tbl">
				<thead>
					<tr>
						<th>Time</th>
						<th>Client</th>
						<th>Model</th>
						<th>Key</th>
						<th>Status</th>
						<th class="num">Tokens in / out</th>
						<th class="num">Latency</th>
						<th class="num">TPS</th>
					</tr>
				</thead>
				<tbody>
					{liveShown.map((e) => (
						<tr key={e.requestId} class="clickable log-running" onClick={() => setSelected(e.requestId)}>
							<td data-label="Time" class="num">
								{formatTime(e.startedAt)}
							</td>
							<td data-label="Client">{e.client}</td>
							<td data-label="Model" class="mono-inline">
								{providerModel(e)}
							</td>
							<td data-label="Key" class="mono-inline">
								<KeyCell label={e.credentialLabels[e.credentialLabels.length - 1] ?? null} attempts={e.attempts} />
							</td>
							<td data-label="Status">
								<span class="run-badge">
									<span class="run-dot" aria-hidden="true" />
									running
								</span>
							</td>
							<td data-label="Tokens" class="num muted">—</td>
							<td data-label="Latency" class="num run-time">
								<Elapsed since={e.startedAt} />
							</td>
							<td data-label="TPS" class="num muted">—</td>
						</tr>
					))}
					{!statusOnlyRunning &&
						rows.map((e) => (
							<tr
								key={e.requestId}
								class={`clickable${e.status === "error" ? " log-error" : ""}${selected === e.requestId ? " on" : ""}`}
								onClick={() => setSelected(e.requestId)}
							>
								<td data-label="Time" class="num" title={new Date(e.startedAt).toLocaleString()}>
									{formatTime(e.startedAt)}
								</td>
								<td data-label="Client">{e.client}</td>
								<td data-label="Model" class="mono-inline">
									{providerModel(e)}
								</td>
								<td data-label="Key" class="mono-inline">
									<KeyCell label={e.credentialLabel} attempts={e.attempts} />
								</td>
								<td data-label="Status">
									<Status status={e.status} httpStatus={e.httpStatus} />
									{e.error !== null && <span class="muted mono-inline err-code"> {e.error.code}</span>}
								</td>
								<td data-label="Tokens" class="num">
									<Tokens input={e.inputTokens} output={e.outputTokens} />
								</td>
								<td data-label="Latency" class="num">
									{formatLatency(e.latencyMs)}
								</td>
								<td data-label="TPS" class="num">
									{e.tps === null ? <span class="muted">—</span> : formatTps(e.tps)}
								</td>
							</tr>
						))}
				</tbody>
			</table>
			{liveShown.length === 0 && (statusOnlyRunning || rows.length === 0) && !loading && (
				<div class="empty">
					{dirty ? "Nothing matches these filters." : "No requests yet."}{" "}
					{dirty && (
						<button class="text-btn" onClick={() => setF(EMPTY)}>
							Clear filters
						</button>
					)}
				</div>
			)}
			{!statusOnlyRunning && rows.length < total && (
				<button class="ghost mt-12" disabled={loading} onClick={() => load(f, rows.length)}>
					{loading ? "Loading…" : `Load ${Math.min(PAGE, total - rows.length)} more of ${(total - rows.length).toLocaleString()}`}
				</button>
			)}
			{selected !== null && <LogDetail requestId={selected} onClose={() => setSelected(null)} />}
		</div>
	);
}
