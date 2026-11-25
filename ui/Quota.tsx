import { Bar, Dot, Eyebrow } from "./components.tsx";
import { formatReset, groupWindows, limitTitle, percent, toneFor } from "./quota.ts";
import type { QuotaAccount, QuotaWindow } from "./types.ts";

// Headline limit: weekly / session / 5-hour. Large % left over a 4px bar.
function LimitItem(props: { w: QuotaWindow; now: number }) {
	const { w } = props;
	return (
		<div class="limit">
			<div class="limit-head">
				<span class="limit-title">{limitTitle(w)}</span>
				<Dot tone={toneFor(w.fractionLeft, false)} />
			</div>
			<div class="limit-value num">{percent(w.fractionLeft)}</div>
			<Bar fraction={w.fractionLeft} size={4} />
			<div class="limit-reset muted">{formatReset(w.resetAt, props.now) || " "}</div>
		</div>
	);
}

function ModelItem(props: { w: QuotaWindow; now: number }) {
	const { w } = props;
	const tone = toneFor(w.fractionLeft, false);
	return (
		<div class="model">
			<div class="model-head">
				<span class="model-name" title={w.label}>
					{w.label}
				</span>
				{tone !== "ok" && <Dot tone={tone} />}
				<span class="model-pct num">{percent(w.fractionLeft)}</span>
			</div>
			<Bar fraction={w.fractionLeft} />
			<div class="model-reset muted">{formatReset(w.resetAt, props.now)}</div>
		</div>
	);
}

// Every quota an account has: limits first, then model quotas by group.
export function QuotaAccountDetail(props: { account: QuotaAccount; now?: number }) {
	const { account } = props;
	const now = props.now ?? Date.now();
	const { limits, groups } = groupWindows(account.windows);
	return (
		<div class="quota-detail">
			{account.error !== null && (
				<div class="quiet-line">
					<Dot tone="bad" />
					<span class="muted">{account.error}</span>
				</div>
			)}
			{limits.length > 0 && (
				<div class="limits">
					{limits.map((w) => (
						<LimitItem key={`${w.scope}:${w.label}`} w={w} now={now} />
					))}
				</div>
			)}
			{groups.map((g) => (
				<div class="model-group" key={g.name}>
					<Eyebrow>
						{g.name} · {g.models.length}
					</Eyebrow>
					<div class="model-grid">
						{g.models.map((w) => (
							<ModelItem key={w.scope} w={w} now={now} />
						))}
					</div>
				</div>
			))}
			{account.error === null && account.windows.length === 0 && (
				<div class="muted">No quota reported.</div>
			)}
		</div>
	);
}

// The single most constrained window, preferring headline limits.
export function headlineWindow(account: QuotaAccount): QuotaWindow | null {
	const { limits, groups } = groupWindows(account.windows);
	const pool = limits.length > 0 ? limits : groups.flatMap((g) => g.models);
	let low: QuotaWindow | null = null;
	for (const w of pool) if (low === null || w.fractionLeft < low.fractionLeft) low = w;
	return low;
}
