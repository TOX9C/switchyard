import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { getCall, subscribeLogs } from "../api/logs.ts";
import type { Attempt, CallDetail, TokenBreakdown } from "../api/types.ts";
import { buildConversation, payloadSections, type Turn } from "../conversation.ts";
import { Card, Chip, CopyButton, Empty, Icon, IconBtn, LiveDot, Tabs, providerColor } from "../components.tsx";
import { formatBytes, formatDateTime, formatDuration, formatTimeLeft, formatTokens, UNKNOWN } from "../format.ts";

type Tab = "overview" | "payloads";

function durationOf(start: number, end: number | null, now: number): string {
	return formatDuration(Math.max(0, (end ?? now) - start));
}

function StatusChip(props: { status: number | null; failure: string | null }): JSX.Element {
	if (props.failure !== null) return <Chip tone="bad">{props.failure}</Chip>;
	if (props.status === null) return <Chip tone="dim">—</Chip>;
	const tone = props.status >= 200 && props.status < 300 ? "ok" : props.status >= 400 && props.status < 500 ? "low" : "bad";
	return <Chip tone={tone}>{props.status}</Chip>;
}

function TokenGrid(props: { tokens: TokenBreakdown }): JSX.Element {
	const t = props.tokens;
	const rows: [string, string][] = [
		["Input total", formatTokens(t.input.total)],
		["· uncached", formatTokens(t.input.uncached)],
		["· cache read", formatTokens(t.input.cacheRead)],
		["· cache write", formatTokens(t.input.cacheWrite)],
		["Output total", formatTokens(t.output.total)],
		["· non-reasoning", formatTokens(t.output.nonReasoning)],
		["· reasoning", formatTokens(t.output.reasoning)],
		["Unclassified", formatTokens(t.unclassified)],
		["Total", formatTokens(t.total)],
	];
	return (
		<div class="kv-grid">
			{rows.map(([k, v]) => (
				<div class="kv" key={k}>
					<div class="kv-k">{k}</div>
					<div class="kv-v">{v}</div>
				</div>
			))}
			<div class="kv">
				<div class="kv-k">Quality</div>
				<div class="kv-v">
					<Chip tone={t.quality === "complete" ? "ok" : t.quality === "inconsistent" ? "low" : "dim"}>{t.quality}</Chip>
				</div>
			</div>
		</div>
	);
}

function AttemptCard(props: { attempt: Attempt; index: number; now: number; provider: string }): JSX.Element {
	const a = props.attempt;
	return (
		<div class="attempt">
			<div class="attempt-h">
				<span class="mono dim">#{props.index + 1}</span>
				<span style={{ color: providerColor(props.provider) }}>{a.accountLabel || a.accountId}</span>
				<StatusChip status={a.status} failure={a.failure} />
				<span class="mono dim">{formatDateTime(a.startedAt)} → {a.endedAt === null ? "…" : formatDateTime(a.endedAt)}</span>
				<span class="mono dim">{durationOf(a.startedAt, a.endedAt, props.now)}</span>
				<span class="spacer" style={{ flex: 1 }} />
				{a.benched !== null && (
					<Chip tone="low">
						benched {a.benched.scope} · {a.benched.reason} · {formatTimeLeft(a.benched.until, props.now)}
					</Chip>
				)}
			</div>
			{a.errorSummary !== null && <div class="mono" style={{ color: "var(--bad)", fontSize: "12px" }}>{a.errorSummary}</div>}
		</div>
	);
}

function TurnView(props: { turn: Turn }): JSX.Element {
	const t = props.turn;
	return (
		<div class={`msg ${t.role}`}>
			<div class="msg-role">
				{t.role}
				{t.name !== undefined && <span class="dim">· {t.name}</span>}
				{t.toolCallId !== undefined && <span class="dim mono">· {t.toolCallId}</span>}
				{t.images !== undefined && t.images > 0 && <span class="dim">· {t.images} image{t.images > 1 ? "s" : ""}</span>}
			</div>
			{t.reasoning !== undefined && <div class="msg-reason">{t.reasoning}</div>}
			<div class="msg-text">{t.text}</div>
			{t.toolCalls?.map((c, i) => (
				<pre class="tool-call" key={i}>{c.name}({c.args})</pre>
			))}
		</div>
	);
}

