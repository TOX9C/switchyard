import { useEffect, useMemo, useState } from "preact/hooks";
import { apiGet } from "../api.ts";
import { Chip, ErrorNote } from "../components.tsx";
import { readDisplay, shownLabel, useDisplay, writeDisplay } from "../display.ts";
import {
	IconAll,
	IconChevronDown,
	IconChevronLeft,
	IconChevronRight,
	IconEye,
	IconEyeOff,
	IconRefresh,
	IconUsers,
	ProviderMark,
	providerColor,
} from "../icons.tsx";
import { PoolChart } from "../PoolChart.tsx";
import { formatDate, formatIn, formatWhen } from "../poolmath.ts";
import { QuotaAccountDetail } from "../Quota.tsx";
import { formatReset, percent, toneFor } from "../quota.ts";
import type { PoolView, PoolsResponse, QuotaAccount } from "../types.ts";

export const PROVIDER_NAMES: Readonly<Record<string, string>> = {
	antigravity: "Antigravity",
	"claude-code": "Claude Code",
	"opencode-go": "OpenCode Go",
	"opencode-zen": "OpenCode Zen",
	nvidia: "NVIDIA",
	amd: "amd",
};

export const providerName = (id: string) => PROVIDER_NAMES[id] ?? id;

const DAY = 86_400_000;
const SPAN_DAYS = 14;
const BACK_DAYS = 3;

type Mode = "remaining" | "drain";
type Future = "same" | "none" | "double";

const FUTURE_LABEL: Record<Future, string> = { same: "Same as now", none: "No usage", double: "Double" };

function windowFor(offsetWeeks: number, now: number): { from: number; to: number } {
	const start = new Date(now);
	start.setHours(0, 0, 0, 0);
	const from = start.getTime() - BACK_DAYS * DAY + offsetWeeks * 7 * DAY;
	return { from, to: from + SPAN_DAYS * DAY };
}

function Stat(props: { label: string; children: preact.ComponentChildren }) {
	return (
		<div class="pstat">
			<span class="pstat-label">{props.label}</span>
			<span class="pstat-value">{props.children}</span>
		</div>
	);
}

