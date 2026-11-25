import { useEffect, useState } from "preact/hooks";
import { apiGet, apiSend } from "../api.ts";
import { ErrorNote, Status, WarnIcon, providerModel } from "../components.tsx";
import { formatLatency, formatTime, formatTokens, formatTps } from "../format.ts";
import { onTerminalLog, subscribeLogs } from "../logs.ts";
import { QuotaAccountLine } from "../Quota.tsx";
import type {
	CredentialView,
	LogEntry,
	Notification,
	Overview,
	ProviderView,
	QuotaAccount,
} from "../types.ts";

const REFRESH_MIN_MS = 2000;

type Attention = { total: number; attention: number; configured: number };

async function countAttention(): Promise<Attention> {
	const providers = await apiGet<ProviderView[]>("/api/providers");
	let attention = 0;
	let connections = 0;
	const now = Date.now();
	for (const p of providers) {
		for (const c of p.connections) {
			connections++;
			if (c.enabledCredentialCount === 0) {
				attention++;
				continue;
			}
			const creds = await apiGet<CredentialView[]>(
				`/api/providers/${p.id}/connections/${c.id}/credentials`,
			);
			if (
				creds.some(
					(k) =>
						k.state.status === "invalid" ||
						(k.state.cooldownUntil !== null && k.state.cooldownUntil > now),
				)
			) {
				attention++;
			}
		}
	}
	const configured = providers.filter((p) => p.connections.length > 0).length;
	return { total: connections, attention, configured };
}

export function Overview() {
	const [data, setData] = useState<Overview | null>(null);
	const [attention, setAttention] = useState<Attention | null>(null);
	const [recent, setRecent] = useState<LogEntry[]>([]);
	const [active, setActive] = useState(0);
	const [error, setError] = useState<unknown>(null);
	const [notifications, setNotifications] = useState<Notification[] | null>(
		null,
	);
	const [quota, setQuota] = useState<QuotaAccount[] | null>(null);
	const [quotaError, setQuotaError] = useState<unknown>(null);
	const lastFetch = useState({ t: 0 })[0];

	const load = () => {
		lastFetch.t = Date.now();
		apiGet<Overview>("/api/overview")
			.then(setData)
			.catch(setError);
	};

	useEffect(() => {
		load();
		countAttention()
			.then(setAttention)
			.catch(() => setAttention(null));
		apiGet<{ notifications: Notification[] }>("/api/notifications")
			.then((r) => setNotifications(r.notifications))
			.catch(() => setNotifications([]));
		apiGet<{ accounts: QuotaAccount[] }>("/api/quota")
			.then((r) => setQuota(r.accounts))
			.catch(setQuotaError);
		const offLogs = subscribeLogs((entries) => {
			setRecent(entries.slice(0, 10));
			setActive(entries.filter((e) => e.status === "running").length);
		});
		const offTerminal = onTerminalLog(() => {
			if (Date.now() - lastFetch.t >= REFRESH_MIN_MS) load();
		});
		return () => {
			offLogs();
			offTerminal();
		};
	}, []);

	const dismiss = (id: string) => {
		setNotifications(
			(prev) => prev?.filter((n) => n.id !== id) ?? prev,
		);
		void apiSend("POST", "/api/notifications/dismiss", { id }).catch(
			() => {},
		);
	};

	const today = data?.today;
	const totalTokens =
		today === undefined ? null : today.inputTokens + today.outputTokens;
	const banners = (notifications ?? []).filter((n) => !n.dismissed);

	return (
		<div>
			<h1>Overview</h1>
			<ErrorNote error={error} />
			{banners.map((n) => (
				<div class="notice" role="status" key={n.id}>
					<WarnIcon />
					<span class="grow">
						{n.providerId} account {n.label} was turned off: {n.reason}.
						It turns back on by itself once it works again.
					</span>
					<button onClick={() => dismiss(n.id)}>Dismiss</button>
				</div>
			))}
			<div class="stat-grid">
				<div class="stat">
					<div class="label">Today</div>
					<div class="value num">
						{today === undefined ? "…" : `${formatTokens(totalTokens)} tokens`}
					</div>
					<div class="muted num fs-12">
						{today === undefined ? "" : `${today.requests} requests`}
					</div>
				</div>
				<div class="stat">
					<div class="label">Active</div>
					<div class="value num">{active}</div>
				</div>
				<div class="stat">
					<div class="label">Providers</div>
					<div class="value num">
						{attention === null ? "…" : `${attention.configured} configured`}
					</div>
					<div class="muted fs-12">
						{attention === null
							? ""
							: attention.attention === 0
								? "all ready"
								: `${attention.attention} need attention`}
					</div>
				</div>
			</div>

			{quota === null ? (
				quotaError === null ? null : <ErrorNote error={quotaError} />
			) : quota.length === 0 ? null : (
				<>
					<h2>Quota</h2>
					<div>
						{quota.map((a) => (
							<QuotaAccountLine
								key={`${a.providerId}/${a.connectionId}`}
								account={a}
							/>
						))}
					</div>
				</>
			)}
			{quota === null && quotaError === null && (
				<div class="note mt-8">Loading quota…</div>
			)}

			<h2>Recent requests</h2>
			{recent.length === 0 ? (
				<div class="empty">No requests yet.</div>
			) : (
				<table class="tbl">
					<thead>
						<tr>
							<th>Time</th>
							<th>Provider / model</th>
							<th>Status</th>
							<th class="num">Latency</th>
							<th class="num">TPS</th>
						</tr>
					</thead>
					<tbody>
						{recent.map((e) => (
							<tr key={e.requestId}>
								<td data-label="Time" class="num">
									{formatTime(e.startedAt)}
								</td>
								<td data-label="Provider / model" class="mono-inline">
									{providerModel(e)}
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
		</div>
	);
}
