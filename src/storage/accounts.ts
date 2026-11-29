import type { DatabaseSync } from "node:sqlite";
import { accountId, modelId, providerId, type AccountId, type ModelId } from "../domain/ids.ts";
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

export function deleteAccount(db: DatabaseSync, id: string): boolean {
	const result = db.prepare("DELETE FROM accounts WHERE id = ?").run(accountId(id));
	return Number(result.changes) > 0;
}

export type AccountModel = {
	model: ModelId;
	enabled: boolean;
};

export function listAccountModels(db: DatabaseSync, id: string): AccountModel[] {
	const rows = db.prepare(`
		SELECT model, enabled FROM account_models
		WHERE account_id = ?
		ORDER BY model
	`).all(accountId(id)) as Row[];
	return rows.map((row) => ({
		model: modelId(stringValue(row.model, "model")),
		enabled: booleanValue(row.enabled, "enabled"),
	}));
}

export function syncAccountModels(db: DatabaseSync, id: string, models: readonly ModelId[], now: number = Date.now()): AccountModel[] {
	const accountKey = accountId(id);
	withTransaction(db, () => {
		const enabled = new Map(listAccountModels(db, accountKey).map((entry) => [entry.model, entry.enabled]));
		db.prepare("DELETE FROM account_models WHERE account_id = ?").run(accountKey);
		const insert = db.prepare("INSERT INTO account_models (account_id, model, enabled, updated_at) VALUES (?, ?, ?, ?)");
		const unique = [...new Set(models)].sort((a, b) => a.localeCompare(b));
		for (const model of unique) insert.run(accountKey, model, enabled.get(model) === false ? 0 : 1, now);
	});
	return listAccountModels(db, accountKey);
}

export function setAccountModelEnabled(db: DatabaseSync, id: string, model: ModelId, enabled: boolean, now: number = Date.now()): boolean {
	const result = db.prepare(`
		UPDATE account_models SET enabled = ?, updated_at = ?
		WHERE account_id = ? AND model = ?
	`).run(enabled ? 1 : 0, now, accountId(id), modelId(model));
	return Number(result.changes) > 0;
}

export function disabledAccountIdsForModel(db: DatabaseSync, provider: string, model: ModelId): ReadonlySet<AccountId> {
	const rows = db.prepare(`
		SELECT am.account_id
		FROM account_models am
		JOIN accounts a ON a.id = am.account_id
		WHERE a.provider_id = ? AND am.model = ? AND am.enabled = 0
	`).all(providerId(provider), modelId(model)) as Row[];
	return new Set(rows.map((row) => accountId(stringValue(row.account_id, "account_id"))));
}

export function saveAccountState(db: DatabaseSync, id: string, state: AccountState, now: number = Date.now()): void {
	const accountKey = accountId(id);
	withTransaction(db, () => {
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
