import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { getCall, subscribeLogs } from "../api/logs.ts";
import type { Attempt, Call, CallDetail, TokenBreakdown } from "../api/types.ts";
import { buildConversation, payloadSections, type Turn } from "../conversation.ts";
import { Card, CardHeader, Chip, Collapsible, CopyButton, Empty, Icon, IconBtn, ProviderLogo, StatusDot, providerColor } from "../components.tsx";
import type { StatusTone } from "../components.tsx";
import { formatBytes, formatDateTime, formatDuration, formatTimeLeft, formatTokens, UNKNOWN } from "../format.ts";

function durationOf(start: number, end: number | null, now: number): string {
	return formatDuration(Math.max(0, (end ?? now) - start));
}

function stateTone(state: string): "ok" | "bad" | "dim" | "live" {
	if (state === "pending" || state === "streaming") return "live";
	if (state === "done") return "ok";
	if (state === "cancelled") return "dim";
	return "bad";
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
					<div class="kv-v mono">{v}</div>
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

function Timings(props: { call: Call; now: number }): JSX.Element {
	const c = props.call;
	const items: [string, string][] = [
		["Started", formatDateTime(c.startedAt)],
		["First byte", c.firstByteAt === null ? "not recorded" : `${formatDateTime(c.firstByteAt)} · TTFT ${formatDuration(c.firstByteAt - c.startedAt)}`],
		["Ended", c.endedAt === null ? "in flight" : formatDateTime(c.endedAt)],
		["Duration", durationOf(c.startedAt, c.endedAt, props.now)],
	];
	return (
		<div class="timings">
			{items.map(([k, v]) => (
				<div class="timing" key={k}>
					<div class="timing-k">{k}</div>
					<div class="timing-v mono">{v}</div>
				</div>
			))}
		</div>
	);
}

function attemptTone(a: Attempt): StatusTone {
	if (a.endedAt === null) return "live";
	if (a.failure !== null) return "bad";
	if (a.status === null) return "dim";
	if (a.status >= 200 && a.status < 300) return "ok";
	if (a.status >= 400 && a.status < 500) return "warn";
	return "bad";
}

function AttemptItem(props: { attempt: Attempt; index: number; now: number; provider: string; last: boolean }): JSX.Element {
	const a = props.attempt;
	return (
		<div class="tl-item">
			<div class="tl-rail">
				<span class={`tl-dot tl-${attemptTone(a)}`} />
				{!props.last && <span class="tl-line" />}
			</div>
			<div class="tl-body">
				<div class="tl-h">
					<span class="mono dim">#{props.index + 1}</span>
					<span style={{ color: providerColor(props.provider) }}>{a.accountLabel || a.accountId}</span>
					<StatusChip status={a.status} failure={a.failure} />
					<span class="mono dim">
						{formatDateTime(a.startedAt)} → {a.endedAt === null ? "…" : formatDateTime(a.endedAt)}
					</span>
					<span class="mono dim">{durationOf(a.startedAt, a.endedAt, props.now)}</span>
					<span class="spacer" />
					{a.benched !== null && (
						<Chip tone="low">
							benched {a.benched.scope} · {a.benched.reason} · {formatTimeLeft(a.benched.until, props.now)}
						</Chip>
					)}
				</div>
				{a.errorSummary !== null && <div class="mono tl-err">{a.errorSummary}</div>}
			</div>
		</div>
	);
}

function TurnView(props: { turn: Turn }): JSX.Element {
	const t = props.turn;
	return (
		<div class={`msg msg-${t.role}`}>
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
		<div class="payloads">
			{sections.map((s) => (
				<Collapsible
					key={s.key}
					title={s.title}
					sub={s.omitted ? "omitted — artifact size limit" : undefined}
					defaultOpen={s.key === "client-request"}
					right={s.json !== null ? <CopyButton text={s.json} label="Copy JSON" /> : undefined}
				>
					{s.omitted ? (
						<div class="payload-omitted">Section omitted — the call log artifact size limit was exceeded.</div>
					) : (
						<pre class="payload-json">{s.json}</pre>
					)}
				</Collapsible>
			))}
		</div>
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

export function LogDetail(props: { id: string; onClose: () => void; onNavigate: (id: string) => void }): JSX.Element {
	const [detail, setDetail] = useState<CallDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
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
					<span class="mono detail-id" title={props.id}>{props.id.slice(0, 10)}</span>
					<CopyButton text={props.id} label="Copy ID" />
					{call !== null && (
						<>
							<StatusDot tone={stateTone(call.state)} title={call.state} />
							<Chip tone={stateTone(call.state)}>{call.state}</Chip>
							<span class="state-cell detail-prov">
								<ProviderLogo id={call.provider} size={16} />
								<span>{call.provider}</span>
								<span class="mono dim">{call.model}</span>
							</span>
						</>
					)}
					<span class="spacer" />
					<IconBtn icon="x" title="Close" onClick={props.onClose} />
				</header>
				<div class="detail-body">
					{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
					{detail === null && error === null && <Empty title="Loading…" />}
					{detail !== null && call !== null && (
						<>
							<Timings call={call} now={now} />

							<Card>
								<div class="kv-grid">
									<Kv k="Call id" v={<span class="mono">{call.id}</span>} copy={call.id} />
									<Kv k="Client" v={`${call.client} · ${call.clientProtocol}${call.stream ? " · stream" : ""}`} />
									<Kv k="Session" v={call.sessionId === null ? UNKNOWN : <span class="mono">{call.sessionId}</span>} />
									<Kv k="Account" v={call.accountLabel ?? call.accountId ?? UNKNOWN} />
									<Kv k="Sticky" v={call.sticky ?? UNKNOWN} />
									<Kv k="Status" v={<StatusChip status={call.status} failure={call.failure} />} />
								</div>
								{call.errorSummary !== null && (
									<div class="note" style={{ marginTop: 14 }}>
										<Icon name="alert" size={14} /> <span class="mono">{call.errorSummary}</span>
									</div>
								)}
								{detail.artifactState !== "none" && detail.artifactState !== "ready" && (
									<div class="note" style={{ marginTop: 14 }}>
										<Icon name="alert" size={14} /> Payload artifact is {detail.artifactState}{detail.artifactBytes !== null ? ` (${formatBytes(detail.artifactBytes)})` : ""}.
									</div>
								)}
							</Card>

							<Card>
								<CardHeader title="Tokens" />
								{call.tokens === null ? (
									<p class="dim">Token usage not recorded{call.state === "pending" || call.state === "streaming" ? " yet" : " — imported calls carry no breakdown"}.</p>
								) : (
									<>
										<TokenGrid tokens={call.tokens} />
										{call.tokens.quality !== "complete" && (
											<p class="dim" style={{ marginTop: 10, fontSize: "12px" }}>
												{call.tokens.quality === "unclassified"
													? "Token breakdown not recorded for this imported call; only recorded totals are shown."
													: "Token totals are inconsistent across the recorded usage fields."}
											</p>
										)}
									</>
								)}
							</Card>

							<Card>
								<CardHeader title="Attempts" sub={`${call.attempts.length} upstream attempt${call.attempts.length === 1 ? "" : "s"}`} />
								{call.attempts.length === 0 ? (
									<p class="dim">No upstream attempts recorded.</p>
								) : (
									<div class="timeline">
										{call.attempts.map((a, i) => (
											<AttemptItem key={i} attempt={a} index={i} now={now} provider={call.provider} last={i === call.attempts.length - 1} />
										))}
									</div>
								)}
							</Card>

							<Card>
								<CardHeader title="Conversation" />
								{detail.artifact === null ? (
									<Empty icon="inbox" title="Payloads not recorded" sub="Imported calls and calls predating capture have no upstream payloads." />
								) : (
									<Conversation clientRequest={detail.artifact.clientRequest} clientResponse={detail.artifact.clientResponse} />
								)}
							</Card>

							{detail.artifact !== null && (
								<Card>
									<CardHeader title="Raw payloads" />
									<PayloadSections artifact={detail.artifact} />
								</Card>
							)}
						</>
					)}
				</div>
			</aside>
		</>
	);
}
