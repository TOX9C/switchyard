import { useEffect, useMemo, useState } from "preact/hooks";
import { apiGet } from "../api.ts";
import { Chevron, ErrorNote } from "../components.tsx";
import { formatCount, shownLabel, useDisplay } from "../display.ts";
import { formatLatency, formatTokens, formatTps } from "../format.ts";
import { TrafficChart } from "../Traffic.tsx";
import { KeyUsageSection } from "./KeyUsage.tsx";
import { filterTree, sortTree, type SortDir, type SortKey } from "../usage.ts";
import type { HourlyUsage, UsageStats, UsageTree } from "../types.ts";

type Range = "today" | "month" | "all";

const RANGES: Array<[Range, string]> = [
	["today", "Today"],
	["month", "This month"],
	["all", "All time"],
];

const COLUMNS: Array<[SortKey, string, SortDir]> = [
	["requests", "Requests", "desc"],
	["tokens", "Tokens", "desc"],
	["tps", "TPS", "desc"],
	["ttft", "First token", "asc"],
	["latency", "Request time", "asc"],
];

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const MODELS_SHOWN = 15;
const ms = (v: number | null) => (v === null ? "—" : formatLatency(v));
const tps = (v: number | null) => (v === null ? "—" : formatTps(v));

// Share of the range total as a hairline bar field.
function Share(props: { part: number; whole: number }) {
	const p = props.whole <= 0 ? 0 : Math.max(0.5, (props.part / props.whole) * 100);
	return (
		<span class="share" role="img" aria-label={`${Math.round((props.part / Math.max(1, props.whole)) * 100)}% of requests`}>
			<span class="share-fill" style={{ width: `${Math.min(100, p)}%` }} />
		</span>
	);
}

function Cells(props: { s: UsageStats; whole: number; compact: boolean }) {
	const { s } = props;
	return (
		<>
			<span class="c-share">
				<Share part={s.requests} whole={props.whole} />
			</span>
			<span class="c-num">{formatCount(s.requests, props.compact)}</span>
			<span class="c-num" title={`${s.inputTokens.toLocaleString()} in · ${s.outputTokens.toLocaleString()} out`}>
				{formatTokens(s.inputTokens + s.outputTokens)}
			</span>
			<span class="c-num c-speed">{tps(s.tps)}</span>
			<span class="c-num c-speed">{ms(s.avgTtftMs)}</span>
			<span class="c-num c-speed">{ms(s.avgLatencyMs)}</span>
			<span class="c-mobile-speed">
				{tps(s.tps)} tps · {ms(s.avgTtftMs)} first · {ms(s.avgLatencyMs)} total
			</span>
		</>
	);
}

