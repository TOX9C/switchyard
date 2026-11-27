// Ported from omniroute/src/lib/usage/callLogs.ts @ d3f06ea6 (row <-> summary
// mapping), reshaped to the domain Call/Attempt contracts.
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Attempt, Call, CallState, FailureCode, StickyTag } from "../domain/call.ts";
import type { TokenBreakdown, TokenQuality } from "../domain/usage.ts";
import type { ClientProtocol } from "../protocols/types.ts";
import { booleanValue, nullableNumberValue, nullableStringValue, numberValue, stringValue } from "../storage/rows.ts";

export type CallPatch = Partial<Omit<Call, "id" | "attempts">>;

export type CallRow = Record<string, unknown>;

const FAILURE_CODES: ReadonlySet<string> = new Set<FailureCode>([
	"upstream_http", "stream_truncated", "network", "no_account",
	"all_blocked", "bad_request", "unknown_model", "internal",
]);
const CALL_STATES: ReadonlySet<string> = new Set<CallState>(["pending", "streaming", "done", "failed", "cancelled"]);
const TOKEN_QUALITIES: ReadonlySet<string> = new Set<TokenQuality>(["complete", "inconsistent", "unclassified"]);

function asCallState(value: unknown): CallState {
	const state = stringValue(value, "state");
	if (!CALL_STATES.has(state)) throw new Error(`unknown call state: ${state}`);
	return state as CallState;
}

function asFailure(value: unknown): FailureCode | null {
	if (value === null) return null;
	const failure = stringValue(value, "failure");
	if (!FAILURE_CODES.has(failure)) throw new Error(`unknown failure code: ${failure}`);
	return failure as FailureCode;
}

function asTokenQuality(value: unknown): TokenQuality | null {
	if (value === null) return null;
	const quality = stringValue(value, "tokens_quality");
	if (!TOKEN_QUALITIES.has(quality)) throw new Error(`unknown token quality: ${quality}`);
	return quality as TokenQuality;
}

function rowTokens(row: CallRow): TokenBreakdown | null {
	const quality = asTokenQuality(row.tokens_quality);
	if (quality === null) return null;
	const input = {
		total: numberValue(row.tokens_input_total, "tokens_input_total"),
		uncached: numberValue(row.tokens_input_uncached, "tokens_input_uncached"),
		cacheRead: numberValue(row.tokens_input_cache_read, "tokens_input_cache_read"),
		cacheWrite: numberValue(row.tokens_input_cache_write, "tokens_input_cache_write"),
	};
	const output = {
		total: numberValue(row.tokens_output_total, "tokens_output_total"),
		nonReasoning: numberValue(row.tokens_output_non_reasoning, "tokens_output_non_reasoning"),
		reasoning: numberValue(row.tokens_output_reasoning, "tokens_output_reasoning"),
	};
	return {
		quality,
		total: numberValue(row.tokens_total, "tokens_total"),
		input,
		output,
		unclassified: numberValue(row.tokens_unclassified, "tokens_unclassified"),
	};
}

export function attemptRowToAttempt(row: CallRow): Attempt {
	const benchedScope = nullableStringValue(row.benched_scope, "benched_scope");
	const benchedUntil = nullableNumberValue(row.benched_until, "benched_until");
	const benchedReason = nullableStringValue(row.benched_reason, "benched_reason");
	const scope: "account" | "model" | null =
		benchedScope === "account" || benchedScope === "model" ? benchedScope : null;
	const benched =
		scope !== null && benchedUntil !== null && benchedReason !== null
			? { scope, until: benchedUntil, reason: benchedReason }
			: null;
	return {
		accountId: stringValue(row.account_id, "account_id") as Attempt["accountId"],
		accountLabel: stringValue(row.account_label, "account_label"),
		startedAt: numberValue(row.started_at, "started_at"),
		endedAt: nullableNumberValue(row.ended_at, "ended_at"),
		status: nullableNumberValue(row.status, "status"),
		failure: asFailure(row.failure),
		errorSummary: nullableStringValue(row.error_summary, "error_summary"),
		benched,
	};
}

