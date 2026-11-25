import { useEffect, useState } from "preact/hooks";
import { apiGet } from "../api.ts";
import { Dot, ErrorNote, Eyebrow } from "../components.tsx";
import { QuotaAccountDetail, headlineWindow } from "../Quota.tsx";
import { relativeTime, toneFor } from "../quota.ts";
import type { ProviderView, QuotaAccount } from "../types.ts";

type Sort = "lowest" | "name";

const PROVIDER_NAMES: Readonly<Record<string, string>> = {
	antigravity: "Antigravity",
	"claude-code": "Claude Code",
	"opencode-go": "OpenCode Go",
	"opencode-zen": "OpenCode Zen",
};

const providerName = (id: string) => PROVIDER_NAMES[id] ?? id;

export function Quotas() {
	const [accounts, setAccounts] = useState<QuotaAccount[] | null>(null);
	const [disabled, setDisabled] = useState<Map<string, string>>(new Map());
	const [error, setError] = useState<unknown>(null);
	const [busy, setBusy] = useState(false);
	const [filter, setFilter] = useState<string>("all");
	const [sort, setSort] = useState<Sort>("lowest");

	const load = async () => {
		setBusy(true);
		setError(null);
		try {
			const [q, ps] = await Promise.all([
				apiGet<{ accounts: QuotaAccount[] }>("/api/quota"),
				apiGet<ProviderView[]>("/api/providers"),
			]);
			setAccounts(q.accounts);
			const off = new Map<string, string>();
			for (const p of ps) {
				for (const c of p.connections) {
					if (c.disabled !== null) off.set(`${p.id}/${c.id}`, c.disabled.reason);
				}
			}
			setDisabled(off);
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
	const providers = [...new Set((accounts ?? []).map((a) => a.providerId))];
	const lowest = (a: QuotaAccount) => headlineWindow(a)?.fractionLeft ?? 2;
	const shown = (accounts ?? [])
		.filter((a) => filter === "all" || a.providerId === filter)
		.sort((a, b) =>
			sort === "name"
				? a.providerId.localeCompare(b.providerId) || a.label.localeCompare(b.label)
				: lowest(a) - lowest(b) || a.label.localeCompare(b.label),
		);
	const fetchedAt = (accounts ?? []).reduce(
		(min, a) => (min === 0 || a.fetchedAt < min ? a.fetchedAt : min),
		0,
	);

	return (
		<div>
			<div class="page-head">
				<div>
					<h1>quotas</h1>
					<div class="muted">
						{accounts === null
							? busy
								? "Asking every account…"
								: ""
							: `${accounts.length} account${accounts.length === 1 ? "" : "s"} · updated ${relativeTime(fetchedAt, now)}`}
					</div>
				</div>
				<button class="text-btn" disabled={busy} onClick={() => void load()}>
					{busy ? "refreshing…" : "refresh"}
				</button>
			</div>
			<ErrorNote error={error} />

			{accounts !== null && accounts.length > 0 && (
				<div class="toolbar">
					<div class="seg" role="group" aria-label="Provider">
						{["all", ...providers].map((p) => (
							<button
								key={p}
								class={filter === p ? "on" : ""}
								aria-pressed={filter === p}
								onClick={() => setFilter(p)}
							>
								{p === "all" ? "All" : providerName(p)}
							</button>
						))}
					</div>
					<div class="seg" role="group" aria-label="Sort">
						{(["lowest", "name"] as const).map((s) => (
							<button
								key={s}
								class={sort === s ? "on" : ""}
								aria-pressed={sort === s}
								onClick={() => setSort(s)}
							>
								{s === "lowest" ? "Lowest first" : "Name"}
							</button>
						))}
					</div>
				</div>
			)}

			{accounts !== null && accounts.length === 0 && (
				<div class="empty">No account reports a quota.</div>
			)}

			{shown.map((a) => {
				const key = `${a.providerId}/${a.connectionId}`;
				const off = disabled.get(key);
				const head = headlineWindow(a);
				return (
					<section class="account" key={key}>
						<div class="account-head">
							<div>
								<Eyebrow>{providerName(a.providerId)}</Eyebrow>
								<div class="account-name">
									<Dot
										tone={
											a.error !== null && a.windows.length === 0
												? "bad"
												: toneFor(head?.fractionLeft ?? null, off !== undefined)
										}
									/>
									{a.label}
								</div>
							</div>
							<div class="muted account-meta">
								{off !== undefined ? `turned off: ${off}` : relativeTime(a.fetchedAt, now)}
							</div>
						</div>
						<QuotaAccountDetail account={a} now={now} />
					</section>
				);
			})}
		</div>
	);
}
