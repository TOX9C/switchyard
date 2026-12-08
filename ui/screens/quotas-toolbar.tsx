import type { JSX } from "preact";
import { Button, Icon, IconButton, PopUpButton, ProviderLogo, providerLabel, SegmentedControl } from "../components.tsx";
import { BURN_HOURS, windowText, type BurnHours, type ChartMode, type DateWindow, type ProviderTab, type ViewPrefs } from "./quotas-model.ts";
import type { FutureUsage } from "./quotas-projection.ts";

const MODES = [
	{ value: "remaining", label: "Remaining" },
	{ value: "drain", label: "Drain rate" },
] as const;

const BURN_OPTIONS = BURN_HOURS.map((h) => ({ value: String(h) as `${BurnHours}`, label: `${h}h` }));

// "All" then one tab per provider, each with its account count.
export function ProviderTabs(props: { tabs: readonly ProviderTab[]; total: number; value: string; onChange: (tab: string) => void; controls: string }): JSX.Element {
	const tab = (id: string, label: JSX.Element | string, count: number) => (
		<button
			key={id}
			type="button"
			role="tab"
			aria-selected={props.value === id}
			aria-controls={props.controls}
			class={props.value === id ? "q-tab on" : "q-tab"}
			onClick={() => props.onChange(id)}
		>
			{label}
			<span class="q-tab-n">{count}</span>
		</button>
	);
	return (
		<div class="q-tabs" role="tablist" aria-label="Provider">
			{tab("", <><Icon name="dashboard" size={13} /> All</>, props.total)}
			{props.tabs.map((t) =>
				tab(t.providerId, <><ProviderLogo id={t.providerId} size={14} /> {providerLabel(t.providerId)}</>, t.accounts),
			)}
		</div>
	);
}

export function QuotaToolbar(props: {
	prefs: ViewPrefs;
	onPrefs: (patch: Partial<ViewPrefs>) => void;
	window: DateWindow;
	shift: number;
	onShift: (shift: number) => void;
}): JSX.Element {
	const { prefs, onPrefs } = props;
	return (
		<div class="q-toolbar">
			<SegmentedControl label="Chart" options={MODES} value={prefs.mode} onChange={(mode: ChartMode) => onPrefs({ mode })} />
			<span class="q-tool-label">Burn rate</span>
			<SegmentedControl
				label="Burn rate window"
				options={BURN_OPTIONS}
				value={String(prefs.burnHours) as `${BurnHours}`}
				onChange={(v) => onPrefs({ burnHours: Number(v) as BurnHours })}
			/>
			<span class="q-tool-label">Future usage</span>
			<PopUpButton label="Future usage" value={prefs.future} onChange={(v) => onPrefs({ future: v as FutureUsage })}>
				<option value="same">Same as now</option>
				<option value="none">None</option>
			</PopUpButton>
			<Button size="sm" pressed={prefs.accounts} onClick={() => onPrefs({ accounts: !prefs.accounts })} title="Show each account under its pool">
				Accounts
			</Button>
			<div class="q-range">
				<span class="q-range-text">{windowText(props.window)}</span>
				<IconButton icon="chevronLeft" title="Previous week" onClick={() => props.onShift(props.shift - 1)} />
				<Button size="sm" variant="plain" disabled={props.shift === 0} onClick={() => props.onShift(0)}>
					Today
				</Button>
				<IconButton icon="chevronRight" title="Next week" onClick={() => props.onShift(props.shift + 1)} />
			</div>
		</div>
	);
}
