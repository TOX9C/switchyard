import type { PricingOverride, PricingRates } from "../api/pricing.ts";

// The pricing editor's rows and the one row being edited. Rates are USD per
// 1M tokens; a blank rate is stored as unset.

export const RATE_FIELDS = ["input", "output", "cache_read", "cache_write", "reasoning"] as const;
export type RateField = (typeof RATE_FIELDS)[number];

export const RATE_LABELS: Readonly<Record<RateField, string>> = {
	input: "Input",
	output: "Output",
	cache_read: "Cache read",
	cache_write: "Cache write",
	reasoning: "Reasoning",
};

const API_FIELD: Readonly<Record<RateField, keyof PricingRates>> = {
	input: "input",
	output: "output",
	cache_read: "cacheRead",
	cache_write: "cacheWrite",
	reasoning: "reasoning",
};

export type RateDraft = Readonly<Record<RateField, string>>;

// `isNew` rows carry a model name the user types; existing rows keep theirs.
export type RowEdit = { readonly isNew: boolean; readonly model: string; readonly rates: RateDraft };

export type EditErrors = Partial<Record<RateField | "model", string>>;

export type ParsedEdit = { readonly ok: true; readonly model: string; readonly rates: PricingRates } | { readonly ok: false; readonly errors: EditErrors };

export const BLANK_RATES: RateDraft = { input: "", output: "", cache_read: "", cache_write: "", reasoning: "" };

export function rate(row: PricingOverride, field: RateField): number | null {
	const v = row[field];
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function rawRate(n: number | null): string {
	return n === null ? "" : String(n);
}

export function editOf(row: PricingOverride): RowEdit {
	const rates = Object.fromEntries(RATE_FIELDS.map((f) => [f, rawRate(rate(row, f))])) as Record<RateField, string>;
	return { isNew: false, model: row.model, rates };
}

export function parseEdit(edit: RowEdit, existing: readonly PricingOverride[]): ParsedEdit {
	const errors: EditErrors = {};
	const model = edit.model.trim();
	if (model === "") errors.model = "Enter a model id.";
	else if (edit.isNew && existing.some((r) => r.model === model)) errors.model = "This model already has an override.";

	const rates: PricingRates = {};
	for (const f of RATE_FIELDS) {
		const text = edit.rates[f].trim();
		if (text === "") continue;
		const n = Number(text);
		if (!Number.isFinite(n) || n < 0) errors[f] = `${RATE_LABELS[f]} must be a price of 0 or more.`;
		else rates[API_FIELD[f]] = n;
	}
	if (Object.keys(rates).length === 0 && RATE_FIELDS.every((f) => errors[f] === undefined)) {
		errors.input = "Set at least one rate.";
	}
	return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, model, rates };
}

export function filterOverrides(rows: readonly PricingOverride[], query: string): readonly PricingOverride[] {
	const q = query.trim().toLowerCase();
	return q === "" ? rows : rows.filter((r) => r.model.toLowerCase().includes(q) || r.source.toLowerCase().includes(q));
}

// "$3.00", "$0.075": two decimals at least, more only when the price has them.
export function formatRate(n: number | null): string {
	if (n === null) return "—";
	return `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`;
}
