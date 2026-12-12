import type { JSX } from "preact";
import { Card, ProviderLogo, providerLabel } from "../components.tsx";
import { UNKNOWN } from "../format.ts";
import { levelOf, remainingOf, resetDetail, type AccountCell, type AccountGroup } from "./quotas-model.ts";

function WindowCell(props: { cell: AccountCell | null; name: string; now: number }): JSX.Element {
	const { cell } = props;
	if (cell === null) {
		return (
			<div class="q-at-win" role="cell">
				<span class="q-at-wname">{props.name}</span>
				<span class="q-at-na">{UNKNOWN}</span>
			</div>
		);
	}
	const used = Math.min(1, Math.max(0, cell.used));
	const pct = Math.round(used * 100);
	return (
		<div class="q-at-win" role="cell">
			<div class="q-at-top">
				<span class="q-at-wname">{props.name}</span>
				<b>{pct}% used</b>
				<span class="q-at-reset">{resetDetail(cell.resetAt, props.now)}</span>
			</div>
			<span class={`q-bar q-${levelOf(remainingOf(cell.used))}`} role="meter" aria-label={`${props.name} used`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
				<i style={{ width: `${used * 100}%` }} />
			</span>
		</div>
	);
}

function GroupCard(props: { group: AccountGroup; now: number; sampling: boolean }): JSX.Element {
	const { group } = props;
	const n = group.rows.length;
	const style = `--q-at-cols: ${Math.max(1, group.columns.length)}`;
	return (
		<Card class="q-at-card">
			<header class="q-card-h">
				<ProviderLogo id={group.providerId} size={14} />
				<h3>{providerLabel(group.providerId)}</h3>
				<span class="q-card-sub">{n} account{n === 1 ? "" : "s"}</span>
			</header>
			<div class="q-at-scroll">
				<div class="q-at" role="table" aria-label={`${providerLabel(group.providerId)} accounts`} style={style}>
					<div class="q-at-row q-at-head" role="row">
						<span role="columnheader">Account</span>
						{group.columns.map((c) => (
							<span role="columnheader" key={c.pool} title={c.pool}>{c.name}</span>
						))}
					</div>
					{group.rows.map((r) => (
						<div class="q-at-row" role="row" key={r.accountId}>
							<span class="q-at-name mono" role="rowheader" title={r.accountId}>{r.label}</span>
							{r.fresh
								? r.cells.map((cell, i) => <WindowCell key={group.columns[i]!.pool} cell={cell} name={group.columns[i]!.name} now={props.now} />)
								: <span class="q-at-na q-at-span" role="cell">{props.sampling ? "Sampling…" : r.sampled ? "No fresh quota windows" : "Not sampled yet"}</span>}
						</div>
					))}
				</div>
			</div>
		</Card>
	);
}

// Below the pool cards: each account's used share and reset time per window.
export function AccountTables(props: { groups: readonly AccountGroup[]; now: number; samplingTab: string | null }): JSX.Element {
	return (
		<section class="q-at-section" aria-labelledby="q-at-title">
			<div class="q-at-h">
				<h2 id="q-at-title">Accounts</h2>
				<span>Usage and reset time per account</span>
			</div>
			<div class="q-cards">
				{props.groups.map((g) => (
					<GroupCard key={g.providerId} group={g} now={props.now} sampling={props.samplingTab === "" || props.samplingTab === g.providerId} />
				))}
			</div>
		</section>
	);
}
