import { useEffect, useState } from "preact/hooks";
import { apiGet, apiSend } from "../api.ts";
import { Bar, Beacon, Dot, ErrorNote, Eyebrow, Status, providerModel } from "../components.tsx";
import { formatLatency, formatTime, formatTokens } from "../format.ts";
import { onTerminalLog, subscribeLogs } from "../logs.ts";
import { headlineWindow } from "../Quota.tsx";
import { formatReset, limitTitle, percent, toneFor, type Tone } from "../quota.ts";
import type {
	CredentialView,
	LogEntry,
	Notification,
	Overview as OverviewData,
	ProviderView,
	QuotaAccount,
	UsageRow,
} from "../types.ts";

const REFRESH_MIN_MS = 2000;

type Keys = { total: number; ready: number; cooling: number; invalid: number };

type Tile = {
	key: string; // provider/connection
	providerId: string;
	providerName: string;
	connectionId: string;
	label: string;
	disabled: string | null;
	keys: Keys | null;
};

function keyCounts(creds: CredentialView[], now: number): Keys {
	let ready = 0;
	let cooling = 0;
	let invalid = 0;
	for (const k of creds) {
		if (!k.enabled) continue;
		if (k.state.status === "invalid") invalid++;
		else if (k.state.cooldownUntil !== null && k.state.cooldownUntil > now) cooling++;
		else ready++;
	}
	return { total: creds.filter((k) => k.enabled).length, ready, cooling, invalid };
}

async function loadTiles(): Promise<Tile[]> {
	const providers = await apiGet<ProviderView[]>("/api/providers");
	const now = Date.now();
	const tiles = providers.flatMap((p) =>
		p.connections.map((c) => ({ p, c })),
	);
	return Promise.all(
		tiles.map(async ({ p, c }) => {
			const creds = await apiGet<CredentialView[]>(
				`/api/providers/${p.id}/connections/${c.id}/credentials`,
			).catch(() => [] as CredentialView[]);
			return {
				key: `${p.id}/${c.id}`,
				providerId: p.id,
				providerName: p.name,
				connectionId: c.id,
				label: c.label,
				disabled: c.disabled?.reason ?? null,
				keys: keyCounts(creds, now),
			};
		}),
	);
}

function tileTone(t: Tile, quota: QuotaAccount | undefined): Tone {
	if (t.disabled !== null) return "bad";
	if (t.keys !== null && t.keys.total > 0 && t.keys.ready === 0) {
		return t.keys.cooling > 0 ? "low" : "bad";
	}
	if (quota !== undefined) {
		const head = headlineWindow(quota);
		if (head !== null) return toneFor(head.fractionLeft, false);
	}
	if (t.keys !== null && (t.keys.cooling > 0 || t.keys.invalid > 0)) return "low";
	return "ok";
}