function Conversation(props: { clientRequest: unknown; clientResponse: unknown }): JSX.Element {
	const conv = useMemo(
		() => buildConversation(props.clientRequest, props.clientResponse),
		[props.clientRequest, props.clientResponse],
	);
	if (conv.request.length === 0 && conv.reply.length === 0) {
		return <Empty icon="inbox" title="No conversation" sub="The recorded payloads could not be parsed into messages." />;
	}
	return (
		<div class="conv">
			{conv.request.map((t) => <TurnView key={t.id} turn={t} />)}
			{conv.reply.length > 0 && (
				<>
					<div class="conv-divider">response</div>
					{conv.reply.map((t) => <TurnView key={t.id} turn={t} />)}
				</>
			)}
		</div>
	);
}

function PayloadSections(props: { artifact: NonNullable<CallDetail["artifact"]> }): JSX.Element {
	const sections = useMemo(() => payloadSections(props.artifact), [props.artifact]);
	return (
		<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
			{sections.map((s) => (
				<details class="payload-section" key={s.key} open={s.key === "client-request"}>
					<summary>
						<Icon name="chevronRight" size={12} class="chev" />
						{s.title}
						{s.omitted && <Chip tone="low">omitted</Chip>}
						<span class="actions">
							{s.json !== null && <CopyButton text={s.json} label="Copy JSON" />}
						</span>
					</summary>
					{s.omitted ? (
						<div class="payload-omitted">Section omitted — the call log artifact size limit was exceeded.</div>
					) : (
						<pre class="payload-json">{s.json}</pre>
					)}
				</details>
			))}
		</div>
	);
}