export function rowToCall(row: CallRow, attempts: readonly Attempt[]): Call {
	const sticky = nullableStringValue(row.sticky, "sticky");
	return {
		id: stringValue(row.id, "id"),
		state: asCallState(row.state),
		startedAt: numberValue(row.started_at, "started_at"),
		firstByteAt: nullableNumberValue(row.first_byte_at, "first_byte_at"),
		endedAt: nullableNumberValue(row.ended_at, "ended_at"),
		client: stringValue(row.client, "client"),
		clientProtocol: stringValue(row.client_protocol, "client_protocol") as ClientProtocol,
		stream: booleanValue(row.stream, "stream"),
		provider: stringValue(row.provider, "provider") as Call["provider"],
		model: stringValue(row.model, "model") as Call["model"],
		sessionId: nullableStringValue(row.session_id, "session_id"),
		accountId: nullableStringValue(row.account_id, "account_id") as Call["accountId"],
		accountLabel: nullableStringValue(row.account_label, "account_label"),
		sticky: sticky === null ? null : (sticky as StickyTag),
		status: nullableNumberValue(row.status, "status"),
		failure: asFailure(row.failure),
		errorSummary: nullableStringValue(row.error_summary, "error_summary"),
		tokens: rowTokens(row),
		attempts,
	};
}

function tokensParams(tokens: TokenBreakdown | null): Record<string, SQLInputValue> {
	if (tokens === null) {
		return {
			tokens_quality: null, tokens_total: null,
			tokens_input_total: null, tokens_input_uncached: null,
			tokens_input_cache_read: null, tokens_input_cache_write: null,
			tokens_output_total: null, tokens_output_non_reasoning: null,
			tokens_output_reasoning: null, tokens_unclassified: null,
		};
	}
	return {
		tokens_quality: tokens.quality,
		tokens_total: tokens.total,
		tokens_input_total: tokens.input.total,
		tokens_input_uncached: tokens.input.uncached,
		tokens_input_cache_read: tokens.input.cacheRead,
		tokens_input_cache_write: tokens.input.cacheWrite,
		tokens_output_total: tokens.output.total,
		tokens_output_non_reasoning: tokens.output.nonReasoning,
		tokens_output_reasoning: tokens.output.reasoning,
		tokens_unclassified: tokens.unclassified,
	};
}

const PATCH_COLUMNS: Record<string, string> = {
	state: "state",
	startedAt: "started_at",
	firstByteAt: "first_byte_at",
	endedAt: "ended_at",
	client: "client",
	clientProtocol: "client_protocol",
	stream: "stream",
	provider: "provider",
	model: "model",
	sessionId: "session_id",
	accountId: "account_id",
	accountLabel: "account_label",
	sticky: "sticky",
	status: "status",
	failure: "failure",
	errorSummary: "error_summary",
};

function columnValue(field: string, value: unknown): SQLInputValue {
	if (field === "stream") return value === true ? 1 : 0;
	return (value ?? null) as SQLInputValue;
}

export function callToParams(call: Call): Record<string, SQLInputValue> {
	return {
		id: call.id,
		state: call.state,
		started_at: call.startedAt,
		first_byte_at: call.firstByteAt,
		ended_at: call.endedAt,
		client: call.client,
		client_protocol: call.clientProtocol,
		stream: call.stream ? 1 : 0,
		provider: call.provider,
		model: call.model,
		session_id: call.sessionId,
		account_id: call.accountId,
		account_label: call.accountLabel,
		sticky: call.sticky,
		status: call.status,
		failure: call.failure,
		error_summary: call.errorSummary,
		...tokensParams(call.tokens),
		artifact_path: null,
		artifact_bytes: null,
		artifact_sha256: null,
	};
}

