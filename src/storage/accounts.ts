import type { DatabaseSync } from "node:sqlite";
import { accountId, modelId, providerId, type ModelId } from "../domain/ids.ts";
import { ACCOUNT_REASONS, MODEL_REASONS, createAccountState, createModelState, type AccountReason, type AccountState, type ModelReason, type ModelState } from "../domain/state.ts";
import { sealedSecret, type Account } from "../domain/account.ts";
import { withTransaction } from "./db.ts";
import { booleanValue, nullableNumberValue, nullableStringValue, numberValue, stringValue } from "./rows.ts";

type Row = Record<string, unknown>;

function accountFromRow(row: Row): Account {
	return {
		id: accountId(stringValue(row.id, "id")),
		provider: accountFromRowProvider(row),
		label: stringValue(row.label, "label"),
		priority: numberValue(row.priority, "priority"),
		enabled: booleanValue(row.enabled, "enabled"),
		secret: sealedSecret(stringValue(row.secret_sealed, "secret_sealed")),
	};
}

function accountFromRowProvider(row: Row): Account["provider"] {
	return providerId(stringValue(row.provider_id, "provider_id"));
}

function accountReason(value: string | null): AccountReason | null {
	if (value === null) return null;
	if (ACCOUNT_REASONS.has(value)) return value as AccountReason;
	throw new Error("invalid account reason in storage");
}

function modelReason(value: string | null): ModelReason | null {
	if (value === null) return null;
	if (MODEL_REASONS.has(value)) return value as ModelReason;
	throw new Error("invalid model reason in storage");
}

function modelStateFromRow(row: Row): ModelState {
	const status = nullableNumberValue(row.last_error_status, "last_error_status");
	const summary = nullableStringValue(row.last_error_summary, "last_error_summary");
	return createModelState({
		retryAfter: nullableNumberValue(row.retry_after, "retry_after"),
		backoffLevel: numberValue(row.backoff_level, "backoff_level"),
		reason: modelReason(nullableStringValue(row.reason, "reason")),
		lastError: status === null && summary === null
			? null
			: { status, summary: summary ?? "" },
	});
}

export function getAccount(db: DatabaseSync, id: string): Account | null {
	const row = db.prepare("SELECT * FROM accounts WHERE id = ?").get(accountId(id)) as Row | undefined;
	return row === undefined ? null : accountFromRow(row);
}

export function listAccountsByProvider(db: DatabaseSync, provider: string): Account[] {
	const providerKey = providerId(provider);
	const rows = db.prepare(`
		SELECT * FROM accounts
		WHERE provider_id = ?
		ORDER BY priority ASC, id ASC
	`).all(providerKey) as Row[];
	return rows.map(accountFromRow);
}

export function firstEnabledAccount(db: DatabaseSync, provider: string): Account | null {
	const row = db.prepare(`
		SELECT * FROM accounts WHERE provider_id = ? AND enabled = 1
		ORDER BY priority ASC, id ASC LIMIT 1
	`).get(providerId(provider)) as Row | undefined;
	return row === undefined ? null : accountFromRow(row);
}

// Dashboard snapshots need every model, including accounts with no state.
// Group the ordered join once instead of loading two state queries per row.
export function listAccountsWithState(db: DatabaseSync, provider?: string): { account: Account; state: AccountState }[] {
	const rows = db.prepare(`
		SELECT a.*, s.account_retry_after, s.account_reason,
		       m.model, m.retry_after, m.backoff_level, m.reason, m.last_error_status, m.last_error_summary
		FROM accounts a
		LEFT JOIN account_state s ON s.account_id = a.id
		LEFT JOIN account_model_state m ON m.account_id = a.id
		${provider === undefined ? "" : "WHERE a.provider_id = ?"}
		ORDER BY a.provider_id, a.priority, a.id, m.model
	`).iterate(...(provider === undefined ? [] : [providerId(provider)]));
	const groups = new Map<string, { account: Account; state: AccountState & { models: Map<ModelId, ModelState> } }>();
	for (const row of rows) {
		const id = stringValue(row.id, "id");
		let group = groups.get(id);
		if (group === undefined) {
			const models = new Map<ModelId, ModelState>();
			const state = {
				accountRetryAfter: nullableNumberValue(row.account_retry_after, "account_retry_after"),
				accountReason: accountReason(nullableStringValue(row.account_reason, "account_reason")),
				models,
			};
			group = { account: accountFromRow(row), state };
			groups.set(id, group);
		}
		if (row.model !== null) group.state.models.set(modelId(stringValue(row.model, "model")), modelStateFromRow(row));
	}
	return [...groups.values()];
}

export function listRoutingAccounts(db: DatabaseSync, provider: string, model: ModelId): { account: Account; state: AccountState }[] {
	const rows = db.prepare(`
		SELECT a.*, s.account_retry_after, s.account_reason,
		       m.model, m.retry_after, m.backoff_level, m.reason, m.last_error_status, m.last_error_summary
		FROM accounts a
		LEFT JOIN account_state s ON s.account_id = a.id
		LEFT JOIN account_model_state m ON m.account_id = a.id AND m.model = ?
		WHERE a.provider_id = ?
		ORDER BY a.priority ASC, a.id ASC
	`).all(model, providerId(provider)) as Row[];
	return rows.map((row) => ({
		account: accountFromRow(row),
		state: createAccountState({
			accountRetryAfter: nullableNumberValue(row.account_retry_after, "account_retry_after"),
			accountReason: accountReason(nullableStringValue(row.account_reason, "account_reason")),
			models: row.model === null ? undefined : [[model, modelStateFromRow(row)]],
		}),
	}));
}

