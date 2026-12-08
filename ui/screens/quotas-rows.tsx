import type { JSX } from "preact";
import type { PoolAccountProjection } from "../api/types.ts";
import { UNKNOWN } from "../format.ts";
import { levelOf, remainingOf, resetText } from "./quotas-model.ts";

function pctText(remaining: number | null): string {
	return remaining === null ? UNKNOWN : `${Math.round(remaining * 100)}%`;
}

export function burnText(burn: number | null): string {
	return burn === null ? UNKNOWN : `${burn.toFixed(1)}%/h`;
}

// Thin remaining-quota bar; the fill colour carries the level.
function QuotaBar(props: { remaining: number | null; label: string }): JSX.Element {
	const level = levelOf(props.remaining);
	return (
		<span
			class={`q-bar q-${level}`}
			role="meter"
			aria-label={props.label}
			aria-valuemin={0}
			aria-valuemax={100}
			aria-valuenow={props.remaining === null ? undefined : Math.round(props.remaining * 100)}
		>
			<i style={{ width: `${(props.remaining ?? 0) * 100}%` }} />
		</span>
	);
}

// One row per account in a pool: name, bar, percent left, burn, reset.
export function AccountRows(props: { accounts: readonly PoolAccountProjection[]; labels: ReadonlyMap<string, string>; now: number }): JSX.Element {
	return (
		<div class="q-accts" role="list">
			{props.accounts.map((a) => {
				const r = remainingOf(a.usedFraction);
				const label = props.labels.get(a.accountId) ?? a.accountId;
				return (
					<div class="q-acct" role="listitem" key={a.accountId}>
						<span class="q-acct-name mono" title={a.accountId}>{label}</span>
						<QuotaBar remaining={r} label={`${label} remaining`} />
						<span class="q-num">{pctText(r)}</span>
						<span class="q-num q-burn" title="Burn rate over the selected window">{burnText(a.burnPerHour)}</span>
						<span class="q-num q-when">{a.resetAt === null ? UNKNOWN : resetText(a.resetAt, props.now).replace("Resets in ", "")}</span>
					</div>
				);
			})}
		</div>
	);
}
