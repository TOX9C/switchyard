import { useEffect, useRef, useState } from "preact/hooks";
import type { JSX } from "preact";
import {
	accountEmail,
	accountKeyTail,
	accountTitle,
	accountTokenExpiresAt,
	clearAccountBench,
	clearModelBench,
	deleteAccount,
	syncAccountModels,
	updateAccount,
	updateAccountModel,
} from "../api/providers.ts";
import type { AccountView } from "../api/types.ts";
import { Button, Chip, EmptyState, Icon, IconButton, Toggle, toast } from "../components.tsx";
import { formatRelative, formatTimeLeft } from "../format.ts";
import { ConfirmDialog } from "./providers-confirm.tsx";
import { accountMatches, accountModelRows } from "./providers-model.ts";

// A provider's accounts as an inset grouped list: switch, name (click to
// rename), credential, bench chips, priority, remove behind a confirm.

const FILTER_AT = 8; // show the filter field from this many accounts

function message(e: unknown): string {
	return e instanceof Error ? e.message : "Request failed";
}

function idShort(id: string): string {
	return id.length > 22 ? `${id.slice(0, 12)}…${id.slice(-6)}` : id;
}

export function AccountList(props: { accounts: readonly AccountView[]; now: number; onChanged: () => void; onAdd: () => void }): JSX.Element {
	const [query, setQuery] = useState("");
	const shown = props.accounts.filter((a) => accountMatches(a, query));
	if (props.accounts.length === 0) {
		return (
			<div class="pv-list pv-list-empty">
				<EmptyState icon="key" title="No accounts yet" action={<Button variant="primary" size="sm" onClick={props.onAdd}>Add account</Button>} />
			</div>
		);
	}
	return (
		<div class="pv-accounts">
			{props.accounts.length >= FILTER_AT && (
				<label class="pv-filter">
					<Icon name="filter" size={12} />
					<input
						type="search"
						value={query}
						placeholder={`Filter ${props.accounts.length} accounts`}
						aria-label="Filter accounts"
						onInput={(e) => setQuery((e.target as HTMLInputElement).value)}
					/>
					{query !== "" && <span class="pv-filter-count">{shown.length} shown</span>}
				</label>
			)}
			{shown.length === 0 ? (
				<div class="pv-list pv-list-empty">
					<EmptyState icon="search" title="No accounts match" action={<Button size="sm" onClick={() => setQuery("")}>Clear filter</Button>} />
				</div>
			) : (
				<ul class="pv-list" aria-label="Accounts">
					{shown.map((a) => (
						<AccountRow key={a.id} account={a} now={props.now} onChanged={props.onChanged} />
					))}
				</ul>
			)}
		</div>
	);
}