export function Overview() {
	const [data, setData] = useState<OverviewData | null>(null);
	const [tiles, setTiles] = useState<Tile[] | null>(null);
	const [usage, setUsage] = useState<Map<string, UsageRow>>(new Map());
	const [quota, setQuota] = useState<Map<string, QuotaAccount> | null>(null);
	const [notes, setNotes] = useState<Notification[]>([]);
	const [recent, setRecent] = useState<LogEntry[]>([]);
	const [active, setActive] = useState(0);
	const [error, setError] = useState<unknown>(null);
	const [checking, setChecking] = useState<string | null>(null);
	const lastFetch = useState({ t: 0 })[0];

	const loadNumbers = () => {
		lastFetch.t = Date.now();
		apiGet<OverviewData>("/api/overview").then(setData).catch(setError);
		apiGet<{ rows?: UsageRow[] }>("/api/usage?range=today&by=connection")
			.then((r) => {
				const m = new Map<string, UsageRow>();
				for (const row of r.rows ?? []) m.set(row.key.replace("@", "/"), row);
				setUsage(m);
			})
			.catch(() => setUsage(new Map()));
	};

	const loadAccounts = () => {
		loadTiles().then(setTiles).catch(setError);
		apiGet<{ notifications: Notification[] }>("/api/notifications")
			.then((r) => setNotes(r.notifications.filter((n) => !n.dismissed)))
			.catch(() => setNotes([]));
	};

	useEffect(() => {
		loadNumbers();
		loadAccounts();
		apiGet<{ accounts: QuotaAccount[] }>("/api/quota")
			.then((r) => {
				const m = new Map<string, QuotaAccount>();
				for (const a of r.accounts) m.set(`${a.providerId}/${a.connectionId}`, a);
				setQuota(m);
			})
			.catch(() => setQuota(new Map()));
		const offLogs = subscribeLogs((entries) => {
			setRecent(entries.slice(0, 10));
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

	const checkAgain = async (t: Tile) => {
		setChecking(t.key);
		try {
			await apiSend("POST", `/api/providers/${t.providerId}/connections/${t.connectionId}/check`);
			loadAccounts();
		} catch (e) {
			setError(e);
		} finally {
			setChecking(null);
		}
	};

	const now = Date.now();
	const tones = (tiles ?? []).map((t) => tileTone(t, quota?.get(t.key)));
	const ready = tones.filter((t) => t === "ok").length;
	const total = tones.length;
	const today = data?.today;

	return (
		<div>
			<section class="hero">
				<Beacon level={total === 0 ? 1 : ready / total} />
				<h1 class="hero-title">
					{tiles === null
						? "direct"
						: total === 0
							? "no accounts yet"
							: ready === total
								? `all ${total} accounts ready`
								: `${ready} of ${total} accounts ready`}
				</h1>
				<p class="hero-sub muted num">
					{today === undefined
						? " "
						: `today · ${today.requests.toLocaleString()} requests · ${formatTokens(today.inputTokens + today.outputTokens)} tokens · ${active} active`}
				</p>
			</section>

			<ErrorNote error={error} />

			{notes.length > 0 && (
				<div class="notes">
					{notes.map((n) => (
						<div class="quiet-line" role="status" key={n.id}>
							<Dot tone="bad" />
							<span class="grow">
								{n.label} turned off — {n.reason}. It turns back on once it works again.
							</span>
							<button class="text-btn" onClick={() => dismiss(n.id)}>
								dismiss
							</button>
						</div>
					))}
				</div>
			)}

			<div class="section-label">
				<Eyebrow>Accounts</Eyebrow>
				{quota === null && <span class="muted fs-12">reading quotas…</span>}
			</div>
			{tiles === null ? (
				<div class="empty">Loading…</div>
			) : (
				<div class="tiles">
					{tiles.map((t, i) => {
						const q = quota?.get(t.key);
						const head = q === undefined ? null : headlineWindow(q);
						const u = usage.get(t.key);
						const href = q !== undefined ? "#/quotas" : "#/providers";
						return (
							<div class="tile" key={t.key}>
								<Eyebrow>{t.providerName}</Eyebrow>
								<a class="tile-name" href={href}>
									<Dot tone={tones[i] ?? "idle"} />
									<span>{t.label}</span>
								</a>
								<div class="tile-stats num muted">
									{u === undefined
										? "no requests today"
										: `${u.requests.toLocaleString()} req · ${formatTokens(u.inputTokens + u.outputTokens)} tok`}
								</div>
								{t.disabled !== null ? (
									<div class="tile-foot">
										<div class="muted fs-12 clamp">{t.disabled}</div>
										<button
											class="text-btn"
											disabled={checking === t.key}
											onClick={() => void checkAgain(t)}
										>
											{checking === t.key ? "checking…" : "check again"}
										</button>
									</div>
								) : head !== null ? (
									<div class="tile-foot">
										<div class="tile-quota">
											<span class="muted fs-12">{limitTitle(head)}</span>
											<span class="num">{percent(head.fractionLeft)}</span>
										</div>
										<Bar fraction={head.fractionLeft} size={4} />
										<div class="muted fs-12">{formatReset(head.resetAt, now) || " "}</div>
									</div>
								) : q?.error ? (
									<div class="tile-foot muted fs-12 clamp">{q.error}</div>
								) : t.keys !== null && t.keys.total > 0 ? (
									<div class="tile-foot muted fs-12 num">
										{t.keys.total === 1
											? t.keys.ready === 1
												? "key ready"
												: t.keys.cooling === 1
													? "key cooling down"
													: "key invalid"
											: `${t.keys.ready} of ${t.keys.total} keys ready${t.keys.cooling > 0 ? ` · ${t.keys.cooling} cooling` : ""}${t.keys.invalid > 0 ? ` · ${t.keys.invalid} invalid` : ""}`}
									</div>
								) : null}
							</div>
						);
					})}
				</div>
			)}

			<div class="section-label">
				<Eyebrow>Live</Eyebrow>
				<span class="muted fs-12 num">{active} active</span>
			</div>
			{recent.length === 0 ? (
				<div class="empty">No requests yet.</div>
			) : (
				<div class="feed">
					{recent.map((e) => (
						<div class="feed-row" key={e.requestId}>
							<span class="num muted">{formatTime(e.startedAt)}</span>
							<span class="feed-route" title={providerModel(e)}>
								{providerModel(e)}
							</span>
							<Status status={e.status} httpStatus={e.httpStatus} />
							<span class="num muted feed-lat">{formatLatency(e.latencyMs)}</span>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
