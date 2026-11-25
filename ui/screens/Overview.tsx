import { useEffect, useState } from "preact/hooks";
import { apiGet, apiSend } from "../api.ts";
import { Chip, Dot, ErrorNote, Status, providerModel } from "../components.tsx";
import { formatCount, shownLabel, useDisplay } from "../display.ts";
import { formatLatency, formatTime } from "../format.ts";
import { IconArrowRight, ProviderMark } from "../icons.tsx";
import { onTerminalLog, subscribeLogs } from "../logs.ts";
import { headlineWindow } from "../Quota.tsx";
import { percent, toneFor, type Tone } from "../quota.ts";
import { Spark, TrafficChart } from "../Traffic.tsx";
import type {
	CredentialView,
	HourlyUsage,
	LogEntry,
	Notification,
	Overview as OverviewData,
	ProviderView,
	QuotaAccount,
} from "../types.ts";
import { providerName } from "./Quotas.tsx";

const REFRESH_MIN_MS = 2000;
const RECENT = 8;

type Account = {
	key: string;
	providerId: string;
	label: string;
	disabled: string | null;
	keys: { total: number; ready: number };
};

async function loadAccounts(): Promise<Account[]> {
	const providers = await apiGet<ProviderView[]>("/api/providers");
	const now = Date.now();
	const pairs = providers.flatMap((p) => p.connections.map((c) => ({ p, c })));
	return Promise.all(
		pairs.map(async ({ p, c }) => {
			const creds = await apiGet<CredentialView[]>(
				`/api/providers/${p.id}/connections/${c.id}/credentials`,
			).catch(() => [] as CredentialView[]);
			const enabled = creds.filter((k) => k.enabled);
			const ready = enabled.filter(
				(k) => k.state.status !== "invalid" && !(k.state.cooldownUntil !== null && k.state.cooldownUntil > now),
			).length;
			return {
				key: `${p.id}/${c.id}`,
				providerId: p.id,
				label: c.label,
				disabled: c.disabled?.reason ?? null,
				keys: { total: enabled.length, ready },
			};
		}),
	);
}

function accountTone(a: Account, q: QuotaAccount | undefined): Tone {
	if (a.disabled !== null) return "bad";
	if (a.keys.total > 0 && a.keys.ready === 0) return "bad";
	const head = q === undefined ? null : headlineWindow(q);
	if (head !== null) return toneFor(head.fractionLeft, false);
	if (a.keys.ready < a.keys.total) return "low";
	return "ok";
}

const isReady = (a: Account) => a.disabled === null && (a.keys.total === 0 || a.keys.ready > 0);

function todayLabel(): string {
	return new Date().toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric" });
}

function Tile(props: {
	label: string;
	value: string;
	sub: string;
	tone?: Tone;
	spark?: { values: number[]; upTo: number; tone?: "fg" | "bad" };
}) {
	return (
		<div class="tile">
			<span class="tile-label">{props.label}</span>
			<span class={`tile-value num${props.tone === "bad" ? " tone-bad" : props.tone === "ok" ? " tone-ok" : ""}`}>{props.value}</span>
			<span class="tile-sub">{props.sub}</span>
			{props.spark && (
				<div class="tile-spark">
					<Spark {...props.spark} />
				</div>
			)}
		</div>
	);
}

function AccountRow(props: { a: Account; q: QuotaAccount | undefined; label: string }) {
	const { a, q } = props;
	const head = q === undefined ? null : headlineWindow(q);
	const tone = accountTone(a, q);
	const fraction = head !== null ? head.fractionLeft : a.keys.total > 0 ? a.keys.ready / a.keys.total : null;
	return (
		<a class="acct-row" href={q !== undefined ? "#/quotas" : "#/providers"} title={a.disabled ?? a.label}>
			<Dot tone={tone} />
			<span class="acct-name">{props.label}</span>
			{a.disabled !== null ? (
				<Chip tone="bad">off</Chip>
			) : fraction !== null ? (
				<>
					<span class={`acct-bar acct-bar-${tone}`}>
						<span style={{ width: `${Math.round(Math.min(1, Math.max(0, fraction)) * 100)}%` }} />
					</span>
					<span class="acct-pct num">
						{head !== null ? percent(head.fractionLeft) : `${a.keys.ready}/${a.keys.total}`}
					</span>
				</>
			) : (
				<span class="acct-pct muted">ready</span>
			)}
		</a>
	);
}

