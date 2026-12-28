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
	testAccount,
	updateAccount,
} from "../api/providers.ts";
import type { AccountView } from "../api/types.ts";
import { Button, Chip, EmptyState, Icon, IconButton, Toggle, toast } from "../components.tsx";
import { formatRelative, formatTimeLeft } from "../format.ts";
import { ConfirmDialog } from "./providers-confirm.tsx";
import { accountMatches, checkAccounts, checkLabel, checkTone } from "./providers-model.ts";

// A provider's accounts as an inset grouped list: switch, name (click to
// rename), credential, bench chips, priority, remove behind a confirm.

const FILTER_AT = 8; // show the filter field from this many accounts

function message(e: unknown): string {
	return e instanceof Error ? e.message : "Request failed";
}

function idShort(id: string): string {
	return id.length > 22 ? `${id.slice(0, 12)}…${id.slice(-6)}` : id;
}

// Keep tests alive when the user collapses Keys or changes provider.
export function useAccountTests(reload: () => Promise<void>) {
	const [pending, setPending] = useState<readonly AccountView[]>([]);
	const [done, setDone] = useState(0);
	const [errors, setErrors] = useState(new Map<string, string>());
	const run = async (accounts: readonly AccountView[]) => {
		setPending(accounts);
		setDone(0);
		setErrors(new Map());
		const failures = await checkAccounts(accounts, testAccount, setDone);
		await reload();
		setErrors(failures);
		setPending([]);
	};
	return { pending, done, errors, run, ids: new Set(pending.map(a => a.id)) };
}

type Tests = ReturnType<typeof useAccountTests>;

export function AccountList(props: { tests: Tests; active: boolean; accounts: readonly AccountView[]; now: number; onChanged: () => void; onAdd: () => void }): JSX.Element {
	const [query, setQuery] = useState("");
	const { pending, done, run } = props.tests;
	const enabled = props.accounts.filter((a) => a.enabled);
	const shown = props.accounts.filter((a) => accountMatches(a, query));
	if (props.accounts.length === 0) {
		return (
			<div class="pv-list pv-list-empty">
				<EmptyState icon="key" title="No accounts yet" action={<Button variant="primary" size="sm" onClick={props.onAdd}>Add account</Button>} />
			</div>
		);
	}
	return (
		<div class="pv-section-body">
			<div class="pv-section-tools">
				<span class="pv-section-sub spacer" role="status">
					{pending.length ? `Testing ${pending[0].provider} · ${done} of ${pending.length} complete` : "Check quota or model list access without sending a prompt."}
				</span>
				<Button size="sm" disabled={!props.active || enabled.length === 0 || pending.length > 0} onClick={() => void run(enabled)}>
					Test all ({enabled.length})
				</Button>
			</div>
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
						<AccountRow tests={props.tests} active={props.active} onAdd={props.onAdd} key={a.id} account={a} now={props.now} onChanged={props.onChanged} />
					))}
				</ul>
			)}
		</div>
	);
}

function AccountRow(props: { tests: Tests; active: boolean; onAdd: () => void; account: AccountView; now: number; onChanged: () => void }): JSX.Element {
	const { account: a, now, onChanged } = props;
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [enabled, setEnabled] = useState<boolean | null>(null); // optimistic switch
	const testing = props.tests.ids.has(a.id);
	const busy = saving || testing;
	const [confirming, setConfirming] = useState(false);
	const title = accountTitle(a);

	const run = async (fn: () => Promise<unknown>, done?: string): Promise<boolean> => {
		setSaving(true);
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
			setSaving(false);
		}
	};

	const toggle = async (on: boolean) => {
		setEnabled(on);
		if (!(await run(() => updateAccount(a.id, { enabled: on })))) setEnabled(null);
	};
	// Drop the optimistic value once the reload brings the stored one.
	useEffect(() => setEnabled(null), [a.enabled]);

	const on = enabled ?? a.enabled;
	const failure = props.tests.errors.get(a.id);
	const issue = failure ?? error;
	const keyTail = accountKeyTail(a);
	const email = accountEmail(a);
	const expires = accountTokenExpiresAt(a);
	const requiresReauth = a.credential.kind === "oauth" && a.credential.requiresReauth === true;
	const modelBenches = a.models.filter((m) => m.until !== null);

	return (
		<li class={on ? "pv-row" : "pv-row off"}>
			<div class="pv-row-main">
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
						{requiresReauth && <span class="pv-bad">sign in through Switchyard</span>}
						{a.lastUsedAt !== null && <span>used {formatRelative(a.lastUsedAt, now)}</span>}
					</div>
				</div>
				<div class="pv-row-chips" role="status">
					{requiresReauth && (
						<span class="pv-bench">
							<Chip tone="bad">Separate sign-in required</Chip>
							<Button size="sm" variant="plain" onClick={props.onAdd}>Sign in</Button>
						</span>
					)}
					{!testing && !failure && a.check && (
						<span class="pv-bench" title={new Date(a.check.at).toLocaleString()}>
							<Chip tone={checkTone(a.check.status)}>{checkLabel(a, a.check.status)} · {now - a.check.at < 1000 ? "just now" : formatRelative(a.check.at, now)}</Chip>
							{a.check.status === "credential" && a.credential.kind === "oauth" &&
								<Button size="sm" variant="plain" onClick={props.onAdd}>Sign in</Button>}
						</span>
					)}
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
				<Button size="sm" disabled={saving || props.tests.pending.length > 0 || !on || !props.active} onClick={() => void props.tests.run([a])}
					title={on && props.active ? `Test ${title} without generating a response` : "Enable the provider and account to test"}>
					{testing ? "Testing…" : "Test"}
				</Button>
				<PriorityField key={a.priority} account={a} disabled={busy} onSave={(n) => void run(() => updateAccount(a.id, { priority: n }), `Priority set to ${n}`)} />
				<IconButton icon="trash" title={`Remove ${title}`} disabled={busy} onClick={() => setConfirming(true)} />
			</div>
			{modelBenches.length > 0 && (
				<ul class="pv-models" aria-label={`Benched models for ${title}`}>
					{modelBenches.map((b) => (
						<li key={b.model} class={b.active ? "" : "dim"}>
							<span class="mono pv-model">{b.model}</span>
							<span class="pv-model-why">
								{b.reason ?? "benched"}
								{b.lastError !== null ? ` · HTTP ${b.lastError.status ?? "?"} · ${b.lastError.summary}` : ""}
							</span>
							<span class="pv-model-left">{b.active ? formatTimeLeft(b.until ?? 0, now) : "expired"}</span>
							<Button size="sm" variant="plain" disabled={busy} onClick={() => void run(() => clearModelBench(a.id, b.model), "Model bench cleared")}>
								Clear
							</Button>
						</li>
					))}
				</ul>
			)}
			{issue && (
				<p class="field-error pv-row-error" role="alert">
					{issue}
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
