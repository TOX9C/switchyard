import { useEffect, useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import { getCall, subscribeLogs } from "../api/logs.ts";
import type { Attempt, Call, CallDetail, CallNeighbor, TokenBreakdown } from "../api/types.ts";
import { Button, callTone, Chip, copyText, EmptyState, Icon, IconButton, ProviderLogo, Skeleton } from "../components.tsx";
import type { StatusTone } from "../components.tsx";
import { formatBytes, formatDateTime, formatDuration, formatTimeLeft, formatTokens, UNKNOWN } from "../format.ts";
import { timingSplit } from "./logs-model.ts";
import { LogConversation, PayloadSections } from "./logs-conversation.tsx";

function statusTone(status: number | null, failure: string | null): StatusTone {
	if (failure !== null) return "bad";
	if (status === null) return "dim";
	if (status >= 200 && status < 300) return "ok";
	if (status >= 400 && status < 500) return "warn";
	return "bad";
}

function StatusChip(props: { status: number | null; failure: string | null }): JSX.Element {
	return <Chip tone={statusTone(props.status, props.failure)}>{props.failure ?? props.status ?? UNKNOWN}</Chip>;
}

// A grouped inset section: caption above, rows inside one card.
function Group(props: { title: string; sub?: string; children?: ComponentChildren }): JSX.Element {
	return (
		<section class="dgroup">
			<h3 class="dgroup-h">
				{props.title}
				{props.sub !== undefined && <span class="dgroup-sub">{props.sub}</span>}
			</h3>
			<div class="dgroup-b">{props.children}</div>
		</section>
	);
}

function Row(props: { k: string; children?: ComponentChildren; sub?: boolean; strong?: boolean; mono?: boolean }): JSX.Element {
	return (
		<div class={`drow${props.sub ? " sub" : ""}${props.strong ? " strong" : ""}`}>
			<span class="drow-k">{props.k}</span>
			<span class={`drow-v${props.mono ? " mono" : ""}`}>{props.children}</span>
		</div>
	);
}

function Timing(props: { call: Call; now: number }): JSX.Element {
	const c = props.call;
	const split = timingSplit(c, props.now);
	const live = c.endedAt === null;
	return (
		<Group title="Timing">
			<div class="dtiming">
				{c.firstByteAt === null ? (
					<>
						<div class="dbar" role="img" aria-label={`Total ${formatDuration(split.totalMs)}, first byte not recorded`}>
							<span class={`dbar-stream${live ? " live" : ""}`} style={{ flexGrow: 1 }} />
						</div>
						<div class="dbar-legend"><span><i class="dkey stream" />Total {formatDuration(split.totalMs)} · first byte not recorded</span></div>
					</>
				) : (
					<>
						<div class="dbar" role="img" aria-label={`Waited ${formatDuration(split.waitMs)} for the first byte, then ${formatDuration(split.streamMs)} streaming`}>
							<span class="dbar-wait" style={{ flexGrow: split.wait }} />
							<span class={`dbar-stream${live ? " live" : ""}`} style={{ flexGrow: split.stream }} />
						</div>
						<div class="dbar-legend">
							<span><i class="dkey wait" />Waiting {formatDuration(split.waitMs)}</span>
							<span><i class="dkey stream" />Streaming {formatDuration(split.streamMs)}</span>
						</div>
					</>
				)}
			</div>
			<Row k="Started">{formatDateTime(c.startedAt)}</Row>
			<Row k="First byte">{c.firstByteAt === null ? "Not recorded" : `${formatDateTime(c.firstByteAt)} · TTFT ${formatDuration(c.firstByteAt - c.startedAt)}`}</Row>
			<Row k="Ended">{live ? "In flight" : formatDateTime(c.endedAt)}</Row>
			<Row k="Duration" strong>{formatDuration(split.totalMs)}</Row>
		</Group>
	);
}

function Neighbor(props: { label: string; n: CallNeighbor | null; icon: string; onNavigate: (id: string) => void }): JSX.Element {
	const n = props.n;
	return (
		<Button variant="plain" size="sm" disabled={n === null} title={n === null ? undefined : `${n.model} · ${formatDateTime(n.startedAt)}`} onClick={() => n !== null && props.onNavigate(n.id)}>
			{props.icon === "chevronLeft" && <Icon name="chevronLeft" size={12} />}
			{props.label}
			{props.icon === "chevronRight" && <Icon name="chevronRight" size={12} />}
		</Button>
	);
}

function Request(props: { detail: CallDetail; onNavigate: (id: string) => void }): JSX.Element {
	const { call: c, prev, next } = props.detail;
	return (
		<Group title="Request">
			<Row k="Call id" mono>
				<span class="drow-copy">
					<span class="drow-id">{c.id}</span>
					<IconButton icon="copy" title="Copy call id" onClick={() => void copyText(c.id, "Call id copied")} />
				</span>
			</Row>
			<Row k="Client">{`${c.client} · ${c.clientProtocol}${c.stream ? " · stream" : ""}`}</Row>
			<Row k="Session" mono={c.sessionId !== null}>{c.sessionId ?? UNKNOWN}</Row>
			{(prev !== null || next !== null) && (
				<Row k="In session">
					<span class="drow-nav">
						<Neighbor label="Previous" icon="chevronLeft" n={prev} onNavigate={props.onNavigate} />
						<Neighbor label="Next" icon="chevronRight" n={next} onNavigate={props.onNavigate} />
					</span>
				</Row>
			)}
			<Row k="Account">{c.accountLabel ?? c.accountId ?? UNKNOWN}</Row>
			<Row k="Sticky">{c.sticky ?? UNKNOWN}</Row>
			<Row k="Status"><StatusChip status={c.status} failure={c.failure} /></Row>
		</Group>
	);
}

function Tokens(props: { call: Call }): JSX.Element {
	const t: TokenBreakdown | null = props.call.tokens;
	const inFlight = props.call.state === "pending" || props.call.state === "streaming";
	if (t === null) {
		return (
			<Group title="Tokens">
				<p class="dgroup-note">{inFlight ? "Token usage not recorded yet." : props.call.state === "done" ? "Token usage not recorded. Imported calls carry no breakdown." : "Token usage not recorded."}</p>
			</Group>
		);
	}
	const qualityTone = t.quality === "complete" ? "ok" : t.quality === "inconsistent" ? "warn" : "dim";
	return (
		<Group title="Tokens">
			<Row k="Input">{formatTokens(t.input.total)}</Row>
			<Row k="Uncached" sub>{formatTokens(t.input.uncached)}</Row>
			<Row k="Cache read" sub>{formatTokens(t.input.cacheRead)}</Row>
			<Row k="Cache write" sub>{formatTokens(t.input.cacheWrite)}</Row>
			<Row k="Output">{formatTokens(t.output.total)}</Row>
			<Row k="Non-reasoning" sub>{formatTokens(t.output.nonReasoning)}</Row>
			<Row k="Reasoning" sub>{formatTokens(t.output.reasoning)}</Row>
			<Row k="Unclassified">{formatTokens(t.unclassified)}</Row>
			<Row k="Total" strong>{formatTokens(t.total)}</Row>
			<Row k="Quality"><Chip tone={qualityTone}>{t.quality}</Chip></Row>
			{t.quality !== "complete" && (
				<p class="dgroup-note">
					{t.quality === "unclassified"
						? "Token breakdown not recorded for this imported call. Only recorded totals are shown."
						: "Token totals are inconsistent across the recorded usage fields."}
				</p>
			)}
		</Group>
	);
}

function AttemptRow(props: { a: Attempt; index: number; now: number }): JSX.Element {
	const a = props.a;
	const tone: StatusTone = a.endedAt === null ? "live" : statusTone(a.status, a.failure);
	return (
		<li class="dattempt">
			<span class={`dattempt-dot tone-${tone}`} aria-hidden="true" />
			<div class="dattempt-body">
				<div class="dattempt-h">
					<span class="dattempt-n">#{props.index + 1}</span>
					<span class="dattempt-acct">{a.accountLabel || a.accountId}</span>
					<StatusChip status={a.status} failure={a.failure} />
					<span class="dattempt-dur">{formatDuration(Math.max(0, (a.endedAt ?? props.now) - a.startedAt))}</span>
				</div>
				<div class="dattempt-when">
					{formatDateTime(a.startedAt)} → {a.endedAt === null ? "in flight" : formatDateTime(a.endedAt)}
				</div>
				{a.benched !== null && (
					<Chip tone="warn">
						Benched {a.benched.scope} · {a.benched.reason} · {formatTimeLeft(a.benched.until, props.now)}
					</Chip>
				)}
				{a.errorSummary !== null && <div class="mono dattempt-err">{a.errorSummary}</div>}
			</div>
		</li>
	);
}

function Attempts(props: { call: Call; now: number }): JSX.Element {
	const n = props.call.attempts.length;
	return (
		<Group title="Attempts" sub={`${n} upstream attempt${n === 1 ? "" : "s"}`}>
			{n === 0 ? (
				<p class="dgroup-note">No upstream attempts recorded.</p>
			) : (
				<ol class="dattempts">
					{props.call.attempts.map((a, i) => <AttemptRow key={i} a={a} index={i} now={props.now} />)}
				</ol>
			)}
		</Group>
	);
}

function Header(props: { id: string; call: Call | null; canPrev: boolean; canNext: boolean; onStep: (dir: 1 | -1) => void; onClose: () => void }): JSX.Element {
	const c = props.call;
	return (
		<header class="dhead" data-sheet-drag>
			<div class="dhead-nav">
				<IconButton icon="chevronUp" title="Previous call (↑ or K)" disabled={!props.canPrev} onClick={() => props.onStep(-1)} />
				<IconButton icon="chevronDown" title="Next call (↓ or J)" disabled={!props.canNext} onClick={() => props.onStep(1)} />
			</div>
			<div class="dhead-title">
				<span class="dhead-model mono" title={c?.model}>{c?.model ?? props.id.slice(0, 12)}</span>
				<span class="dhead-meta">
					{c !== null && (
						<>
							<Chip tone={callTone(c.state)}>{c.state}</Chip>
							<span class="dhead-prov"><ProviderLogo id={c.provider} size={14} />{c.provider}</span>
						</>
					)}
					<span class="dhead-id mono" title={props.id}>{props.id}</span>
				</span>
			</div>
			<div class="dhead-actions">
				<IconButton icon="copy" title="Copy call id" onClick={() => void copyText(props.id, "Call id copied")} />
				<IconButton icon="x" title="Close" onClick={props.onClose} />
			</div>
		</header>
	);
}

export function LogDetail(props: {
	id: string;
	onClose: () => void;
	onNavigate: (id: string) => void;
	onStep: (dir: 1 | -1) => void;
	canPrev: boolean;
	canNext: boolean;
}): JSX.Element {
	const [detail, setDetail] = useState<CallDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [attempt, setAttempt] = useState(0);
	const [now, setNow] = useState(() => Date.now());
	const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const body = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const ac = new AbortController();
		setError(null);
		getCall(props.id, ac.signal)
			.then((d) => {
				setDetail(d);
				body.current?.scrollTo({ top: 0 });
			})
			.catch((e) => {
				if (!ac.signal.aborted) setError(e instanceof Error ? e.message : "The call could not be loaded.");
			});
		return () => ac.abort();
	}, [props.id, attempt]);

	// Refresh the open call while it streams.
	useEffect(() => {
		const unsub = subscribeLogs({
			onUpsert: (call) => {
				if (call.id !== props.id || refreshTimer.current !== null) return;
				refreshTimer.current = setTimeout(() => {
					refreshTimer.current = null;
					void getCall(props.id).then(setDetail).catch(() => undefined);
				}, 1500);
			},
			onResync: () => void getCall(props.id).then(setDetail).catch(() => undefined),
		});
		const tick = setInterval(() => setNow(Date.now()), 1000);
		return () => {
			unsub();
			clearInterval(tick);
			if (refreshTimer.current !== null) clearTimeout(refreshTimer.current);
			refreshTimer.current = null;
		};
	}, [props.id]);

	// Keep the previous call on screen while the next one loads, so stepping
	// through the list does not flash a skeleton.
	const shown = detail !== null && (detail.call.id === props.id || error === null) ? detail : null;
	const stale = shown !== null && shown.call.id !== props.id;
	const call = shown?.call ?? null;

	return (
		<>
			<Header id={props.id} call={stale ? null : call} canPrev={props.canPrev} canNext={props.canNext} onStep={props.onStep} onClose={props.onClose} />
			<div class={`dbody${stale ? " stale" : ""}`} ref={body}>
				{error !== null && (
					<div class="note logs-error" role="alert">
						<Icon name="alert" size={14} />
						<span class="logs-error-text">Couldn’t load this call. {error}</span>
						<Button size="sm" onClick={() => setAttempt((n) => n + 1)}>Retry</Button>
					</div>
				)}
				{shown === null && error === null && (
					<div class="dskel">
						<Skeleton height={36} />
						<Skeleton rows={4} height={14} />
						<Skeleton rows={5} height={14} />
					</div>
				)}
				{shown !== null && call !== null && (
					<>
						{call.errorSummary !== null && (
							<div class={`note dnote${callTone(call.state) === "bad" ? " bad" : ""}`}>
								<Icon name={callTone(call.state) === "bad" ? "alert" : "clock"} size={14} />
								<span class="mono">{call.errorSummary}</span>
							</div>
						)}
						{shown.artifactState !== "none" && shown.artifactState !== "ready" && (
							<div class="note">
								<Icon name="alert" size={14} />
								<span>Payload artifact is {shown.artifactState}{shown.artifactBytes !== null ? ` (${formatBytes(shown.artifactBytes)})` : ""}.</span>
							</div>
						)}
						<Timing call={call} now={now} />
						<Request detail={shown} onNavigate={props.onNavigate} />
						<Tokens call={call} />
						<Attempts call={call} now={now} />
						<Group title="Conversation">
							{shown.artifact === null ? (
								<EmptyState icon="inbox" title="Payloads not recorded" sub="Imported calls and calls from before capture have no payloads." />
							) : (
								<LogConversation clientRequest={shown.artifact.clientRequest} clientResponse={shown.artifact.clientResponse} />
							)}
						</Group>
						{shown.artifact !== null && (
							<Group title="Raw payloads">
								<PayloadSections artifact={shown.artifact} />
							</Group>
						)}
					</>
				)}
			</div>
		</>
	);
}