export function upsertAccount(db: DatabaseSync, account: Account, now: number = Date.now()): Account {
	db.prepare(`
		INSERT INTO accounts (id, provider_id, label, priority, enabled, secret_sealed, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			provider_id = excluded.provider_id,
			label = excluded.label,
			priority = excluded.priority,
			enabled = excluded.enabled,
			secret_sealed = excluded.secret_sealed,
			updated_at = excluded.updated_at
	`).run(
		account.id,
		account.provider,
		account.label,
		account.priority,
		account.enabled ? 1 : 0,
		account.secret,
		now,
		now,
	);
	const stored = getAccount(db, account.id);
	if (stored === null) throw new Error("account upsert failed");
	return stored;
}

export type AccountMetadataPatch = Partial<Pick<Account, "label" | "priority" | "enabled">>;

// Metadata edits must not serialize a caller's snapshot of the sealed
// credential back over a newer refresh or sign-in.
export function updateAccountMetadata(
	db: DatabaseSync,
	id: string,
	patch: AccountMetadataPatch,
	now: number = Date.now(),
): Account | null {
	const assignments = ["updated_at = ?"];
	const values: Array<string | number> = [now];
	if (patch.label !== undefined) {
		assignments.push("label = ?");
		values.push(patch.label);
	}
	if (patch.priority !== undefined) {
		assignments.push("priority = ?");
		values.push(patch.priority);
	}
	if (patch.enabled !== undefined) {
		assignments.push("enabled = ?");
		values.push(patch.enabled ? 1 : 0);
	}
	values.push(accountId(id));
	const result = db.prepare(`UPDATE accounts SET ${assignments.join(", ")} WHERE id = ?`).run(...values);
	return Number(result.changes) === 0 ? null : getAccount(db, id);
}

export function deleteAccount(db: DatabaseSync, id: string): boolean {
	const result = db.prepare("DELETE FROM accounts WHERE id = ?").run(accountId(id));
	return Number(result.changes) > 0;
}

// A new OAuth credential supersedes an old 401, but not a payment or model limit.
export function clearUnauthorizedState(db: DatabaseSync, id: Account["id"]): void {
	db.prepare("DELETE FROM account_state WHERE account_id = ? AND account_reason = 'unauthorized'").run(id);
}

export function clearAllAccountStates(db: DatabaseSync): void {
	withTransaction(db, () => {
		db.prepare("DELETE FROM account_model_state").run();
		db.prepare("DELETE FROM account_state").run();
	});
}

export function saveAccountState(
	db: DatabaseSync,
	id: string,
	state: AccountState,
	now: number = Date.now(),
	expectedRoute?: { provider: Account["provider"]; revision: string | null },
): boolean {
	const accountKey = accountId(id);
	return withTransaction(db, () => {
		if (expectedRoute !== undefined && db.prepare(`
			SELECT 1 FROM accounts a JOIN providers p ON p.id = a.provider_id
			WHERE a.id = ? AND p.id = ? AND p.config_revision = ?
		`).get(accountKey, expectedRoute.provider, expectedRoute.revision) === undefined) return false;
		db.prepare(`
			INSERT INTO account_state (account_id, account_retry_after, account_reason, updated_at)
			VALUES (?, ?, ?, ?)
			ON CONFLICT(account_id) DO UPDATE SET
				account_retry_after = excluded.account_retry_after,
				account_reason = excluded.account_reason,
				updated_at = excluded.updated_at
		`).run(accountKey, state.accountRetryAfter, state.accountReason, now);
		db.prepare("DELETE FROM account_model_state WHERE account_id = ?").run(accountKey);
		const insert = db.prepare(`
			INSERT INTO account_model_state (
				account_id, model, retry_after, backoff_level, reason,
				last_error_status, last_error_summary, updated_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		`);
		for (const [model, modelState] of state.models) {
			insert.run(
				accountKey,
				model,
				modelState.retryAfter,
				modelState.backoffLevel,
				modelState.reason,
				modelState.lastError?.status ?? null,
				modelState.lastError?.summary ?? null,
				now,
			);
		}
		return true;
	});
}

export function loadAccountState(db: DatabaseSync, id: string): AccountState {
	const accountKey = accountId(id);
	const stateRow = db.prepare(`
		SELECT account_retry_after, account_reason
		FROM account_state
		WHERE account_id = ?
	`).get(accountKey) as Row | undefined;
	const modelRows = db.prepare(`
		SELECT model, retry_after, backoff_level, reason, last_error_status, last_error_summary
		FROM account_model_state
		WHERE account_id = ?
		ORDER BY model
	`).all(accountKey) as Row[];
	if (stateRow === undefined && modelRows.length === 0) return createAccountState();
	const models = new Map<ModelId, ModelState>();
	for (const row of modelRows) {
		const model = modelId(stringValue(row.model, "model"));
		models.set(model, modelStateFromRow(row));
	}
	return createAccountState({
		accountRetryAfter: stateRow === undefined ? null : nullableNumberValue(stateRow.account_retry_after, "account_retry_after"),
		accountReason: stateRow === undefined ? null : accountReason(nullableStringValue(stateRow.account_reason, "account_reason")),
		models,
	});
}