export function insertCall(db: DatabaseSync, call: Call): void {
	const p = callToParams(call);
	db.prepare(`
		INSERT INTO calls (
			id, state, started_at, first_byte_at, ended_at, client, client_protocol,
			stream, provider, model, session_id, account_id, account_label, sticky,
			status, failure, error_summary,
			tokens_quality, tokens_total,
			tokens_input_total, tokens_input_uncached, tokens_input_cache_read, tokens_input_cache_write,
			tokens_output_total, tokens_output_non_reasoning, tokens_output_reasoning, tokens_unclassified,
			artifact_path, artifact_bytes, artifact_sha256
		) VALUES (
			@id, @state, @started_at, @first_byte_at, @ended_at, @client, @client_protocol,
			@stream, @provider, @model, @session_id, @account_id, @account_label, @sticky,
			@status, @failure, @error_summary,
			@tokens_quality, @tokens_total,
			@tokens_input_total, @tokens_input_uncached, @tokens_input_cache_read, @tokens_input_cache_write,
			@tokens_output_total, @tokens_output_non_reasoning, @tokens_output_reasoning, @tokens_unclassified,
			@artifact_path, @artifact_bytes, @artifact_sha256
		)
	`).run(p);
	for (const [index, attempt] of call.attempts.entries()) {
		insertAttemptRow(db, call.id, index, attempt);
	}
}

export function insertAttemptRow(db: DatabaseSync, callId: string, ordinal: number, attempt: Attempt): void {
	db.prepare(`
		INSERT INTO call_attempts (
			call_id, ordinal, account_id, account_label, started_at, ended_at,
			status, failure, error_summary, benched_scope, benched_until, benched_reason
		) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	`).run(
		callId,
		ordinal,
		attempt.accountId,
		attempt.accountLabel,
		attempt.startedAt,
		attempt.endedAt,
		attempt.status,
		attempt.failure,
		attempt.errorSummary,
		attempt.benched?.scope ?? null,
		attempt.benched?.until ?? null,
		attempt.benched?.reason ?? null,
	);
}

export function updateCall(db: DatabaseSync, id: string, patch: CallPatch): boolean {
	const sets: string[] = [];
	const params: SQLInputValue[] = [];
	for (const [field, column] of Object.entries(PATCH_COLUMNS)) {
		const value = (patch as Record<string, unknown>)[field];
		if (value === undefined) continue;
		sets.push(`${column} = ?`);
		params.push(columnValue(field, value));
	}
	if (patch.tokens !== undefined) {
		const tokens = tokensParams(patch.tokens);
		for (const [column, value] of Object.entries(tokens)) {
			sets.push(`${column} = ?`);
			params.push(value);
		}
	}
	if (sets.length === 0) return callExists(db, id);
	params.push(id);
	const result = db.prepare(`UPDATE calls SET ${sets.join(", ")} WHERE id = ?`).run(...params);
	return result.changes > 0;
}

export function setArtifact(db: DatabaseSync, id: string, artifactPath: string, bytes: number, sha256: string): void {
	db.prepare("UPDATE calls SET artifact_path = ?, artifact_bytes = ?, artifact_sha256 = ? WHERE id = ?")
		.run(artifactPath, bytes, sha256, id);
}

export function callExists(db: DatabaseSync, id: string): boolean {
	return db.prepare("SELECT 1 FROM calls WHERE id = ?").get(id) !== undefined;
}

export function readCallRow(db: DatabaseSync, id: string): CallRow | undefined {
	return db.prepare("SELECT * FROM calls WHERE id = ?").get(id) as CallRow | undefined;
}

export function readAttempts(db: DatabaseSync, callId: string): Attempt[] {
	const rows = db
		.prepare("SELECT * FROM call_attempts WHERE call_id = ? ORDER BY ordinal ASC")
		.all(callId) as CallRow[];
	return rows.map(attemptRowToAttempt);
}

export function readCall(db: DatabaseSync, id: string): Call | null {
	const row = readCallRow(db, id);
	if (row === undefined) return null;
	return rowToCall(row, readAttempts(db, id));
}
