import { useEffect, useMemo, useState } from "preact/hooks";
import { apiGet } from "../api.ts";
import { ErrorNote } from "../components.tsx";
import { formatCount, useDisplay } from "../display.ts";
import { formatTime, formatTokens, formatTps } from "../format.ts";
import type { KeyUsage } from "../types.ts";

const SHOWN = 20;

// Time alone for today, date and time for anything older.
function lastUsed(ms: number): string {
	if (ms <= 0) return "—";
	const d = new Date(ms);
	if (d.toDateString() === new Date().toDateString()) return formatTime(d.toISOString());
	return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

// Upstream keys the proxy spent in the range: one row per key, busiest first.
export function KeyUsageSection(props: { range: "today" | "month" | "all" }) {
	const prefs = useDisplay();
	const [keys, setKeys] = useState<KeyUsage[] | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [conn, setConn] = useState("all");
	const [query, setQuery] = useState("");
	const [showAll, setShowAll] = useState(false);

	useEffect(() => {
		let gone = false;
		setKeys(null);
		setError(null);
		apiGet<{ keys: KeyUsage[] }>(`/api/usage/keys?range=${props.range}`)
			.then((r) => !gone && setKeys(r.keys))
			.catch((e) => !gone && setError(e));
		return () => {
			gone = true;
		};
	}, [props.range]);

	const conns = useMemo(() => {
		const m = new Map<string, string>();
		for (const k of keys ?? []) m.set(`${k.providerId}/${k.connectionId}`, `${k.providerId} · ${k.connectionLabel}`);
		return [...m.entries()];
	}, [keys]);

	const q = query.trim().toLowerCase();
	const rows = (keys ?? []).filter(
		(k) =>
			(conn === "all" || `${k.providerId}/${k.connectionId}` === conn) &&
			(q === "" || k.credentialLabel.toLowerCase().includes(q)),
	);
	const shown = showAll || q !== "" ? rows : rows.slice(0, SHOWN);
	const c = (n: number) => formatCount(n, prefs.compactNumbers);
	const attempts = rows.reduce((s, k) => s + k.attempts, 0);

	return (
		<section class="module key-usage" aria-label="Usage by upstream key">
			<div class="card-head">
				<span class="card-title">Upstream keys</span>
				<span class="muted">
					{keys === null ? "" : `${rows.length} ${rows.length === 1 ? "key" : "keys"} · ${c(attempts)} attempts`}
				</span>
			</div>
			<ErrorNote error={error} />
			<div class="rail">
				<input
					class="search"
					type="search"
					placeholder="Search key name"
					value={query}
					onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
					aria-label="Search keys"
				/>
				<select value={conn} onChange={(e) => setConn((e.target as HTMLSelectElement).value)} aria-label="Connection">
					<option value="all">All connections</option>
					{conns.map(([id, label]) => (
						<option key={id} value={id}>
							{label}
						</option>
					))}
				</select>
			</div>
			{keys === null ? (
				<div class="empty">{error === null ? "Reading keys…" : ""}</div>
			) : rows.length === 0 ? (
				<div class="empty">{keys.length === 0 ? "No key was used in this range." : "Nothing matches."}</div>
			) : (
				<table class="tbl">
					<thead>
						<tr>
							<th>Key</th>
							<th>Connection</th>
							<th class="num">Attempts</th>
							<th class="num">Failed</th>
							<th class="num">Tokens</th>
							<th class="num">TPS</th>
							<th class="num">Last used</th>
						</tr>
					</thead>
					<tbody>
						{shown.map((k) => (
							<tr key={`${k.providerId}/${k.connectionId}/${k.credentialId}`}>
								<td data-label="Key" class="mono-inline">{k.credentialLabel}</td>
								<td data-label="Connection" class="muted">
									{k.providerId} · {k.connectionLabel}
								</td>
								<td data-label="Attempts" class="num">{c(k.attempts)}</td>
								<td data-label="Failed" class={`num${k.failures > 0 ? "" : " muted"}`}>{c(k.failures)}</td>
								<td
									data-label="Tokens"
									class="num"
									title={`${k.inputTokens.toLocaleString()} in · ${k.outputTokens.toLocaleString()} out`}
								>
									{formatTokens(k.inputTokens + k.outputTokens)}
								</td>
								<td data-label="TPS" class="num">{k.tps === null ? "—" : formatTps(k.tps)}</td>
								<td data-label="Last used" class="num">
									{lastUsed(k.lastUsedAt)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{!showAll && q === "" && rows.length > SHOWN && (
				<button class="text-btn mt-8" onClick={() => setShowAll(true)}>
					Show all {rows.length} keys
				</button>
			)}
		</section>
	);
}
