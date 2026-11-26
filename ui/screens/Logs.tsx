import { useEffect, useState } from "preact/hooks";
import { Status, WarnIcon, providerModel } from "../components.tsx";
import { formatDuration, formatLatency, formatTime, formatTps } from "../format.ts";
import { subscribeLogs } from "../logs.ts";
import type { LogEntry } from "../types.ts";

const MAX_ROWS = 200;

export function Logs() {
	const [rows, setRows] = useState<LogEntry[]>([]);
	const [paused, setPaused] = useState(false);
	const [pending, setPending] = useState<LogEntry[] | null>(null);
	const [selected, setSelected] = useState<LogEntry | null>(null);

	// paused is read inside the subscription callback; mirror it in a ref so the
	// stable subscription sees the current value without resubscribing.
	const pausedRef = useState({ current: false })[0];
	pausedRef.current = paused;

	useEffect(() => {
		return subscribeLogs((entries) => {
			const list = entries.slice(0, MAX_ROWS);
			if (pausedRef.current) setPending(list);
			else setRows(list);
		});
	}, []);

	const togglePause = () => {
		if (paused) {
			setPaused(false);
			if (pending !== null) {
				setRows(pending.slice(0, MAX_ROWS));
				setPending(null);
			}
		} else {
			setPaused(true);
		}
	};

	return (
		<div>
			<div class="section-head">
				<h1>Logs</h1>
				<button onClick={togglePause}>{paused ? "Resume" : "Pause"}</button>
			</div>
			{paused && (
				<div class="note">
					Paused — events are buffered, not dropped.
					{pending !== null ? ` ${pending.length} buffered.` : ""}
				</div>
			)}
			{rows.length === 0 ? (
				<div class="empty">No requests yet.</div>
			) : (
				<table class="tbl">
					<thead>
						<tr>
							<th>Time</th>
							<th>Client</th>
							<th>Protocol</th>
							<th>Provider / model</th>
							<th>Key</th>
							<th>Status</th>
							<th class="num">Latency</th>
							<th class="num">TPS</th>
						</tr>
					</thead>
					<tbody>
						{rows.map((e) => (
							<tr
								key={e.requestId}
								onClick={() => setSelected(e)}
								class="clickable"
							>
								<td data-label="Time" class="num">
									{formatTime(e.startedAt)}
								</td>
								<td data-label="Client">{e.client}</td>
								<td data-label="Protocol" class="mono-inline">
									{e.clientProtocol}
								</td>
								<td data-label="Provider / model" class="mono-inline">
									{providerModel(e)}
								</td>
								<td data-label="Key" class="mono-inline">
									<KeyCell entry={e} />
								</td>
								<td data-label="Status">
									<Status status={e.status} httpStatus={e.httpStatus} />
								</td>
								<td data-label="Latency" class="num">
									{formatLatency(e.latencyMs)}
								</td>
								<td data-label="TPS" class="num">
									{formatTps(e.tps)}
								</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
			{selected !== null && (
				<LogDetail entry={selected} onClose={() => setSelected(null)} />
			)}
		</div>
	);
}

// The key that served (or last tried) the request; earlier tries show as +N.
function KeyCell(props: { entry: LogEntry }) {
	const labels = props.entry.credentialLabels;
	const last = labels[labels.length - 1];
	if (last === undefined) return <span class="muted">—</span>;
	const earlier = labels.length - 1;
	return (
		<span title={earlier > 0 ? `Tried ${labels.join(" → ")}` : undefined}>
			{last}
			{earlier > 0 && <span class="muted"> +{earlier}</span>}
		</span>
	);
}

function LogDetail(props: { entry: LogEntry; onClose: () => void }) {
	const e = props.entry;
	return (
		<div class="panel" role="dialog" aria-label="Request detail">
			<div class="section-head">
				<h2 class="mt-0">Request</h2>
				<button onClick={props.onClose}>Close</button>
			</div>
			<div class="kv"><span class="k">Time</span><span class="num">{formatTime(e.startedAt)}</span></div>
			<div class="kv"><span class="k">Finished</span><span class="num">{e.finishedAt === null ? "—" : formatTime(e.finishedAt)}</span></div>
			<div class="kv"><span class="k">Client</span><span>{e.client}</span></div>
			<div class="kv"><span class="k">Client protocol</span><span class="mono-inline">{e.clientProtocol}</span></div>
			<div class="kv"><span class="k">Upstream protocol</span><span class="mono-inline">{e.upstreamProtocol}</span></div>
			<div class="kv"><span class="k">Route</span><span class="mono-inline">{providerModel(e)}</span></div>
			<div class="kv"><span class="k">Status</span><span><Status status={e.status} httpStatus={e.httpStatus} /></span></div>
			<div class="kv"><span class="k">Latency</span><span class="num">{formatLatency(e.latencyMs)}</span></div>
			<div class="kv"><span class="k">TPS</span><span class="num">{formatTps(e.tps)}</span></div>
			<div class="kv"><span class="k">Attempts</span><span class="num">{e.attempts}</span></div>
			<div class="kv"><span class="k">Key labels</span><span>{e.credentialLabels.join(", ") || "—"}</span></div>
			{e.error !== null && (
				<div class="notice mt-12" role="alert">
					<WarnIcon />
					<span>
						<span class="mono-inline">{e.error.code}</span>: {e.error.message}
						{e.error.retryAfterMs !== undefined && (
							<span class="muted"> (retry after {formatDuration(e.error.retryAfterMs)})</span>
						)}
					</span>
				</div>
			)}
			<h2>Key attempts</h2>
			{e.attemptDetails.length === 0 ? (
				<div class="empty">No key attempts recorded.</div>
			) : (
				<table class="tbl">
					<thead>
						<tr>
							<th>Key</th>
							<th>Outcome</th>
							<th class="num">HTTP</th>
							<th>Cooldown until</th>
							<th class="num">Waited</th>
						</tr>
					</thead>
					<tbody>
						{e.attemptDetails.map((a, i) => (
							<tr key={i}>
								<td data-label="Key">{a.credentialLabel}</td>
								<td data-label="Outcome" class="mono-inline">{a.outcome}</td>
								<td data-label="HTTP" class="num">{a.httpStatus ?? "—"}</td>
								<td data-label="Cooldown until" class="num">
									{a.cooldownUntil === null ? "—" : formatTime(new Date(a.cooldownUntil).toISOString())}
								</td>
								<td data-label="Waited" class="num">{formatDuration(a.waitedMs)}</td>
							</tr>
						))}
					</tbody>
				</table>
			)}
		</div>
	);
}