export function LogDetail(props: { id: string; onClose: () => void; onNavigate: (id: string) => void }): JSX.Element {
	const [detail, setDetail] = useState<CallDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [tab, setTab] = useState<Tab>("overview");
	const [now, setNow] = useState(() => Date.now());
	const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		const ac = new AbortController();
		setDetail(null);
		setError(null);
		getCall(props.id, ac.signal)
			.then(setDetail)
			.catch((e) => { if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "failed to load call"); });
		return () => ac.abort();
	}, [props.id]);

	// Live-update the open call while it streams.
	useEffect(() => {
		const unsub = subscribeLogs({
			onUpsert: (call) => {
				if (call.id !== props.id) return;
				if (refreshTimer.current !== null) return;
				refreshTimer.current = setTimeout(() => {
					refreshTimer.current = null;
					void getCall(props.id).then(setDetail).catch(() => {});
				}, 1500);
			},
		});
		const tick = setInterval(() => setNow(Date.now()), 1000);
		return () => {
			unsub();
			clearInterval(tick);
			if (refreshTimer.current !== null) clearTimeout(refreshTimer.current);
		};
	}, [props.id]);

	const call = detail?.call ?? null;

	return (
		<>
			<div class="detail-scrim" onClick={props.onClose} />
			<aside class="detail-panel">
				<header class="detail-head">
					<IconBtn icon="chevronLeft" title="Previous in conversation" disabled={detail?.prev == null} onClick={() => detail?.prev && props.onNavigate(detail.prev.id)} />
					<IconBtn icon="chevronRight" title="Next in conversation" disabled={detail?.next == null} onClick={() => detail?.next && props.onNavigate(detail.next.id)} />
					<strong class="mono" style={{ fontSize: "12.5px" }}>{props.id.slice(0, 8)}</strong>
					{call !== null && <LiveDot state={call.state} />}
					<span class="spacer" />
					<Tabs<Tab>
						options={[{ value: "overview", label: "Overview" }, { value: "payloads", label: "Payloads" }]}
						value={tab}
						onChange={setTab}
					/>
					<IconBtn icon="x" title="Close" onClick={props.onClose} />
				</header>
				<div class="detail-body">
					{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
					{detail === null && error === null && <Empty title="Loading…" />}
					{detail !== null && call !== null && (
						<>
							{tab === "overview" && (
								<>
									<Card>
										<div class="kv-grid">
											<Kv k="Call id" v={<span class="mono">{call.id}</span>} copy={call.id} />
											<Kv k="State" v={<LiveDot state={call.state} />} extra={call.state} />
											<Kv k="Started" v={formatDateTime(call.startedAt)} />
											<Kv k="First byte" v={call.firstByteAt === null ? UNKNOWN : `${formatDateTime(call.firstByteAt)} (${formatDuration(call.firstByteAt - call.startedAt)})`} />
											<Kv k="Ended" v={call.endedAt === null ? "in flight" : formatDateTime(call.endedAt)} />
											<Kv k="Duration" v={durationOf(call.startedAt, call.endedAt, now)} />
											<Kv k="Provider" v={<span class="state-cell"><span class="pmark" style={{ background: providerColor(call.provider) }} />{call.provider}</span>} />
											<Kv k="Model" v={<span class="mono">{call.model}</span>} />
											<Kv k="Client" v={`${call.client} · ${call.clientProtocol}${call.stream ? " · stream" : ""}`} />
											<Kv k="Session" v={call.sessionId === null ? UNKNOWN : <span class="mono">{call.sessionId}</span>} />
											<Kv k="Account" v={call.accountLabel ?? call.accountId ?? UNKNOWN} />
											<Kv k="Sticky" v={call.sticky ?? UNKNOWN} />
											<Kv k="Status" v={<StatusChip status={call.status} failure={call.failure} />} />
										</div>
										{call.errorSummary !== null && (
											<div class="note" style={{ marginTop: 14, borderColor: "rgba(248,113,113,0.25)" }}>
												<Icon name="alert" size={14} /> <span class="mono">{call.errorSummary}</span>
											</div>
										)}
									</Card>

									<Card>
										<h3 class="section-title">Tokens</h3>
										{call.tokens === null ? (
											<p class="dim">No token usage recorded{call.state === "pending" || call.state === "streaming" ? " yet" : ""}.</p>
										) : <TokenGrid tokens={call.tokens} />}
									</Card>

									<Card>
										<h3 class="section-title">Attempts ({call.attempts.length})</h3>
										{call.attempts.length === 0 ? (
											<p class="dim">No upstream attempts recorded.</p>
										) : (
											<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
												{call.attempts.map((a, i) => <AttemptCard key={i} attempt={a} index={i} now={now} provider={call.provider} />)}
											</div>
										)}
									</Card>

									{detail.artifactState !== "none" && detail.artifactState !== "ready" && (
										<div class="note"><Icon name="alert" size={14} /> Payload artifact is {detail.artifactState}{detail.artifactBytes !== null ? ` (${formatBytes(detail.artifactBytes)})` : ""}.</div>
									)}
								</>
							)}

							{tab === "payloads" && (
								<>
									<Card>
										<h3 class="section-title">Conversation</h3>
										{detail.artifact === null ? (
											<Empty icon="inbox" title="No payload recorded" sub={detail.artifactState === "none" ? "This call predates payload capture or the artifact was not kept." : `Artifact state: ${detail.artifactState}.`} />
										) : (
											<Conversation clientRequest={detail.artifact.clientRequest} clientResponse={detail.artifact.clientResponse} />
										)}
									</Card>
									{detail.artifact !== null && (
										<Card>
											<h3 class="section-title">Raw payloads</h3>
											<PayloadSections artifact={detail.artifact} />
										</Card>
									)}
								</>
							)}
						</>
					)}
				</div>
			</aside>
		</>
	);
}

function Kv(props: { k: string; v: ComponentChildren; copy?: string; extra?: string }): JSX.Element {
	return (
		<div class="kv">
			<div class="kv-k">{props.k}</div>
			<div class="kv-v">
				{props.v}
				{props.copy !== undefined && (
					<span style={{ marginLeft: 6, verticalAlign: "middle" }}>
						<CopyButton text={props.copy} />
					</span>
				)}
				{props.extra !== undefined && props.extra !== "" && <div class="dim" style={{ fontSize: "11px" }}>{props.extra}</div>}
			</div>
		</div>
	);
}