function PoolCard(props: {
	pool: PoolView;
	from: number;
	to: number;
	now: number;
	mode: Mode;
	burnHours: number;
	showAccounts: boolean;
	quota: Map<string, QuotaAccount>;
}) {
	const { pool, now } = props;
	const prefs = useDisplay();
	const [open, setOpen] = useState<string | null>(null);
	const color = providerColor(pool.providerId === "antigravity" && pool.id.endsWith("claude-gpt") ? "claude-code" : pool.providerId);
	const firstEmpty = pool.firstEmpty;
	const firstAccount = firstEmpty === null ? undefined : pool.accounts.find((a) => a.connectionKey === firstEmpty.connectionKey);
	const masked = prefs.maskEmails;
	// Pools add up one 100% per account; show everything as a share of the pool.
	const share = (v: number) => (v / Math.max(1, pool.capacity)) * 100;
	const pct = (v: number) => {
		const x = share(v);
		return x >= 10 || x === 0 ? `${Math.round(x)}%` : `${x.toFixed(1)}%`;
	};
	const left = share(pool.remaining);

	return (
		<section class="pool card">
			<div class="pool-head">
				<div class="pool-title">
					<ProviderMark id={pool.providerId} size={16} />
					<span class="pool-name">{pool.label}</span>
					<span class="pool-count">
						{pool.accountCount} {pool.accountCount === 1 ? "account" : "accounts"}
					</span>
				</div>
			</div>
			<div class="pool-top">
				<div class="pool-big">
					<span class={`big-num tone-${toneFor(left / 100, false)}-num`}>{Math.round(left)}%</span>
					<span class="big-sub">
						left
						{pool.accountCount > 1 && (
							<>
								<br />
								across {pool.accountCount} accounts
							</>
						)}
					</span>
				</div>
				<div class="pool-stats">
					<Stat label="Pool empty">
						{pool.poolEmptyAt === null ? (
							<span class="muted-strong">Not by {formatDate(now + 30 * DAY)}</span>
						) : (
							formatWhen(pool.poolEmptyAt)
						)}
					</Stat>
					<Stat label="First empty">
						{firstEmpty === null ? (
							<span class="muted-strong">None in 30 days</span>
						) : (
							<>
								{pool.accountCount > 1 && firstAccount !== undefined && (
									<span class={`who${masked ? " blurred" : ""}`} title={masked ? undefined : firstAccount.label}>
										{shownLabel(firstAccount.label, prefs)}
									</span>
								)}{" "}
								{formatIn(firstEmpty.at - now)}
							</>
						)}
					</Stat>
					<Stat label="Next reset">
						{pool.nextReset === null ? (
							<span class="muted-strong">Unknown</span>
						) : (
							<>
								{pool.nextReset.add >= 1 ? `+${pct(pool.nextReset.add)} ` : "Resets "}
								{formatWhen(pool.nextReset.at)}
							</>
						)}
					</Stat>
					<Stat label={`Burn, last ${props.burnHours}h`}>
						{pool.burnPerHour === null ? <span class="muted-strong">Not enough history</span> : `${pct(pool.burnPerHour)}/h`}
					</Stat>
				</div>
			</div>
			<PoolChart pool={pool} from={props.from} to={props.to} now={now} mode={props.mode} color={color} scale={100 / Math.max(1, pool.capacity)} />
			<div class="legend">
				<span class="legend-title">Pool</span>
				<span class="legend-item">
					<i class="lg-solid" style={{ background: color }} /> Recorded
				</span>
				<span class="legend-item">
					<i class="lg-dash" style={{ color }} /> Projected
				</span>
			</div>
			{props.showAccounts && (
				<div class="pool-accounts">
					{pool.accounts
						.slice()
						.sort((a, b) => a.fraction - b.fraction)
						.map((a) => {
							const q = props.quota.get(a.connectionKey);
							const isOpen = open === a.connectionKey;
							return (
								<div class={`pa${isOpen ? " open" : ""}`} key={a.connectionKey}>
									<button class="pa-row" onClick={() => setOpen(isOpen ? null : a.connectionKey)} aria-expanded={isOpen}>
										<IconChevronDown size={14} />
										<span class="pa-name" title={masked ? undefined : a.label}>
											{shownLabel(a.label, prefs)}
										</span>
										<span class="pa-bar">
											<span class={`pa-fill tone-${toneFor(a.fraction, false)}`} style={{ width: `${a.fraction * 100}%`, background: color }} />
										</span>
										<span class="pa-pct">{percent(a.fraction)}</span>
										<span class="pa-meta muted">{formatReset(a.resetAt, now) || "no reset reported"}</span>
										<span class="pa-meta muted">{a.burnPerHour === null ? "—" : `${a.burnPerHour.toFixed(1)}%/h`}</span>
									</button>
									{isOpen && q !== undefined && (
										<div class="pa-body">
											<QuotaAccountDetail account={q} now={now} />
										</div>
									)}
								</div>
							);
						})}
				</div>
			)}
		</section>
	);
}