export function Overview() {
	const prefs = useDisplay();
	const [data, setData] = useState<OverviewData | null>(null);
	const [hours, setHours] = useState<HourlyUsage[] | null>(null);
	const [accounts, setAccounts] = useState<Account[] | null>(null);
	const [quota, setQuota] = useState<Map<string, QuotaAccount>>(new Map());
	const [notes, setNotes] = useState<Notification[]>([]);
	const [recent, setRecent] = useState<LogEntry[]>([]);
	const [active, setActive] = useState(0);
	const [error, setError] = useState<unknown>(null);
	const lastFetch = useState({ t: 0 })[0];

	const loadNumbers = () => {
		lastFetch.t = Date.now();
		apiGet<OverviewData>("/api/overview").then(setData).catch(setError);
		apiGet<{ hours: HourlyUsage[] }>("/api/usage/hourly")
			.then((r) => setHours(r.hours))
			.catch(() => setHours(null));
	};

	useEffect(() => {
		loadNumbers();
		loadAccounts().then(setAccounts).catch(setError);
		apiGet<{ notifications: Notification[] }>("/api/notifications")
			.then((r) => setNotes(r.notifications.filter((n) => !n.dismissed)))
			.catch(() => setNotes([]));
		apiGet<{ accounts: QuotaAccount[] }>("/api/quota")
			.then((r) => setQuota(new Map(r.accounts.map((a) => [`${a.providerId}/${a.connectionId}`, a]))))
			.catch(() => setQuota(new Map()));
		const offLogs = subscribeLogs((entries) => {
			setRecent(entries.slice(0, RECENT));
			setActive(entries.filter((e) => e.status === "running").length);
		});
		const offTerminal = onTerminalLog(() => {
			if (Date.now() - lastFetch.t >= REFRESH_MIN_MS) loadNumbers();
		});
		return () => {
			offLogs();
			offTerminal();
		};
	}, []);

	const dismiss = (id: string) => {
		setNotes((prev) => prev.filter((n) => n.id !== id));
		void apiSend("POST", "/api/notifications/dismiss", { id }).catch(() => {});
	};

	const today = data?.today;
	const c = (n: number) => formatCount(n, prefs.compactNumbers);
	const currentHour = new Date().getHours();
	const hourly = hours ?? [];
	const totalReq = hourly.reduce((s, h) => s + h.requests, 0);
	const errors = hours === null ? null : hourly.reduce((s, h) => s + h.errors, 0);
	const success = totalReq === 0 || errors === null ? null : (totalReq - errors) / totalReq;
	const done = recent.filter((e) => e.latencyMs !== null);
	const avgLatency = done.length === 0 ? null : done.reduce((s, e) => s + (e.latencyMs ?? 0), 0) / done.length;
	const byProvider = new Map<string, Account[]>();
	for (const a of accounts ?? []) byProvider.set(a.providerId, [...(byProvider.get(a.providerId) ?? []), a]);
	const readyCount = (accounts ?? []).filter(isReady).length;
	const spark = (pick: (h: HourlyUsage) => number, tone?: "fg" | "bad") =>
		hours === null ? undefined : { values: hourly.map(pick), upTo: currentHour, tone };

	return (
		<div class="ov">
			<div class="ov-main">
				<div class="page-head">
					<div>
						<h1>Dashboard</h1>
						<div class="page-sub">
							{todayLabel()}
							{accounts !== null && (
								<>
									{" · "}
									<span class={readyCount === accounts.length ? "" : "tone-low"}>
										{readyCount} of {accounts.length} accounts ready
									</span>
								</>
							)}
						</div>
					</div>
					<span class={`live${active > 0 ? " on" : ""}`}>
						<span class="pulse" />
						{active > 0 ? `${active} in flight` : "Idle"}
					</span>
				</div>
				<ErrorNote error={error} />
				{notes.map((n) => (
					<div class="alert" role="status" key={n.id}>
						<Dot tone="bad" />
						<span class="grow">
							<strong>{shownLabel(n.label, prefs)}</strong> was turned off: {n.reason}
						</span>
						<button class="ghost sm" onClick={() => dismiss(n.id)}>
							Dismiss
						</button>
					</div>
				))}

				<div class="tiles">
					<Tile
						label="Requests"
						value={today === undefined ? "–" : c(today.requests)}
						sub="today"
						spark={spark((h) => h.requests)}
					/>
					<Tile
						label="Tokens"
						value={today === undefined ? "–" : formatCount(today.inputTokens + today.outputTokens, true)}
						sub={today === undefined ? "in and out" : `${formatCount(today.inputTokens, true)} in · ${formatCount(today.outputTokens, true)} out`}
						spark={spark((h) => h.inputTokens + h.outputTokens)}
					/>
					<Tile
						label="Success rate"
						value={success === null ? "–" : `${Math.round(success * 100)}%`}
						tone={success === null ? undefined : success < 0.8 ? "bad" : "ok"}
						sub={errors === null ? "errors today" : errors === 0 ? "no errors today" : `${c(errors)} errors today`}
						spark={spark((h) => h.errors, "bad")}
					/>
					<Tile
						label="Latency"
						value={avgLatency === null ? "–" : formatLatency(avgLatency)}
						sub={done.length === 0 ? "no recent requests" : `average of the last ${done.length}`}
					/>
				</div>

				<section class="card">
					<div class="card-head">
						<span class="card-title">Traffic by hour</span>
						<span class="legend-inline">
							<span class="lg-key lg-ok" /> Succeeded
							<span class="lg-key lg-bad" /> Failed
						</span>
					</div>
					{hours === null ? (
						<div class="empty sm">No hourly data yet.</div>
					) : (
						<TrafficChart hours={hours} currentHour={currentHour} />
					)}
				</section>

				<section class="card">
					<div class="card-head">
						<span class="card-title">Recent requests</span>
						<a class="link-arrow" href="#/logs">
							All logs <IconArrowRight size={13} />
						</a>
					</div>
					{recent.length === 0 ? (
						<div class="empty sm">No requests yet. Point a client at the base URL in the sidebar.</div>
					) : (
						<div class="feed">
							{recent.map((e) => (
								<a class="feed-row" href="#/logs" key={e.requestId}>
									<span class="num faint">{formatTime(e.startedAt)}</span>
									<span class="feed-route" title={providerModel(e)}>
										<ProviderMark id={e.providerId} size={14} />
										<span class="feed-model">{e.model}</span>
										<span class="faint">{providerName(e.providerId)}</span>
									</span>
									<Status status={e.status} httpStatus={e.httpStatus} />
									<span class="num muted feed-lat">{formatLatency(e.latencyMs)}</span>
								</a>
							))}
						</div>
					)}
				</section>
			</div>

			<aside class="ov-side card">
				<div class="card-head">
					<span class="card-title">Accounts</span>
					<a class="link-arrow" href="#/quotas">
						Quotas <IconArrowRight size={13} />
					</a>
				</div>
				{accounts === null ? (
					<div class="empty sm">Loading…</div>
				) : (
					[...byProvider.entries()].map(([pid, list]) => (
						<div class="acct-group" key={pid}>
							<div class="acct-provider">
								<ProviderMark id={pid} size={13} />
								<span>{providerName(pid)}</span>
								<span class="acct-count num">
									{list.filter(isReady).length}/{list.length}
								</span>
							</div>
							{list.map((a) => (
								<AccountRow key={a.key} a={a} q={quota.get(a.key)} label={shownLabel(a.label, prefs)} />
							))}
						</div>
					))
				)}
			</aside>
		</div>
	);
}
