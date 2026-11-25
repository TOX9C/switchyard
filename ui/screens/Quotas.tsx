import { useEffect, useState } from "preact/hooks";
import { apiGet } from "../api.ts";
import { Chevron, Chip, ErrorNote } from "../components.tsx";
import { shownLabel, useDisplay } from "../display.ts";
import { AccountChips, QuotaAccountDetail, headlineWindow } from "../Quota.tsx";
import { relativeTime, toneFor, type Tone } from "../quota.ts";
import type { ProviderView, QuotaAccount } from "../types.ts";

type Status = "all" | "low" | "off";

export const PROVIDER_NAMES: Readonly<Record<string, string>> = {
	antigravity: "Antigravity",
	"claude-code": "Claude Code",
	"opencode-go": "OpenCode Go",
	"opencode-zen": "OpenCode Zen",
	nvidia: "NVIDIA",
};

export const providerName = (id: string) => PROVIDER_NAMES[id] ?? id;

type Row = { a: QuotaAccount; key: string; off: string | null; tone: Tone; state: string };

function rowFor(a: QuotaAccount, off: string | null): Row {
	const head = headlineWindow(a);
	const broken = a.error !== null && a.windows.length === 0;
	const tone: Tone = off !== null || broken ? "bad" : toneFor(head?.fractionLeft ?? null, false);
	const state = off !== null ? "turned off" : broken ? "error" : tone === "bad" ? "empty" : tone === "low" ? "low" : "connected";
	return { a, key: `${a.providerId}/${a.connectionId}`, off, tone, state };
}

export function Quotas() {
	const prefs = useDisplay();
	const [accounts, setAccounts] = useState<QuotaAccount[] | null>(null);
	const [disabled, setDisabled] = useState<Map<string, string>>(new Map());
	const [error, setError] = useState<unknown>(null);
	const [busy, setBusy] = useState(false);
	const [query, setQuery] = useState("");
	const [status, setStatus] = useState<Status>("all");
	const [provider, setProvider] = useState("all");
	const [open, setOpen] = useState<Set<string>>(new Set());

	const load = async () => {
		setBusy(true);
		setError(null);
		try {
			const [q, ps] = await Promise.all([
				apiGet<{ accounts: QuotaAccount[] }>("/api/quota"),
				apiGet<ProviderView[]>("/api/providers"),
			]);
			const off = new Map<string, string>();
			for (const p of ps) for (const c of p.connections) if (c.disabled) off.set(`${p.id}/${c.id}`, c.disabled.reason);
			setDisabled(off);
			setAccounts(q.accounts);
		} catch (e) {
			setError(e);
		} finally {
			setBusy(false);
		}
	};

	useEffect(() => {
		void load();
	}, []);

	const now = Date.now();
	const rows = (accounts ?? []).map((a) => rowFor(a, disabled.get(`${a.providerId}/${a.connectionId}`) ?? null));
	const providers = [...new Set(rows.map((r) => r.a.providerId))];
	const q = query.trim().toLowerCase();
	const shown = rows
		.filter((r) => provider === "all" || r.a.providerId === provider)
		.filter((r) => status === "all" || (status === "off" ? r.tone === "bad" : r.tone === "low" || r.tone === "bad"))
		.filter((r) => q === "" || r.a.label.toLowerCase().includes(q) || r.a.providerId.includes(q))
		.sort(
			(x, y) =>
				(headlineWindow(x.a)?.fractionLeft ?? 2) - (headlineWindow(y.a)?.fractionLeft ?? 2) ||
				x.a.label.localeCompare(y.a.label),
		);
	const counts = {
		low: rows.filter((r) => r.tone === "low" || r.tone === "bad").length,
		off: rows.filter((r) => r.tone === "bad").length,
	};
	const allOpen = shown.length > 0 && shown.every((r) => open.has(r.key));
	const toggle = (k: string) =>
		setOpen((prev) => {
			const next = new Set(prev);
			if (next.has(k)) next.delete(k);
			else next.add(k);
			return next;
		});

	return (
		<div>
			<div class="page-head">
				<h1>Quotas</h1>
				<button class="ghost" disabled={busy} onClick={() => void load()}>
					{busy ? "Refreshing…" : "Refresh all"}
				</button>
			</div>
			<ErrorNote error={error} />

			<div class="toolbar">
				<span class="muted num">{rows.length} accounts</span>
				<input
					class="search"
					type="search"
					placeholder="Search accounts…"
					value={query}
					onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
				/>
				<div class="seg">
					{(
						[
							["all", "All", rows.length],
							["low", "Attention", counts.low],
							["off", "Off", counts.off],
						] as const
					).map(([v, l, n]) => (
						<button key={v} class={status === v ? "on" : ""} aria-pressed={status === v} onClick={() => setStatus(v)}>
							{l} <span class="num muted">{n}</span>
						</button>
					))}
				</div>
				{providers.length > 1 && (
					<div class="seg">
						{["all", ...providers].map((p) => (
							<button key={p} class={provider === p ? "on" : ""} aria-pressed={provider === p} onClick={() => setProvider(p)}>
								{p === "all" ? "Every provider" : providerName(p)}
							</button>
						))}
					</div>
				)}
				<button
					class="ghost tb-end"
					onClick={() => setOpen(allOpen ? new Set() : new Set(shown.map((r) => r.key)))}
				>
					{allOpen ? "Collapse all" : "Expand all"}
				</button>
			</div>

			{accounts === null ? (
				<div class="empty">{busy ? "Asking every account for its quota…" : ""}</div>
			) : shown.length === 0 ? (
				<div class="empty">No accounts match.</div>
			) : (
				<div class="list">
					{shown.map((r) => {
						const isOpen = open.has(r.key);
						return (
							<div class={`acct${isOpen ? " acct-open" : ""}`} key={r.key}>
								<button class="acct-row" aria-expanded={isOpen} onClick={() => toggle(r.key)}>
									<Chevron open={isOpen} />
									<span class="acct-main">
										<span class="acct-top">
											<span class="acct-name">{shownLabel(r.a.label, prefs)}</span>
											<Chip tone={r.tone}>{r.state}</Chip>
											<Chip>{providerName(r.a.providerId)}</Chip>
										</span>
										<span class="acct-sub">
											{r.off !== null ? (
												<span class="muted fs-12 clamp-1">{r.off}</span>
											) : r.a.error !== null && r.a.windows.length === 0 ? (
												<span class="muted fs-12 clamp-1">{r.a.error}</span>
											) : (
												<AccountChips account={r.a} />
											)}
										</span>
									</span>
									<span class="muted fs-12 num acct-time">{relativeTime(r.a.fetchedAt, now)}</span>
								</button>
								{isOpen && (
									<div class="acct-body">
										<QuotaAccountDetail account={r.a} now={now} />
									</div>
								)}
							</div>
						);
					})}
				</div>
			)}
		</div>
	);
}