export function Quotas() {
	const prefs = useDisplay();
	const [data, setData] = useState<PoolsResponse | null>(null);
	const [accounts, setAccounts] = useState<QuotaAccount[] | null>(null);
	const [error, setError] = useState<unknown>(null);
	const [busy, setBusy] = useState(false);
	const [tab, setTab] = useState("all");
	const [mode, setMode] = useState<Mode>("remaining");
	const [burn, setBurn] = useState(3);
	const [future, setFuture] = useState<Future>("same");
	const [showAccounts, setShowAccounts] = useState(false);
	const [offset, setOffset] = useState(0);
	const [nonce, setNonce] = useState(0);

	const { from, to } = windowFor(offset, Date.now());

	useEffect(() => {
		let gone = false;
		setBusy(true);
		setError(null);
		Promise.all([
			apiGet<PoolsResponse>(`/api/quota/pools?from=${from}&to=${to}&burn=${burn}&future=${future}`),
			apiGet<{ accounts: QuotaAccount[] }>("/api/quota"),
		])
			.then(([p, q]) => {
				if (gone) return;
				setData(p);
				setAccounts(q.accounts);
			})
			.catch((e) => !gone && setError(e))
			.finally(() => !gone && setBusy(false));
		return () => {
			gone = true;
		};
	}, [from, to, burn, future, nonce]);

	const quotaByKey = useMemo(
		() => new Map((accounts ?? []).map((a) => [`${a.providerId}/${a.connectionId}`, a])),
		[accounts],
	);
	const providers = useMemo(() => {
		const counts = new Map<string, number>();
		for (const a of accounts ?? []) counts.set(a.providerId, (counts.get(a.providerId) ?? 0) + 1);
		return [...counts.entries()];
	}, [accounts]);
	const loaded = (accounts ?? []).filter((a) => a.error === null && a.windows.length > 0).length;
	const failed = (accounts ?? []).filter((a) => a.error !== null && (tab === "all" || a.providerId === tab));
	const pools = (data?.pools ?? []).filter((p) => tab === "all" || p.providerId === tab);
	const now = data?.now ?? Date.now();
	const minOffset = -3;
	const maxOffset = 6;

	return (
		<div class="page">
			<div class="page-head">
				<div class="title-row">
					<h1>Quota Management</h1>
					<span class="muted">
						{accounts === null ? "…" : `${accounts.length} credentials · ${loaded} loaded`}
					</span>
				</div>
				<div class="row">
					<button class="btn-soft" onClick={() => writeDisplay({ ...readDisplay(), maskEmails: !prefs.maskEmails })}>
						{prefs.maskEmails ? <IconEye /> : <IconEyeOff />}
						{prefs.maskEmails ? "Show emails" : "Hide emails"}
					</button>
					<button class="btn-primary" disabled={busy} onClick={() => setNonce((n) => n + 1)}>
						<IconRefresh />
						{busy ? "Refreshing…" : "Refresh all credentials"}
					</button>
				</div>
			</div>
			<ErrorNote error={error} />

			<div class="tabs" role="tablist" aria-label="Provider">
				<button role="tab" aria-selected={tab === "all"} class={tab === "all" ? "on" : ""} onClick={() => setTab("all")}>
					<IconAll size={15} /> All <span class="count">{accounts?.length ?? 0}</span>
				</button>
				{providers.map(([id, n]) => (
					<button role="tab" key={id} aria-selected={tab === id} class={tab === id ? "on" : ""} onClick={() => setTab(id)}>
						<ProviderMark id={id} size={15} /> {providerName(id)} <span class="count">{n}</span>
					</button>
				))}
			</div>

			<div class="controls">
				<div class="seg">
					<button class={mode === "remaining" ? "on" : ""} onClick={() => setMode("remaining")}>
						Remaining
					</button>
					<button class={mode === "drain" ? "on" : ""} onClick={() => setMode("drain")}>
						Drain rate
					</button>
				</div>
				<div class="seg labeled">
					<span class="seg-label">Burn rate</span>
					{[1, 3, 6].map((h) => (
						<button key={h} class={burn === h ? "on" : ""} onClick={() => setBurn(h)}>
							{h}h
						</button>
					))}
				</div>
				<label class="seg labeled select-wrap">
					<span class="seg-label">Future usage</span>
					<select value={future} onChange={(e) => setFuture((e.target as HTMLSelectElement).value as Future)}>
						{(Object.keys(FUTURE_LABEL) as Future[]).map((f) => (
							<option key={f} value={f}>
								{FUTURE_LABEL[f]}
							</option>
						))}
					</select>
				</label>
				<button class={`btn-soft${showAccounts ? " on" : ""}`} aria-pressed={showAccounts} onClick={() => setShowAccounts((v) => !v)}>
					<IconUsers size={15} /> Accounts
				</button>
				<div class="range">
					<span class="muted">
						{formatDate(from)} to {formatDate(to - DAY)}
					</span>
					<button class="icon-btn" disabled={offset <= minOffset} onClick={() => setOffset((o) => o - 1)} aria-label="Earlier">
						<IconChevronLeft />
					</button>
					<button class="btn-soft" disabled={offset === 0} onClick={() => setOffset(0)}>
						Today
					</button>
					<button class="icon-btn" disabled={offset >= maxOffset} onClick={() => setOffset((o) => o + 1)} aria-label="Later">
						<IconChevronRight />
					</button>
				</div>
			</div>

			{data === null && busy && <div class="card empty-card">Reading every account's quota…</div>}
			{data !== null && pools.length === 0 && <div class="card empty-card">No quota reported for this provider.</div>}
			{pools.map((p) => (
				<PoolCard
					key={p.id}
					pool={p}
					from={data?.from ?? from}
					to={data?.to ?? to}
					now={now}
					mode={mode}
					burnHours={burn}
					showAccounts={showAccounts}
					quota={quotaByKey}
				/>
			))}

			{failed.length > 0 && (
				<section class="card">
					<div class="card-head">
						<span class="card-title">Not loaded</span>
						<span class="muted">{failed.length}</span>
					</div>
					{failed.map((a) => (
						<div class="failed-row" key={`${a.providerId}/${a.connectionId}`}>
							<ProviderMark id={a.providerId} size={14} />
							<span class="failed-name">{shownLabel(a.label, prefs)}</span>
							<Chip tone="bad">error</Chip>
							<span class="muted failed-why">{a.error}</span>
						</div>
					))}
				</section>
			)}
		</div>
	);
}
