import { useCallback, useEffect, useMemo, useState } from "preact/hooks";
import type { JSX } from "preact";
import { getPricing, putPricing, refreshPricing, type PricingOverride, type PricingResponse } from "../api/pricing.ts";
import { Button, Chip, EmptyState, Icon, SearchField, Skeleton, toast } from "../components.tsx";
import { formatDateTime, UNKNOWN } from "../format.ts";
import {
	BLANK_RATES,
	editOf,
	filterOverrides,
	formatRate,
	parseEdit,
	rate,
	RATE_FIELDS,
	RATE_LABELS,
	type EditErrors,
	type RowEdit,
} from "./settings-pricing-model.ts";
import { Banner, Group } from "./settings-rows.tsx";

// Price overrides, USD per 1M tokens. One row edits at a time, in place.
// There is no delete route, so only an unsaved new row can be removed.

function errorText(e: unknown, fallback: string): string {
	return e instanceof Error && e.message !== "" ? e.message : fallback;
}

function snapshotLine(data: PricingResponse): string {
	const { source, fetchedAt, models } = data.snapshot;
	const host = source.startsWith("http") ? new URL(source).host : source || "bundled";
	const day = new Date(fetchedAt);
	const when = Number.isNaN(day.getTime()) ? "" : ` from ${day.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" })}`;
	return `USD per 1M tokens. Unlisted models use the ${host} snapshot${when} (${models} models).`;
}

function EditRow(props: {
	edit: RowEdit;
	errors: EditErrors;
	saving: boolean;
	onChange: (edit: RowEdit) => void;
	onSave: () => void;
	onCancel: () => void;
}): JSX.Element {
	const { edit } = props;
	const keys = (e: KeyboardEvent) => {
		if (e.key === "Enter") {
			e.preventDefault();
			props.onSave();
		} else if (e.key === "Escape") {
			e.stopPropagation();
			props.onCancel();
		}
	};
	return (
		<tr class="price-row editing">
			<td>
				{edit.isNew ? (
					<input
						class={`pcell-input mono model${props.errors.model !== undefined ? " invalid" : ""}`}
						placeholder="model-id"
						aria-label="Model id"
						aria-invalid={props.errors.model !== undefined}
						autoFocus
						spellcheck={false}
						value={edit.model}
						onInput={(e) => props.onChange({ ...edit, model: (e.target as HTMLInputElement).value })}
						onKeyDown={keys}
					/>
				) : (
					<span class="mono pmodel" title={edit.model}>
						{edit.model}
					</span>
				)}
			</td>
			{RATE_FIELDS.map((f, i) => (
				<td key={f} class="num">
					<input
						class={`pcell-input num${props.errors[f] !== undefined ? " invalid" : ""}`}
						inputMode="decimal"
						placeholder="—"
						aria-label={`${RATE_LABELS[f]} rate`}
						aria-invalid={props.errors[f] !== undefined}
						autoFocus={!edit.isNew && i === 0}
						value={edit.rates[f]}
						onInput={(e) => props.onChange({ ...edit, rates: { ...edit.rates, [f]: (e.target as HTMLInputElement).value } })}
						onKeyDown={keys}
					/>
				</td>
			))}
			<td colSpan={2}>
				<span class="price-actions">
					<Button variant="plain" size="sm" disabled={props.saving} onClick={props.onCancel}>
						{edit.isNew ? "Remove" : "Cancel"}
					</Button>
					<Button variant="primary" size="sm" disabled={props.saving} onClick={props.onSave}>
						{props.saving ? "Saving…" : "Save"}
					</Button>
				</span>
			</td>
		</tr>
	);
}

function ViewRow(props: { row: PricingOverride; onEdit: () => void }): JSX.Element {
	const { row } = props;
	return (
		<tr class="price-row">
			<td>
				<span class="mono pmodel" title={row.model}>
					{row.model}
				</span>
			</td>
			{RATE_FIELDS.map((f) => (
				<td key={f} class={`num${rate(row, f) === null ? " dim" : ""}`}>
					{formatRate(rate(row, f))}
				</td>
			))}
			<td>
				<Chip tone={row.source === "manual" ? "live" : "dim"}>{row.source}</Chip>
			</td>
			<td class="num">
				<span class="dim">{row.updated_at > 0 ? formatDateTime(row.updated_at) : UNKNOWN}</span>
				<span class="price-edit">
					<Button variant="plain" size="sm" onClick={props.onEdit}>
						Edit
					</Button>
				</span>
			</td>
		</tr>
	);
}

