import type { JSX } from "preact";
import type { QuotaAccountView } from "../api/types.ts";
import { Card, ProviderLogo, providerLabel, StatusDot } from "../components.tsx";
import { formatRelative } from "../format.ts";
import { accountWindows, levelOf, poolName, resetText } from "./quotas-model.ts";
import { LEVEL_TONE, pctText, QuotaBar } from "./quotas-pool.tsx";

// Accounts view: one card per account, one row per quota pool it reports.
export function AccountCard(props: { account: QuotaAccountView; now: number }): JSX.Element {
	const { account, now } = props;
	const rows = accountWindows(account, now);
	const worst = rows.reduce<number | null>((m, r) => (r.remaining === null ? m : m === null ? r.remaining : Math.min(m, r.remaining)), null);
	const label = account.label ?? account.accountId;

	return (
		<Card class="q-account">
			<header class="q-account-h">
				<ProviderLogo id={account.providerId} size={28} />
				<div class="q-pool-text">
					<h3 class="mono" title={account.accountId}>{label}</h3>
					<p class="q-pool-sub">
						{providerLabel(account.providerId)} · sampled {formatRelative(account.latestAt, now)}
					</p>
				</div>
				<StatusDot tone={LEVEL_TONE[levelOf(worst)]} title={`Lowest pool ${pctText(worst)} remaining`} />
			</header>
			<div class="q-accts q-windows" role="list">
				{rows.map((r) => {
					const name = poolName(r.pool, account.providerId);
					return (
						<div class="q-acct" role="listitem" key={r.pool}>
							<span class="q-acct-name" title={r.models.length > 0 ? `${r.pool}\n${r.models.join("\n")}` : r.pool}>
								{name}
								{r.models.length > 0 && <span class="q-models">{r.models.length} model{r.models.length === 1 ? "" : "s"}</span>}
							</span>
							<QuotaBar remaining={r.remaining} label={`${name} remaining`} />
							<span class="q-num">{pctText(r.remaining)}</span>
							<span class="q-num q-when">{r.resetAt === null ? "—" : resetText(r.resetAt, now).replace("Resets in ", "")}</span>
						</div>
					);
				})}
			</div>
		</Card>
	);
}
