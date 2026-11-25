import { useState } from "preact/hooks";
import { Bar, Chevron, Chip } from "./components.tsx";
import { formatReset, groupWindows, limitTitle, percent, toneFor } from "./quota.ts";
import type { QuotaAccount, QuotaWindow } from "./types.ts";

// One quota on one line: name, bar, % left, reset.
export function QuotaLine(props: { w: QuotaWindow; now: number; title?: string }) {
	const { w } = props;
	return (
		<div class="qline">
			<span class="qline-name" title={props.title ?? w.label}>
				{props.title ?? w.label}
			</span>
			<Bar fraction={w.fractionLeft} />
			<span class={`qline-pct num tone-${toneFor(w.fractionLeft, false)}`}>{percent(w.fractionLeft)}</span>
			<span class="qline-reset muted num">{formatReset(w.resetAt, props.now)}</span>
		</div>
	);
}

const shortLimit = (w: QuotaWindow) =>
	limitTitle(w).replace("weekly", "wk").replace("session", "sess");

export function LimitChip(props: { w: QuotaWindow }) {
	return (
		<Chip tone={toneFor(props.w.fractionLeft, false)} title={limitTitle(props.w)}>
			{shortLimit(props.w)} {percent(props.w.fractionLeft)}
		</Chip>
	);
}

// A model family: its limits as chips in the header, models inside.
function QuotaGroup(props: {
	name: string;
	limits: QuotaWindow[];
	models: QuotaWindow[];
	now: number;
}) {
	const [open, setOpen] = useState(false);
	const low = props.models[0];
	const full = props.models.filter((m) => m.fractionLeft >= 0.999).length;
	return (
		<div class="qgroup">
			<button class="qgroup-head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
				<Chevron open={open} />
				<span class="qgroup-name">{props.name}</span>
				<span class="chips">
					{props.limits.map((w) => (
						<LimitChip key={`${w.scope}:${w.label}`} w={w} />
					))}
					{low !== undefined && low.fractionLeft < 0.999 && (
						<Chip tone={toneFor(low.fractionLeft, false)}>
							{low.label} {percent(low.fractionLeft)}
						</Chip>
					)}
				</span>
				<span class="muted fs-12 num qgroup-count">
					{full}/{props.models.length} full
				</span>
			</button>
			{open && (
				<div class="qgroup-body">
					{props.models.map((w) => (
						<QuotaLine key={w.scope} w={w} now={props.now} />
					))}
				</div>
			)}
		</div>
	);
}

// Everything an account reports. Limits that belong to a model family sit in
// that family's header; account-wide limits (Claude, OpenCode) are lines.
export function QuotaAccountDetail(props: { account: QuotaAccount; now?: number }) {
	const now = props.now ?? Date.now();
	const { limits, groups } = groupWindows(props.account.windows);
	const groupNames = new Set(groups.map((g) => g.name));
	const loose = limits.filter((w) => w.group === undefined || !groupNames.has(w.group));
	return (
		<div class="qdetail">
			{props.account.error !== null && <div class="qerror">{props.account.error}</div>}
			{loose.map((w) => (
				<QuotaLine key={`${w.scope}:${w.label}`} w={w} now={now} title={limitTitle(w)} />
			))}
			{groups.map((g) => (
				<QuotaGroup
					key={g.name}
					name={g.name}
					limits={limits.filter((w) => w.group === g.name)}
					models={g.models}
					now={now}
				/>
			))}
			{props.account.error === null && props.account.windows.length === 0 && (
				<div class="muted fs-12">No quota reported.</div>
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

// Summary chips for a collapsed account row: its limits, then its lowest model.
export function AccountChips(props: { account: QuotaAccount; max?: number }) {
	const { limits, groups } = groupWindows(props.account.windows);
	const models = groups.flatMap((g) => g.models).sort((a, b) => a.fractionLeft - b.fractionLeft);
	const max = props.max ?? 3;
	const shown = limits.slice(0, max);
	const lowModel = models[0];
	const rest = limits.length - shown.length + Math.max(0, models.length - (lowModel ? 1 : 0));
	return (
		<span class="chips">
			{shown.map((w) => (
				<LimitChip key={`${w.scope}:${w.label}`} w={w} />
			))}
			{lowModel !== undefined && (
				<Chip tone={toneFor(lowModel.fractionLeft, false)} title={lowModel.label}>
					<span class="chip-trunc">{lowModel.label}</span> {percent(lowModel.fractionLeft)}
				</Chip>
			)}
			{rest > 0 && <Chip>+{rest}</Chip>}
		</span>
	);
}