export function PricingGroup(): JSX.Element {
	const [data, setData] = useState<PricingResponse | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [query, setQuery] = useState("");
	const [edit, setEdit] = useState<RowEdit | null>(null);
	const [errors, setErrors] = useState<EditErrors>({});
	const [saveError, setSaveError] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);
	const [refreshing, setRefreshing] = useState(false);
	const [refreshNote, setRefreshNote] = useState<string | null>(null);

	const load = useCallback(() => {
		setLoadError(null);
		getPricing()
			.then(setData)
			.catch((e: unknown) => setLoadError(errorText(e, "Couldn't load pricing.")));
	}, []);
	useEffect(load, [load]);

	const overrides = data?.overrides ?? [];
	const rows = useMemo(() => filterOverrides(overrides, query), [overrides, query]);

	const begin = (next: RowEdit | null) => {
		setEdit(next);
		setErrors({});
		setSaveError(null);
	};

	const change = (next: RowEdit) => {
		setEdit(next);
		// After a failed save, re-check on every keystroke so errors clear as they are fixed.
		if (Object.keys(errors).length > 0) {
			const parsed = parseEdit(next, overrides);
			setErrors(parsed.ok ? {} : parsed.errors);
		}
	};

	const save = async () => {
		if (edit === null) return;
		const parsed = parseEdit(edit, overrides);
		if (!parsed.ok) {
			setErrors(parsed.errors);
			return;
		}
		setSaving(true);
		setSaveError(null);
		try {
			await putPricing(parsed.model, parsed.rates);
			begin(null);
			toast(`Saved price for ${parsed.model}`);
			load();
		} catch (e) {
			setSaveError(errorText(e, "the server refused the change"));
		} finally {
			setSaving(false);
		}
	};

	const refresh = async () => {
		setRefreshing(true);
		try {
			const res = await refreshPricing();
			setRefreshNote(`Priced ${res.priced} of ${res.checked} models in use. ${res.unpriced} unpriced, ${res.keptManual} manual overrides kept.`);
			toast("Prices refreshed");
			load();
		} catch (e) {
			toast(`Couldn't refresh prices: ${errorText(e, "request failed")}`, "bad");
		} finally {
			setRefreshing(false);
		}
	};

	const newRow = edit?.isNew === true ? edit : null;
	const showTable = rows.length > 0 || newRow !== null;
	const errorLine =
		saveError !== null ? `Couldn't save: ${saveError}` : (Object.values(errors).find((m) => m !== undefined) ?? null);

	const editor = (e: RowEdit) => (
		<EditRow key={e.isNew ? "new" : e.model} edit={e} errors={errors} saving={saving} onChange={change} onSave={() => void save()} onCancel={() => begin(null)} />
	);

	return (
		<Group
			title="Pricing"
			right={
				<Button size="sm" disabled={refreshing || data === null} onClick={() => void refresh()}>
					<Icon name="refresh" size={13} /> {refreshing ? "Refreshing…" : "Refresh prices"}
				</Button>
			}
			foot={data !== null ? (refreshNote ?? "Manual overrides win over the snapshot, and Refresh never changes them.") : undefined}
		>
			{loadError !== null && <Banner message={`Couldn't load pricing: ${loadError}`} onRetry={load} />}
			{data === null && loadError === null && (
				<div class="pricing-loading">
					<Skeleton rows={4} height={18} />
				</div>
			)}
			{data !== null && (
				<>
					<div class="pricing-bar">
						<p class="pricing-meta">{snapshotLine(data)}</p>
						{overrides.length > 0 && <SearchField value={query} onInput={setQuery} placeholder="Filter models" />}
						{overrides.length > 0 && (
							<Button size="sm" disabled={newRow !== null} onClick={() => begin({ isNew: true, model: query.trim(), rates: BLANK_RATES })}>
								<Icon name="plus" size={13} /> Add model
							</Button>
						)}
					</div>
					{showTable ? (
						<div class="ptable-wrap">
							<table class="tbl ptable">
								<thead>
									<tr>
										<th>Model</th>
										{RATE_FIELDS.map((f) => (
											<th key={f} class="num">
												{RATE_LABELS[f]}
											</th>
										))}
										<th>Source</th>
										<th class="num">Updated</th>
									</tr>
								</thead>
								<tbody>
									{newRow !== null && editor(newRow)}
									{rows.map((row) =>
										edit !== null && !edit.isNew && edit.model === row.model ? editor(edit) : <ViewRow key={row.model} row={row} onEdit={() => begin(editOf(row))} />,
									)}
								</tbody>
							</table>
						</div>
					) : overrides.length > 0 ? (
						<EmptyState icon="search" title={`No overrides match “${query.trim()}”`} action={<Button size="sm" variant="plain" onClick={() => setQuery("")}>Clear filter</Button>} />
					) : (
						<EmptyState
							icon="inbox"
							title="No price overrides"
							sub="Every model is priced from the snapshot."
							action={
								<Button size="sm" variant="primary" onClick={() => begin({ isNew: true, model: "", rates: BLANK_RATES })}>
									Add model
								</Button>
							}
						/>
					)}
					{edit !== null && (
						<p class={`pricing-hint${errorLine !== null ? " bad" : ""}`} role={errorLine !== null ? "alert" : undefined}>
							{errorLine ?? "Leave a rate blank to store it as unset. Enter saves, Esc cancels."}
						</p>
					)}
				</>
			)}
		</Group>
	);
}
