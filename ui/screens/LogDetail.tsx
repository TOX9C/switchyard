import { useEffect, useState } from "preact/hooks";
import { apiGet } from "../api.ts";
import { ErrorNote, Status, WarnIcon, providerModel } from "../components.tsx";
import { formatDuration, formatLatency, formatTokens, formatTps } from "../format.ts";
import type { LogEntry } from "../types.ts";

type Body = { request: unknown; response: unknown };
type Detail = { entry: LogEntry; body: Body | null };
type Tab = "conversation" | "attempts" | "raw";

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Rec) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

const MESSAGES_SHOWN = 24;
const CLAMP = 1800;

// Message content is a string or an array of parts (text, image, ...).
function contentText(c: unknown): { text: string; images: number } {
	if (typeof c === "string") return { text: c, images: 0 };
	let images = 0;
	const parts: string[] = [];
	for (const p of arr(c)) {
		const r = rec(p);
		if (typeof r.text === "string") parts.push(r.text);
		else if (r.type === "image_url" || r.type === "image" || r.type === "input_image") images++;
		else if (typeof p === "string") parts.push(p);
	}
	return { text: parts.join("\n\n"), images };
}

function prettyArgs(raw: unknown): string {
	if (typeof raw !== "string") return JSON.stringify(raw, null, 2);
	try {
		return JSON.stringify(JSON.parse(raw), null, 2);
	} catch {
		return raw;
	}
}

function Clamp(props: { text: string; mono?: boolean }) {
	const [open, setOpen] = useState(false);
	const long = props.text.length > CLAMP;
	const shown = open || !long ? props.text : `${props.text.slice(0, CLAMP)}…`;
	return (
		<>
			<pre class={`msg-text${props.mono ? " mono" : ""}`}>{shown}</pre>
			{long && (
				<button class="text-btn" onClick={() => setOpen(!open)}>
					{open ? "Show less" : `Show all ${props.text.length.toLocaleString()} characters`}
				</button>
			)}
		</>
	);
}

function ToolCalls(props: { calls: unknown[] }) {
	return (
		<>
			{props.calls.map((c, i) => {
				const r = rec(c);
				const fn = rec(r.function);
				return (
					<details class="tool-call" key={i} open={props.calls.length <= 3}>
						<summary>
							<span class="tool-tag">tool call</span>
							<span class="mono-inline">{str(fn.name) || "?"}</span>
							{str(r.id) !== "" && <span class="muted mono-inline"> {str(r.id)}</span>}
						</summary>
						<Clamp text={prettyArgs(fn.arguments)} mono />
					</details>
				);
			})}
		</>
	);
}

function Message(props: { m: unknown; final?: boolean }) {
	const m = rec(props.m);
	const role = str(m.role) || "message";
	const { text, images } = contentText(m.content);
	const reasoning = str(m.reasoning_content) || str(m.reasoning);
	const calls = arr(m.tool_calls);
	const isSystem = role === "system" || role === "developer";
	const body = (
		<>
			{reasoning !== "" && (
				<details class="reasoning">
					<summary>Reasoning · {reasoning.length.toLocaleString()} characters</summary>
					<Clamp text={reasoning} />
				</details>
			)}
			{text !== "" && <Clamp text={text} mono={role === "tool"} />}
			{images > 0 && (
				<div class="muted">
					{images} {images === 1 ? "image" : "images"}
				</div>
			)}
			{calls.length > 0 && <ToolCalls calls={calls} />}
			{text === "" && reasoning === "" && calls.length === 0 && images === 0 && <div class="muted">(empty)</div>}
		</>
	);
	return (
		<div class={`msg msg-${role}${props.final ? " msg-final" : ""}`}>
			<div class="msg-head">
				<span class="msg-role">{props.final ? "response" : role}</span>
				{role === "tool" && str(m.tool_call_id) !== "" && (
					<span class="muted mono-inline">result for {str(m.tool_call_id)}</span>
				)}
				{str(m.name) !== "" && <span class="muted mono-inline">{str(m.name)}</span>}
			</div>
			{isSystem ? (
				<details>
					<summary class="muted">System prompt · {text.length.toLocaleString()} characters</summary>
					{body}
				</details>
			) : (
				body
			)}
		</div>
	);
}

function Conversation(props: { body: Body | null; entry: LogEntry }) {
	const [all, setAll] = useState(false);
	if (props.body === null) {
		return (
			<div class="empty">
				{props.entry.status === "running"
					? "The conversation appears here when the request finishes."
					: "No conversation was saved for this request."}
			</div>
		);
	}
	const req = rec(props.body.request);
	const messages = arr(req.messages);
	const tools = arr(req.tools)
		.map((t) => str(rec(rec(t).function).name) || str(rec(t).name))
		.filter((n) => n !== "");
	const hidden = all ? 0 : Math.max(0, messages.length - MESSAGES_SHOWN);
	const params = (["max_tokens", "temperature", "reasoning_effort", "stream"] as const)
		.filter((k) => req[k] !== undefined)
		.map((k) => `${k} ${String(req[k])}`);
	return (
		<div class="conv">
			<div class="conv-meta muted">
				{messages.length} {messages.length === 1 ? "message" : "messages"}
				{params.length > 0 && ` · ${params.join(" · ")}`}
			</div>
			{tools.length > 0 && (
				<details class="conv-tools">
					<summary>
						{tools.length} {tools.length === 1 ? "tool" : "tools"} available
					</summary>
					<div class="chips">
						{tools.map((t) => (
							<span class="chip mono-inline" key={t}>
								{t}
							</span>
						))}
					</div>
				</details>
			)}
			{hidden > 0 && (
				<button class="text-btn conv-more" onClick={() => setAll(true)}>
					Show {hidden} earlier {hidden === 1 ? "message" : "messages"}
				</button>
			)}
			{messages.slice(hidden).map((m, i) => (
				<Message m={m} key={hidden + i} />
			))}
			{props.body.response !== null && props.body.response !== undefined ? (
				<Message m={props.body.response} final />
			) : (
				props.entry.status !== "running" && <div class="empty">No response was received.</div>
			)}
		</div>
	);
}