function AccountRow(props: { account: AccountView; now: number; onChanged: () => void }): JSX.Element {
	const { account: a, now, onChanged } = props;
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [enabled, setEnabled] = useState<boolean | null>(null); // optimistic account switch
	const [modelEnabled, setModelEnabled] = useState<Record<string, boolean>>({});
	const [confirming, setConfirming] = useState(false);
	const title = accountTitle(a);

	const run = async (fn: () => Promise<unknown>, done?: string): Promise<boolean> => {
		setBusy(true);
		setError(null);
		try {
			await fn();
			if (done !== undefined) toast(done);
			onChanged();
			return true;
		} catch (e) {
			setError(message(e));
			toast(`Couldn't update ${title}`, "bad");
			return false;
		} finally {
			setBusy(false);
		}
	};

	const toggle = async (on: boolean) => {
		setEnabled(on);
		if (!(await run(() => updateAccount(a.id, { enabled: on })))) setEnabled(null);
	};
	const toggleModel = async (model: string, on: boolean) => {
		setModelEnabled((current) => ({ ...current, [model]: on }));
		if (!(await run(() => updateAccountModel(a.id, model, on)))) {
			setModelEnabled((current) => {
				const next = { ...current };
				delete next[model];
				return next;
			});
		}
	};
	// Drop optimistic values once the reload brings the stored ones.
	useEffect(() => setEnabled(null), [a.enabled]);
	useEffect(() => setModelEnabled({}), [a.availableModels]);

	const on = enabled ?? a.enabled;
	const keyTail = accountKeyTail(a);
	const email = accountEmail(a);
	const expires = accountTokenExpiresAt(a);
	const modelRows = accountModelRows(a);
	const enabledModels = a.availableModels.filter((model) => model.enabled).length;

	return (
		<li class={`${on ? "pv-row" : "pv-row off"}${open ? " open" : ""}`}>
			<div class="pv-row-main">
				<button
					type="button"
					class="pv-disclosure"
					aria-label={`${open ? "Collapse" : "Expand"} ${title}`}
					aria-expanded={open}
					onClick={() => setOpen((value) => !value)}
				>
					<Icon name="chevronRight" size={13} />
				</button>
				<Toggle on={on} label={`Use ${title}`} disabled={busy} onChange={(v) => void toggle(v)} />
				<div class="pv-row-id">
					<RenameField account={a} disabled={busy} onSave={(label) => run(() => updateAccount(a.id, { label }), "Renamed")} />
					<div class="pv-row-meta">
						{keyTail !== null && <span class="mono">{keyTail}</span>}
						{email !== null && <span>{email}</span>}
						{a.label !== "" && <span class="mono" title={a.id}>{idShort(a.id)}</span>}
						{expires !== null && (
							<span class={expires > now ? "" : "pv-bad"}>{expires > now ? `token ${formatTimeLeft(expires, now)}` : "token expired"}</span>
						)}
						{a.availableModels.length > 0 && <span>{enabledModels} of {a.availableModels.length} models on</span>}
						{a.lastUsedAt !== null && <span>used {formatRelative(a.lastUsedAt, now)}</span>}
					</div>
				</div>
				<div class="pv-row-chips">
					{a.bench !== null && (
						<BenchChip
							active={a.bench.active}
							label={`Benched${a.bench.reason !== null ? ` · ${a.bench.reason}` : ""}`}
							left={a.bench.active ? formatTimeLeft(a.bench.until, now) : "expired"}
							disabled={busy}
							onClear={() => void run(() => clearAccountBench(a.id), "Bench cleared")}
						/>
					)}
				</div>
			</div>
			{open && (
				<div class="pv-row-detail">
					<div class="pv-row-actions">
						<PriorityField key={a.priority} account={a} disabled={busy} onSave={(n) => void run(() => updateAccount(a.id, { priority: n }), `Priority set to ${n}`)} />
						<IconButton icon="trash" title={`Remove ${title}`} disabled={busy} onClick={() => setConfirming(true)} />
					</div>
					<div class="pv-models-h">
						<div class="pv-models-title">
							<h4>Models</h4>
							<span>{a.availableModels.length === 0 ? "Sync to discover what this account can serve." : `${enabledModels} of ${a.availableModels.length} enabled for routing`}</span>
						</div>
						<Button size="sm" disabled={busy} onClick={() => void run(() => syncAccountModels(a.id), "Models synced")}>
							<Icon name="refresh" size={12} /> Sync models
						</Button>
					</div>
					{modelRows.length > 0 ? (
						<ul class="pv-models" aria-label={`Models for ${title}`}>
							{modelRows.map((row) => {
								const modelOn = modelEnabled[row.model] ?? row.enabled;
								return (
									<li key={row.model} class={`${modelOn ? "" : "dim"}${row.bench?.active === true ? " bench" : ""}`}>
										<Toggle
											on={modelOn}
											label={`Use ${row.model} with ${title}`}
											disabled={busy || !row.synced}
											onChange={(value) => void toggleModel(row.model, value)}
										/>
										<span class="mono pv-model" title={row.model}>{row.model}</span>
										<span class="pv-model-why">
											{row.bench !== null ? (
												<>
													{row.bench.reason ?? "benched"}
													{row.bench.lastError !== null ? ` · HTTP ${row.bench.lastError.status ?? "?"} · ${row.bench.lastError.summary}` : ""}
												</>
											) : !row.synced ? "Not in latest sync" : modelOn ? "Available" : "Off for this account"}
										</span>
										{row.bench !== null && <span class="pv-model-left">{row.bench.active ? formatTimeLeft(row.bench.until ?? 0, now) : "expired"}</span>}
										{row.bench !== null && (
											<Button size="sm" variant="plain" disabled={busy} onClick={() => void run(() => clearModelBench(a.id, row.model), "Model bench cleared")}>
												Clear
											</Button>
										)}
									</li>
								);
							})}
						</ul>
					) : (
						<p class="pv-models-empty">No models synced yet.</p>
					)}
				</div>
			)}
			{error !== null && (
				<p class="field-error pv-row-error" role="alert">
					{error}
				</p>
			)}
			{confirming && (
				<ConfirmDialog
					title={`Remove ${title}?`}
					message="Switchyard stops routing to this account and forgets its credential. You can add it again later."
					confirm="Remove"
					onCancel={() => setConfirming(false)}
					onConfirm={async () => {
						await deleteAccount(a.id);
						setConfirming(false);
						toast(`Removed ${title}`);
						onChanged();
					}}
				/>
			)}
		</li>
	);
}

