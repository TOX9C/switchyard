import { useEffect, useState } from "preact/hooks";
import type { JSX } from "preact";
import { api, get, post } from "../api/http.ts";
import { Button, Card, CardHeader, Icon } from "../components.tsx";
import { formatDateTime, UNKNOWN } from "../format.ts";

type PricingOverride = {
	model: string;
	input: number | null;
	cache_read: number | null;
	cache_write: number | null;
	output: number | null;
	reasoning: number | null;
	source: string;
	updated_at: number;
};

type PricingResponse = {
	snapshot: { source: string; fetchedAt: string; models: number };
	overrides: PricingOverride[];
};

const RATE_FIELDS = ["input", "cache_read", "cache_write", "output", "reasoning"] as const;
type RateField = (typeof RATE_FIELDS)[number];
const RATE_LABELS: Record<RateField, string> = {
	input: "Input",
	cache_read: "Cache read",
	cache_write: "Cache write",
	output: "Output",
	reasoning: "Reasoning",
};

function rateOrNull(row: PricingOverride, field: RateField): number | null {
	const v = row[field];
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function PricingCard(): JSX.Element {
	const [data, setData] = useState<PricingResponse | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [note, setNote] = useState<string | null>(null);
	const [refreshing, setRefreshing] = useState(false);
	const [editing, setEditing] = useState<string | null>(null);
	const [draft, setDraft] = useState<Record<RateField, string>>({
		input: "", cache_read: "", cache_write: "", output: "", reasoning: "",
	});
	const [saving, setSaving] = useState(false);
	const [rowError, setRowError] = useState<string | null>(null);

	const load = () => {
		get<PricingResponse>("/api/pricing")
			.then(setData)
			.catch((e) => setError(e instanceof Error ? e.message : "failed to load pricing"));
	};

	useEffect(load, []);

	const onRefresh = async () => {
		setRefreshing(true);
		setNote(null);
		try {
			const res = await post<{ priced: number; unpriced: number; keptManual: number; checked: number }>("/api/pricing/refresh", {});
			setNote(`Priced ${res.priced} of ${res.checked} models in use · ${res.unpriced} unpriced · ${res.keptManual} manual overrides kept.`);
			load();
		} catch (e) {
			setNote(e instanceof Error ? e.message : "refresh failed");
		} finally {
			setRefreshing(false);
		}
	};

	const startEdit = (row: PricingOverride) => {
		setEditing(row.model);
		setRowError(null);
		const next = {} as Record<RateField, string>;
		for (const f of RATE_FIELDS) {
			const v = rateOrNull(row, f);
			next[f] = v === null ? "" : String(v);
		}
		setDraft(next);
	};

	const saveEdit = async (model: string) => {
		const body: Record<string, number> = {};
		for (const f of RATE_FIELDS) {
			const raw = draft[f].trim();
			if (raw === "") continue;
			const n = Number(raw);
			if (!Number.isFinite(n) || n < 0) {
				setRowError(`${RATE_LABELS[f]} must be a non-negative number`);
				return;
			}
			body[f] = n;
		}
		if (Object.keys(body).length === 0) {
			setRowError("set at least one rate");
			return;
		}
		setSaving(true);
		setRowError(null);
		try {
			await api(`/api/pricing/${encodeURIComponent(model)}`, { method: "PUT", body });
			setEditing(null);
			load();
		} catch (e) {
			setRowError(e instanceof Error ? e.message : "save failed");
		} finally {
			setSaving(false);
		}
	};

	return (
		<Card>
			<CardHeader
				title="Pricing"
				sub={
					data === null
						? "USD per 1M tokens"
						: `USD per 1M tokens · snapshot ${data.snapshot.source || "bundled"}${data.snapshot.fetchedAt !== "" ? ` · fetched ${formatDateTime(Date.parse(data.snapshot.fetchedAt))}` : ""} · ${data.snapshot.models} models`
				}
				right={
					<Button size="sm" onClick={() => void onRefresh()} disabled={refreshing}>
						<Icon name="refresh" size={13} /> {refreshing ? "Refreshing…" : "Refresh prices"}
					</Button>
				}
			/>
			{error !== null && <div class="note"><Icon name="alert" size={14} /> {error}</div>}
			{note !== null && <div class="note"><Icon name="check" size={14} /> {note}</div>}
			{data !== null && data.overrides.length === 0 && (
				<div class="dim" style={{ fontSize: "12.5px" }}>No overrides — costs use the bundled price snapshot.</div>
			)}
			{data !== null && data.overrides.length > 0 && (
				<div class="tbl-wrap">
					<table class="tbl">
						<thead>
							<tr>
								<th>Model</th>
								{RATE_FIELDS.map((f) => <th key={f} class="num">{RATE_LABELS[f]}</th>)}
								<th>Source</th>
								<th>Updated</th>
								<th />
							</tr>
						</thead>
						<tbody>
							{data.overrides.map((row) => (
								<tr key={row.model}>
									<td class="mono truncate" title={row.model} style={{ maxWidth: 220 }}>{row.model}</td>
									{RATE_FIELDS.map((f) => (
										<td key={f} class="num mono">
											{editing === row.model ? (
												<input
													class="input pricing-input"
													type="number"
													min="0"
													step="any"
													value={draft[f]}
													onInput={(e) => setDraft((d) => ({ ...d, [f]: (e.target as HTMLInputElement).value }))}
												/>
											) : (
												rateOrNull(row, f) ?? UNKNOWN
											)}
										</td>
									))}
									<td><span class="chip">{row.source}</span></td>
									<td class="dim">{row.updated_at > 0 ? formatDateTime(row.updated_at) : UNKNOWN}</td>
									<td>
										{editing === row.model ? (
											<span style={{ display: "inline-flex", gap: 6 }}>
												<Button size="sm" variant="primary" disabled={saving} onClick={() => void saveEdit(row.model)}>
													{saving ? "…" : "Save"}
												</Button>
												<Button size="sm" disabled={saving} onClick={() => setEditing(null)}>Cancel</Button>
											</span>
										) : (
											<Button size="sm" onClick={() => startEdit(row)}>Edit</Button>
										)}
									</td>
								</tr>
							))}
						</tbody>
					</table>
				</div>
			)}
			{rowError !== null && <div class="field-error" style={{ marginTop: 8 }}>{rowError}</div>}
			{data !== null && editing !== null && (
				<p class="dim" style={{ fontSize: "11.5px", margin: "8px 0 0" }}>
					Empty fields are cleared; a manual override is never touched by Refresh.
				</p>
			)}
		</Card>
	);
}