export function Usage() {
	const prefs = useDisplay();
	const [range, setRange] = useState<Range>("today");
	const [tree, setTree] = useState<UsageTree | null>(null);
	const [hours, setHours] = useState<HourlyUsage[] | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [query, setQuery] = useState("");
	const [provider, setProvider] = useState("all");
	const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: "requests", dir: "desc" });
	const [openP, setOpenP] = useState<Set<string>>(new Set());
	const [openM, setOpenM] = useState<Set<string>>(new Set());
	const [allModels, setAllModels] = useState<Set<string>>(new Set());

	useEffect(() => {
		let gone = false;
		setTree(null);
		setError(null);
		apiGet<{ tree: UsageTree }>(`/api/usage/tree?range=${range}`)
			.then((r) => !gone && setTree(r.tree))
			.catch((e) => !gone && setError(e));
		return () => {
			gone = true;
		};
	}, [range]);

	useEffect(() => {
		apiGet<{ hours: HourlyUsage[] }>("/api/usage/hourly")
			.then((r) => setHours(r.hours))
			.catch(() => setHours(null));
	}, []);

	const view = useMemo(
		() => (tree === null ? null : sortTree(filterTree(tree, { query, provider }), sort.key, sort.dir)),
		[tree, query, provider, sort],
	);
	const searching = query.trim() !== "";
	const providers = tree?.providers.map((p) => [p.id, p.label] as const) ?? [];
	const total = tree?.total;
	const dirty = searching || provider !== "all" || sort.key !== "requests" || sort.dir !== "desc" || openP.size > 0;
	const allOpen = view !== null && view.providers.length > 0 && view.providers.every((p) => openP.has(p.id));

	const toggle = (set: Set<string>, k: string, apply: (s: Set<string>) => void) => {
		const next = new Set(set);
		if (next.has(k)) next.delete(k);
		else next.add(k);
		apply(next);
	};
	const clear = () => {
		setQuery("");
		setProvider("all");
		setSort({ key: "requests", dir: "desc" });
		setOpenP(new Set());
		setOpenM(new Set());
		setAllModels(new Set());
	};
	const sortBy = (key: SortKey, natural: SortDir) =>
		setSort((s) => (s.key === key ? { key, dir: s.dir === "desc" ? "asc" : "desc" } : { key, dir: natural }));
	const c = (n: number) => formatCount(n, prefs.compactNumbers);

	return (
		<div class="usage">
			<div class="page-head">
				<h1>Usage</h1>
				<div class="seg" role="group" aria-label="Range">
					{RANGES.map(([r, label]) => (
						<button key={r} class={range === r ? "on" : ""} aria-pressed={range === r} onClick={() => setRange(r)}>
							{label}
						</button>
					))}
				</div>
			</div>
			<ErrorNote error={error} />

			<section class="module readout" aria-label="Totals">
				<div class="readout-grid">
					<div class="reading">
						<span class="reading-label">Requests</span>
						<span class="reading-value">{total === undefined ? "—" : c(total.requests)}</span>
					</div>
					<div class="reading">
						<span class="reading-label">Tokens</span>
						<span class="reading-value">{total === undefined ? "—" : formatTokens(total.inputTokens + total.outputTokens)}</span>
						<span class="reading-sub">
							{total === undefined ? "" : `${formatTokens(total.inputTokens)} in · ${formatTokens(total.outputTokens)} out`}
						</span>
					</div>
					<div class="reading">
						<span class="reading-label">Cached</span>
						<span class="reading-value">{total === undefined ? "—" : formatTokens(total.cachedInputTokens)}</span>
						<span class="reading-sub">
							{total === undefined || total.inputTokens === 0
								? ""
								: `${Math.round((total.cachedInputTokens / total.inputTokens) * 100)}% of input`}
						</span>
					</div>
					<div class="reading">
						<span class="reading-label">TPS</span>
						<span class="reading-value">{total === undefined ? "—" : tps(total.tps)}</span>
						<span class="reading-sub">tokens / second</span>
					</div>
					<div class="reading">
						<span class="reading-label">First token</span>
						<span class="reading-value">{total === undefined ? "—" : ms(total.avgTtftMs)}</span>
						<span class="reading-sub">average, streams</span>
					</div>
					<div class="reading">
						<span class="reading-label">Request time</span>
						<span class="reading-value">{total === undefined ? "—" : ms(total.avgLatencyMs)}</span>
						<span class="reading-sub">average</span>
					</div>
				</div>
				{range === "today" && hours !== null && (
					<div class="readout-field">
						<span class="reading-label">Requests per hour</span>
						<TrafficChart hours={hours} currentHour={new Date().getHours()} stretch />
					</div>
				)}
				{total !== undefined && total.unknownTokenRequests > 0 && (
					<div class="readout-note">
						{c(total.unknownTokenRequests)} failed requests have no token count and are left out of the token totals.
					</div>
				)}
			</section>

			<div class="rail">
				<input
					class="search"
					type="search"
					placeholder="Search provider, model or account"
					value={query}
					onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
					aria-label="Search usage"
				/>
				<select value={provider} onChange={(e) => setProvider((e.target as HTMLSelectElement).value)} aria-label="Provider">
					<option value="all">All providers</option>
					{providers.map(([id, label]) => (
						<option key={id} value={id}>
							{label}
						</option>
					))}
				</select>
				<button
					class="ghost"
					disabled={view === null || view.providers.length === 0}
					onClick={() => setOpenP(allOpen ? new Set() : new Set(view?.providers.map((p) => p.id)))}
				>
					{allOpen ? "Collapse all" : "Expand all"}
				</button>
				<button class="ghost" disabled={!dirty} onClick={clear}>
					Clear
				</button>
			</div>

			<div class="ledger" role="table" aria-label="Usage by provider, model and account">
				<div class="lrow lhead" role="row">
					<span class="c-rank" role="columnheader">#</span>
					<span class="c-name" role="columnheader">Name</span>
					<span class="c-share" role="columnheader">Share</span>
					{COLUMNS.map(([key, label, natural]) => (
						<button
							key={key}
							role="columnheader"
							class={`c-num c-sort${key === "tps" || key === "ttft" || key === "latency" ? " c-speed" : ""}${sort.key === key ? " on" : ""}`}
							aria-sort={sort.key === key ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}
							onClick={() => sortBy(key, natural)}
						>
							{label}
							{sort.key === key && <span aria-hidden="true">{sort.dir === "desc" ? " ↓" : " ↑"}</span>}
						</button>
					))}
				</div>
				{view === null ? (
					<div class="lempty">{error === null ? "Reading usage…" : ""}</div>
				) : view.providers.length === 0 ? (
					<div class="lempty">
						{tree !== null && tree.providers.length === 0 ? "No requests in this range." : "Nothing matches."}{" "}
						{dirty && (
							<button class="text-btn" onClick={clear}>
								Clear filters
							</button>
						)}
					</div>
				) : (
					view.providers.map((p, pi) => {
						const pOpen = searching || openP.has(p.id);
						return (
							<div class="lgroup" key={p.id} role="rowgroup">
								<button
									class={`lrow lprov${pOpen ? " open" : ""}`}
									role="row"
									aria-expanded={pOpen}
									onClick={() => toggle(openP, p.id, setOpenP)}
								>
									<span class="c-rank">{String(pi + 1).padStart(2, "0")}</span>
									<span class="c-name">
										<Chevron open={pOpen} />
										<span class="name-text">{p.label}</span>
										<span class="name-meta">{plural(p.models.length, "model")}</span>
									</span>
									<Cells s={p.stats} whole={total?.requests ?? 0} compact={prefs.compactNumbers} />
								</button>
								{pOpen &&
									(searching || allModels.has(p.id) ? p.models : p.models.slice(0, MODELS_SHOWN)).map((m) => {
										const mk = `${p.id}/${m.model}`;
										const mOpen = openM.has(mk);
										const multi = m.accounts.length > 1;
										return (
											<div key={mk} role="rowgroup">
												<button
													class={`lrow lmodel${mOpen ? " open" : ""}`}
													role="row"
													aria-expanded={multi ? mOpen : undefined}
													onClick={() => multi && toggle(openM, mk, setOpenM)}
													disabled={!multi}
												>
													<span class="c-rank" />
													<span class="c-name">
														{multi ? <Chevron open={mOpen} /> : <span class="chev-space" />}
														<span class="name-text" title={m.model}>
															{m.model}
														</span>
														{multi && <span class="name-meta">{plural(m.accounts.length, "account")}</span>}
														{!multi && m.accounts[0] !== undefined && p.models.length > 0 && m.accounts[0].label !== p.label && (
															<span class="name-meta">{shownLabel(m.accounts[0].label, prefs)}</span>
														)}
													</span>
													<Cells s={m.stats} whole={total?.requests ?? 0} compact={prefs.compactNumbers} />
												</button>
												{mOpen &&
													m.accounts.map((a) => (
														<div class="lrow lacct" role="row" key={a.connectionId}>
															<span class="c-rank" />
															<span class="c-name">
																<span class="name-text" title={a.label}>
																	{shownLabel(a.label, prefs)}
																</span>
															</span>
															<Cells s={a.stats} whole={total?.requests ?? 0} compact={prefs.compactNumbers} />
														</div>
													))}
											</div>
										);
									})}
								{pOpen && !searching && !allModels.has(p.id) && p.models.length > MODELS_SHOWN && (
									<button class="lrow lmore" onClick={() => setAllModels(new Set([...allModels, p.id]))}>
										<span class="c-rank" />
										<span class="c-name">
											<span class="chev-space" />
											Show {p.models.length - MODELS_SHOWN} more {p.models.length - MODELS_SHOWN === 1 ? "model" : "models"}
										</span>
									</button>
								)}
							</div>
						);
					})
				)}
			</div>

			<KeyUsageSection range={range} />
		</div>
	);
}
