import { useState } from "preact/hooks";
import { formatReset, percent, summarize } from "./quota.ts";
import type { QuotaAccount, QuotaWindow } from "./types.ts";

export function QuotaBar(props: { fractionLeft: number }) {
	const f = Math.min(1, Math.max(0, props.fractionLeft));
	const p = Math.round(f * 100);
	const tone =
		props.fractionLeft < 0.1
			? "quota-fill quota-err"
			: props.fractionLeft < 0.3
				? "quota-fill quota-warn"
				: "quota-fill";
	return (
		<span class="quota-bar" role="img" aria-label={`${p}% quota remaining`}>
			<span class={tone} style={{ width: `${p}%` }} />
		</span>
	);
}

function WindowLine(props: { w: QuotaWindow }) {
	const { w } = props;
	return (
		<div class="quota-win">
			<span class="quota-win-label mono-inline">{w.label}</span>
			<QuotaBar fractionLeft={w.fractionLeft} />
			<span class="num">{percent(w.fractionLeft)}</span>
			<span class="muted fs-12">{formatReset(w.resetAt, Date.now())}</span>
		</div>
	);
}

// Compact one-line summary used on Overview: provider, label, lowest window.
export function QuotaAccountLine(props: { account: QuotaAccount }) {
	const { account } = props;
	const s = summarize(account.windows);
	const modelWindows = account.windows.filter((w) => w.scope !== "*");
	const modelScopes = new Set(modelWindows.map((w) => w.scope));
	const fullModels = new Set(
		modelWindows.filter((w) => w.fractionLeft >= 0.999).map((w) => w.scope),
	).size;
	return (
		<div class="quota-row">
			<span class="quota-who">
				<span class="strong">{account.providerId}</span>{" "}
				<span class="muted">{account.label}</span>
			</span>
			{account.error !== null ? (
				<span class="muted fs-12 grow">{account.error}</span>
			) : s.lowest === null ? (
				<span class="muted fs-12">No quota data.</span>
			) : (
				<>
					<QuotaBar fractionLeft={s.lowest.fractionLeft} />
					<span class="num">{percent(s.lowest.fractionLeft)}</span>
					<span class="muted fs-12">
						{formatReset(s.lowest.resetAt, Date.now())}
					</span>
					{modelScopes.size > 0 && (
						<span class="muted fs-12">
							{fullModels} of {modelScopes.size} models full
						</span>
					)}
				</>
			)}
		</div>
	);
}

// Full per-connection quota list used on Providers.
export function QuotaAccountDetail(props: { account: QuotaAccount }) {
	const { account } = props;
	const [showAll, setShowAll] = useState(false);
	if (account.error !== null) {
		return <div class="muted fs-12">{account.error}</div>;
	}
	const global = account.windows
		.filter((w) => w.scope === "*")
		.sort((a, b) => a.label.localeCompare(b.label));
	const perModel = account.windows
		.filter((w) => w.scope !== "*")
		.sort(
			(a, b) =>
				a.fractionLeft - b.fractionLeft || a.label.localeCompare(b.label),
		);
	const shown = showAll ? perModel : perModel.slice(0, 5);
	return (
		<div>
			{global.map((w) => (
				<WindowLine key={`*:${w.label}`} w={w} />
			))}
			{shown.map((w) => (
				<WindowLine key={w.scope} w={w} />
			))}
			{perModel.length > 5 && (
				<button class="mt-8" onClick={() => setShowAll((v) => !v)}>
					{showAll ? "Show fewer" : `Show all ${perModel.length} models`}
				</button>
			)}
			{account.windows.length === 0 && (
				<div class="muted fs-12">No quota windows.</div>
			)}
		</div>
	);
}
