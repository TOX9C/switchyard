import { useEffect, useState } from "preact/hooks";
import { apiGet, apiSend } from "../api.ts";
import { Chip, Dot, ErrorNote, Status, providerModel } from "../components.tsx";
import { formatCount, shownLabel, useDisplay } from "../display.ts";
import { formatLatency, formatTime } from "../format.ts";
import { onTerminalLog, subscribeLogs } from "../logs.ts";
import { headlineWindow } from "../Quota.tsx";
import { percent, toneFor, type Tone } from "../quota.ts";
import { TrafficChart } from "../Traffic.tsx";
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
	const errors = hours?.reduce((s, h) => s + h.errors, 0) ?? null;
	const done = recent.filter((e) => e.latencyMs !== null);
	const avgLatency = done.length === 0 ? null : done.reduce((s, e) => s + (e.latencyMs ?? 0), 0) / done.length;
	const currentHour = new Date().getHours();
	const byProvider = new Map<string, Account[]>();
	for (const a of accounts ?? []) byProvider.set(a.providerId, [...(byProvider.get(a.providerId) ?? []), a]);
	const c = (n: number) => formatCount(n, prefs.compactNumbers);

	return (
		<div class="ov">
			<div class="ov-main">
				<div class="page-head">
					<h1>Dashboard</h1>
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

				<div class="stats">
					<div class="stat">
						<span class="stat-label">Requests today</span>
						<span class="stat-value num">{today === undefined ? "–" : c(today.requests)}</span>
					</div>
					<div class="stat">
						<span class="stat-label">Tokens</span>
						<span class="stat-value num">
							{today === undefined ? "–" : formatCount(today.inputTokens + today.outputTokens, true)}
						</span>
					</div>
					<div class="stat">
						<span class="stat-label">Errors</span>
						<span class={`stat-value num${errors ? " tone-bad" : ""}`}>{errors === null ? "–" : c(errors)}</span>
					</div>
					<div class="stat">
						<span class="stat-label">Active</span>
						<span class="stat-value num">{active}</span>
					</div>
					<div class="stat">
						<span class="stat-label">Latency (recent)</span>
						<span class="stat-value num">{avgLatency === null ? "–" : formatLatency(avgLatency)}</span>
					</div>
				</div>

				<section class="card">
					<div class="card-head">
						<span class="card-title">Traffic by hour</span>
						<span class="muted fs-12">today</span>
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
						<a class="muted fs-12" href="#/logs">
							All logs →
						</a>
					</div>
					{recent.length === 0 ? (
						<div class="empty sm">No requests yet.</div>
					) : (
						<div class="feed">
							{recent.map((e) => (
								<a class="feed-row" href="#/logs" key={e.requestId}>
									<span class="num muted">{formatTime(e.startedAt)}</span>
									<span class="feed-route" title={providerModel(e)}>
										{e.model}
										<span class="muted"> · {providerName(e.providerId)}</span>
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
					<a class="muted fs-12" href="#/quotas">
						Quotas →
					</a>
				</div>
				{accounts === null ? (
					<div class="empty sm">Loading…</div>
				) : (
					[...byProvider.entries()].map(([pid, list]) => (
						<div class="side-group" key={pid}>
							<div class="side-provider">{providerName(pid)}</div>
							{list.map((a) => {
								const q = quota.get(a.key);
								const head = q === undefined ? null : headlineWindow(q);
								const tone = accountTone(a, q);
								return (
									<a class="side-row" key={a.key} href={q !== undefined ? "#/quotas" : "#/providers"} title={a.disabled ?? a.label}>
										<Dot tone={tone} />
										<span class="side-name">{shownLabel(a.label, prefs)}</span>
										{a.disabled !== null ? (
											<Chip tone="bad">off</Chip>
										) : head !== null ? (
											<Chip tone={toneFor(head.fractionLeft, false)}>{percent(head.fractionLeft)}</Chip>
										) : a.keys.total > 1 ? (
											<span class="muted fs-12 num">
												{a.keys.ready}/{a.keys.total}
											</span>
										) : null}
									</a>
								);
							})}
						</div>
					))
				)}
			</aside>
		</div>
	);
}