function BenchChip(props: { active: boolean; label: string; left: string; disabled: boolean; onClear: () => void }): JSX.Element {
	return (
		<span class="pv-bench">
			<Chip tone={props.active ? "warn" : "dim"}>
				{props.label} · {props.left}
			</Chip>
			<Button size="sm" variant="plain" disabled={props.disabled} onClick={props.onClear}>Clear</Button>
		</span>
	);
}

// The name is a button; clicking it swaps in a field. Return or blur saves,
// Esc cancels, and so does an empty name (the server requires one).
function RenameField(props: { account: AccountView; disabled: boolean; onSave: (label: string) => Promise<boolean> }): JSX.Element {
	const [editing, setEditing] = useState(false);
	const [value, setValue] = useState(props.account.label);
	const cancelled = useRef(false);
	const title = accountTitle(props.account);

	const commit = async () => {
		const next = value.trim();
		if (cancelled.current || next === "" || next === props.account.label) {
			cancelled.current = false;
			setValue(props.account.label);
			setEditing(false);
			return;
		}
		if (await props.onSave(next)) setEditing(false);
	};

	if (!editing) {
		return (
			<button
				type="button"
				class="pv-name"
				title="Rename"
				disabled={props.disabled}
				onClick={() => {
					cancelled.current = false;
					setValue(props.account.label);
					setEditing(true);
				}}
			>
				<span class="pv-name-text">{title}</span>
				<svg class="pv-name-pen" width="11" height="11" viewBox="0 0 24 24" aria-hidden="true">
					<path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" />
				</svg>
			</button>
		);
	}
	return (
		<input
			class="input pv-name-input"
			value={value}
			autoFocus
			disabled={props.disabled}
			aria-label={`Rename ${title}`}
			placeholder={props.account.id}
			onInput={(e) => setValue((e.target as HTMLInputElement).value)}
			onBlur={() => void commit()}
			onKeyDown={(e) => {
				if (e.key === "Enter") (e.target as HTMLInputElement).blur();
				if (e.key === "Escape") {
					e.stopPropagation();
					cancelled.current = true;
					setValue(props.account.label);
					setEditing(false);
				}
			}}
		/>
	);
}

function PriorityField(props: { account: AccountView; disabled: boolean; onSave: (n: number) => void }): JSX.Element {
	const [value, setValue] = useState(String(props.account.priority));
	const save = () => {
		const n = Number(value);
		if (!Number.isInteger(n) || n === props.account.priority) {
			setValue(String(props.account.priority));
			return;
		}
		props.onSave(n);
	};
	return (
		<label class="pv-pri" title="Priority: lower numbers are tried first">
			<span class="pv-pri-label">Priority</span>
			<input
				class="input"
				type="number"
				inputMode="numeric"
				value={value}
				disabled={props.disabled}
				aria-label={`Priority for ${accountTitle(props.account)}`}
				onInput={(e) => setValue((e.target as HTMLInputElement).value)}
				onBlur={save}
				onKeyDown={(e) => {
					if (e.key === "Enter") (e.target as HTMLInputElement).blur();
				}}
			/>
		</label>
	);
}