function Attempts(props: { entry: LogEntry }) {
	const e = props.entry;
	if (e.attemptDetails.length === 0) return <div class="empty">No key attempts recorded.</div>;
	return (
		<table class="tbl">
			<thead>
				<tr>
					<th>#</th>
					<th>Key</th>
					<th>Outcome</th>
					<th class="num">HTTP</th>
					<th class="num">Cooldown until</th>
					<th class="num">Waited</th>
				</tr>
			</thead>
			<tbody>
				{e.attemptDetails.map((a, i) => (
					<tr key={i}>
						<td class="num muted">{i + 1}</td>
						<td data-label="Key" class="mono-inline">{a.credentialLabel}</td>
						<td data-label="Outcome" class="mono-inline">{a.outcome}</td>
						<td data-label="HTTP" class="num">{a.httpStatus ?? "—"}</td>
						<td data-label="Cooldown until" class="num">
							{a.cooldownUntil === null ? "—" : new Date(a.cooldownUntil).toLocaleTimeString()}
						</td>
						<td data-label="Waited" class="num">{formatDuration(a.waitedMs)}</td>
					</tr>
				))}
			</tbody>
		</table>
	);
}

export function LogDetail(props: { requestId: string; onClose: () => void }) {
	const [d, setD] = useState<Detail | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [tab, setTab] = useState<Tab>("conversation");

	useEffect(() => {
		let gone = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		setD(null);
		setError(null);
		const fetchOnce = () =>
			apiGet<Detail>(`/api/logs/${encodeURIComponent(props.requestId)}`)
				.then((r) => {
					if (gone) return;
					setD(r);
					// A running request is re-read until it finishes.
					if (r.entry.status === "running") timer = setTimeout(fetchOnce, 1500);
				})
				.catch((e) => !gone && setError(e));
		fetchOnce();
		return () => {
			gone = true;
			if (timer !== null) clearTimeout(timer);
		};
	}, [props.requestId]);

	useEffect(() => {
		const onKey = (ev: KeyboardEvent) => ev.key === "Escape" && props.onClose();
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [props.onClose]);

	const e = d?.entry;
	const kv = (k: string, v: preact.ComponentChildren) => (
		<div class="kv">
			<span class="k">{k}</span>
			<span>{v}</span>
		</div>
	);
	return (
		<>
			<div class="scrim" onClick={props.onClose} />
			<div class="panel panel-wide" role="dialog" aria-label="Request detail">
				<div class="panel-head">
					<div>
						<div class="panel-title mono-inline">{e === undefined ? "Request" : e.model}</div>
						<div class="muted mono-inline">{props.requestId}</div>
					</div>
					<button onClick={props.onClose}>Close</button>
				</div>
				<ErrorNote error={error} />
				{e !== undefined && (
					<>
						<div class="detail-grid">
							{kv("Status", e.status === "running" ? <span class="run-badge"><span class="run-dot" />running</span> : <Status status={e.status} httpStatus={e.httpStatus} />)}
							{kv("Started", new Date(e.startedAt).toLocaleString())}
							{kv("Route", <span class="mono-inline">{providerModel(e)}</span>)}
							{kv("Client", `${e.client} · ${e.clientProtocol} → ${e.upstreamProtocol}`)}
							{kv("Key", <span class="mono-inline">{e.credentialLabels.join(" → ") || "—"}</span>)}
							{kv("Latency", formatLatency(e.latencyMs))}
							{kv(
								"Tokens",
								e.inputTokens == null && e.outputTokens == null
									? "—"
									: `${formatTokens(e.inputTokens ?? 0)} in · ${formatTokens(e.outputTokens ?? 0)} out`,
							)}
							{kv("TPS", e.tps === null ? "—" : formatTps(e.tps))}
						</div>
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
						<div class="seg mt-12" role="tablist">
							{(
								[
									["conversation", "Conversation"],
									["attempts", `Key attempts (${e.attemptDetails.length})`],
									["raw", "Raw JSON"],
								] as Array<[Tab, string]>
							).map(([t, label]) => (
								<button key={t} role="tab" aria-selected={tab === t} class={tab === t ? "on" : ""} onClick={() => setTab(t)}>
									{label}
								</button>
							))}
						</div>
						<div class="mt-12">
							{tab === "conversation" && <Conversation body={d?.body ?? null} entry={e} />}
							{tab === "attempts" && <Attempts entry={e} />}
							{tab === "raw" && <Clamp text={JSON.stringify(d, null, 2)} mono />}
						</div>
					</>
				)}
				{d === null && error === null && <div class="empty">Loading…</div>}
			</div>
		</>
	);
}
