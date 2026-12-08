import { useRef, useState } from "preact/hooks";
import type { ComponentChildren, JSX } from "preact";
import type { CallListItem } from "../api/types.ts";
import {
	Button,
	Card,
	EmptyState,
	Icon,
	ProviderLogo,
	providerLabel,
	Ring,
	SegmentedControl,
	Skeleton,
	Sparkline,
	StatusDot,
} from "../components.tsx";
import { formatDuration, formatRelative, UNKNOWN } from "../format.ts";
import { splitFigure, visibleAttentionItems } from "./overview-model.ts";
import type { AccountHealth, AttentionItem, PoolHealth } from "./overview-model.ts";

// Presentational pieces of the Overview screen. Data loading lives in
// overview.tsx; shaping lives in overview-model.ts.

const QUOTA_ROWS = 6;

function plural(n: number, word: string): string {
	return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function pct(fraction: number | null): string {
	return fraction === null ? UNKNOWN : `${Math.round(fraction * 100)}%`;
}

export function InlineError(props: { message: string; onRetry: () => void }): JSX.Element {
	return (
		<div class="ov-error" role="alert">
			<Icon name="alert" size={15} />
			<span class="ov-error-text">{props.message}</span>
			<Button size="sm" onClick={props.onRetry}>Retry</Button>
		</div>
	);
}

// A figure whose value rolls in when it changes after first paint.
function Figure(props: { text: string; tone?: "bad" }): JSX.Element {
	const prev = useRef<string | null>(null);
	const changed = prev.current !== null && prev.current !== props.text;
	prev.current = props.text;
	const [main, unit] = splitFigure(props.text);
	return (
		<span key={props.text} class={`ov-stat-v${changed ? " ov-roll" : ""}${props.tone === "bad" ? " ov-bad" : ""}`}>
			{main}
			{unit !== "" && <small>{unit}</small>}
		</span>
	);
}

export function StatTile(props: {
	label: string;
	value: string | null;
	detail: ComponentChildren;
	spark?: readonly number[];
	sparkColor?: string;
	tone?: "bad";
}): JSX.Element {
	const spark = props.spark !== undefined && props.spark.some((v) => v > 0) ? props.spark : null;
	return (
		<Card class="ov-stat">
			<p class="ov-stat-k">{props.label}</p>
			{props.value === null ? (
				<div class="ov-stat-skel">
					<Skeleton height={26} width="56%" />
				</div>
			) : (
				<Figure text={props.value} tone={props.tone} />
			)}
			<p class="ov-stat-d">{props.detail}</p>
			{spark !== null && (
				<span class="ov-stat-spark">
					<Sparkline values={spark} color={props.sparkColor} label={`${props.label}, last 24 hours`} />
				</span>
			)}
		</Card>
	);
}

export function AttentionBanner(props: {
	items: readonly AttentionItem[];
	busy: string | null;
	onClear: (item: AttentionItem) => void;
	onClearAll: () => void;
}): JSX.Element {
	const [expanded, setExpanded] = useState(false);
	const bad = props.items.some((i) => i.tone === "bad");
	const visible = visibleAttentionItems(props.items, expanded);
	return (
		<section class={`ov-attn${bad ? " ov-attn-bad" : ""}`} aria-label="Needs attention">
			<header class="ov-attn-h">
				<Icon name="alert" size={16} />
				<h2>{props.items.length === 1 ? "1 item needs attention" : `${props.items.length} items need attention`}</h2>
				<div class="ov-attn-actions">
					<Button size="sm" variant="plain" disabled={props.busy !== null} onClick={props.onClearAll}>
						{props.busy === "all" ? "Clearing…" : "Clear all"}
					</Button>
				</div>
			</header>
			<ul class="ov-attn-list" id="attention-items">
				{visible.map((item) => {
					const body = (
						<>
							<StatusDot tone={item.tone} />
							<ProviderLogo id={item.provider} size={18} />
							<span class="ov-attn-title truncate" title={item.title}>{item.title}</span>
							<span class="ov-attn-detail truncate" title={item.detail}>{item.detail}</span>
						</>
					);
					const clearable = item.kind === "account" || item.kind === "model";
					return (
						<li key={item.key}>
							{item.href !== undefined ? (
								<a class="ov-attn-row ov-attn-link" href={item.href}>
									{body}
									<Icon name="chevronRight" size={12} class="ov-chev" />
								</a>
							) : (
								<div class="ov-attn-row">
									{body}
									{clearable && (
										<Button size="sm" variant="plain" disabled={props.busy !== null} onClick={() => props.onClear(item)}>
											{props.busy === item.key ? "Clearing…" : "Clear bench"}
										</Button>
									)}
								</div>
							)}
						</li>
					);
				})}
			</ul>
			{props.items.length > 2 && (
				<button
					type="button"
					class="ov-attn-toggle"
					aria-expanded={expanded}
					aria-controls="attention-items"
					onClick={() => setExpanded((value) => !value)}
				>
					<Icon name={expanded ? "chevronUp" : "chevronDown"} size={12} />
					{expanded ? "Show less" : `Show ${props.items.length - 2} more`}
				</button>
			)}
		</section>
	);
}

function callOutcome(c: CallListItem): { text: string; cls: string } {
	if (c.state === "pending" || c.state === "streaming") return { text: "running", cls: "ov-call-run" };
	if (c.state === "failed") return { text: c.status === null ? "failed" : `HTTP ${c.status}`, cls: "ov-call-fail" };
	if (c.state === "cancelled") return { text: "cancelled", cls: "ov-call-dim" };
	return { text: formatDuration(c.durationMs), cls: "" };
}

export function RecentCalls(props: {
	calls: readonly CallListItem[] | null;
	streaming: boolean;
	now: number;
	error: string | null;
	onRetry: () => void;
}): JSX.Element {
	return (
		<Card class="ov-card">
			<header class="ov-card-h">
				<h2>Recent calls</h2>
				<span class={`ov-live${props.streaming ? "" : " off"}`} title={props.streaming ? "Updating live" : "Live updates paused"}>
					<i aria-hidden="true" />
					{props.streaming ? "Live" : "Paused"}
				</span>
				<a class="ov-more" href="#/logs">Show all</a>
			</header>
			{props.error !== null ? (
				<InlineError message={props.error} onRetry={props.onRetry} />
			) : props.calls === null ? (
				<div class="ov-pad"><Skeleton rows={6} height={18} /></div>
			) : props.calls.length === 0 ? (
				<EmptyState
					icon="logs"
					title="No calls yet"
					sub="Calls show up here as soon as a client sends one."
					action={<Button size="sm" href="#/logs">Open Logs</Button>}
				/>
			) : (
				<ul class="ov-calls">
					{props.calls.map((c) => {
						const out = callOutcome(c);
						const acct = c.accountLabel ?? c.accountId ?? UNKNOWN;
						return (
							<li key={c.id}>
								<a class="ov-call" href={`#/logs?call=${encodeURIComponent(c.id)}`} aria-label={`${c.model}, ${acct}, ${out.text}`}>
									<ProviderLogo id={c.provider} size={18} />
									<span class="ov-call-model mono truncate" title={c.model}>{c.model}</span>
									<span class="ov-call-acct truncate" title={acct}>{acct}</span>
									<span class={`ov-call-n ${out.cls}`}>{out.text}</span>
									<span class="ov-call-age">{formatRelative(c.startedAt, props.now).replace(" ago", "")}</span>
								</a>
							</li>
						);
					})}
				</ul>
			)}
		</Card>
	);
}

type QuotaView = "pools" | "accounts";
const QUOTA_VIEWS = [
	{ value: "pools", label: "Pools" },
	{ value: "accounts", label: "Accounts" },
] as const;

function QuotaRow(props: { name: string; sub: string; remaining: number | null; tone: PoolHealth["tone"] }): JSX.Element {
	return (
		<li>
			<a class="ov-quota" href="#/quotas">
				<Ring value={props.remaining ?? 0} tone={props.tone} label={props.remaining === null ? `${props.name}: quota unknown` : `${props.name}: ${pct(props.remaining)} left`} />
				<span class="ov-quota-id">
					<span class="ov-quota-name truncate">{props.name}</span>
					<span class="ov-quota-sub truncate">{props.sub}</span>
				</span>
				<span class="ov-quota-pct">{pct(props.remaining)}</span>
			</a>
		</li>
	);
}

export function QuotaHealth(props: {
	pools: readonly PoolHealth[] | null;
	accounts: readonly AccountHealth[] | null;
	now: number;
	error: string | null;
	onRetry: () => void;
}): JSX.Element {
	const [view, setView] = useState<QuotaView>("pools");
	const resets = (at: number | null) => (at === null ? null : `resets ${formatRelative(at, props.now)}`);
	const rows =
		view === "pools"
			? props.pools?.map((p) => ({
					key: p.key,
					name: p.name,
					sub: [providerLabel(p.providerId), plural(p.accountCount, "account"), p.stale ? "Stale snapshot" : resets(p.nextResetAt)].filter(Boolean).join(" · "),
					remaining: p.remaining,
					tone: p.tone,
				}))
			: props.accounts?.map((a) => ({
					key: a.accountId,
					name: a.label,
					// Naming the tightest pool only helps once something has been used.
					sub: [providerLabel(a.providerId), a.snapshot === "missing" ? "No snapshot" : a.snapshot === "stale" ? "Stale snapshot" : a.remaining === 1 ? null : a.tightestPool, resets(a.resetAt)].filter(Boolean).join(" · "),
					remaining: a.remaining,
					tone: a.tone,
				}));
	const shown = rows?.slice(0, QUOTA_ROWS) ?? null;
	const hidden = (rows?.length ?? 0) - (shown?.length ?? 0);
	return (
		<Card class="ov-card">
			<header class="ov-card-h">
				<h2>Quota health</h2>
				<span class="spacer" />
				<SegmentedControl options={QUOTA_VIEWS} value={view} onChange={setView} label="Group quota by" />
			</header>
			{props.error !== null ? (
				<InlineError message={props.error} onRetry={props.onRetry} />
			) : shown === null ? (
				<div class="ov-pad"><Skeleton rows={4} height={30} /></div>
			) : shown.length === 0 ? (
				<EmptyState
					icon="quota"
					title="No quota data yet"
					sub="Quota appears once a provider with limits has an account."
					action={<Button size="sm" href="#/providers?add=1">Add provider</Button>}
				/>
			) : (
				<>
					<ul class="ov-quotas">
						{shown.map(({ key, ...row }) => <QuotaRow key={key} {...row} />)}
					</ul>
					{hidden > 0 && (
						<a class="ov-quota-more" href="#/quotas">
							{plural(hidden, view === "pools" ? "more pool" : "more account")}
							<Icon name="chevronRight" size={12} />
						</a>
					)}
				</>
			)}
		</Card>
	);
}
