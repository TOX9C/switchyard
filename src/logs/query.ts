// Ported from omniroute/src/lib/usage/callLogs.ts (getCallLogs filters) and
// callLogFilterOptions.ts @ d3f06ea6, reshaped to the Call domain and the
// sort keys the Logs screen needs (time, duration, TPS, tokens).
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type { Call, CallArtifact, CallState } from "../domain/call.ts";
import { readArtifactFile } from "./artifact.ts";
import { readAttempts, readCallRow, rowToCall, type CallRow } from "./rows.ts";

export type CallSort = "time" | "duration" | "tps" | "tokens";
export type CallOrder = "asc" | "desc";

export type CallQuery = {
	includeFacets?: boolean;
	state?: string;
	provider?: string;
	model?: string;
	account?: string;
	client?: string;
	session?: string;
	q?: string;
	sort?: CallSort;
	order?: CallOrder;
	limit?: number;
	offset?: number;
	now?: number;
};

export type CallListItem = Omit<Call, "attempts"> & {
	attemptCount: number;
	durationMs: number;
	ttftMs: number | null;
	tps: number | null;
	artifactBytes: number | null;
};

export type CallFacets = {
	providers: string[];
	models: string[];
	accounts: { id: string; label: string }[];
	clients: string[];
};

export type CallNeighbor = {
	id: string;
	startedAt: number;
	state: CallState;
	provider: string;
	model: string;
};

export type CallDetail = {
	call: Call;
	artifact: CallArtifact | null;
	artifactState: "none" | "ready" | "missing" | "corrupt";
	artifactBytes: number | null;
	artifactSha256: string | null;
	prev: CallNeighbor | null;
	next: CallNeighbor | null;
};

const DEFAULT_LIMIT = 100;
const MAX_LIMIT = 500;
const SORT_KEYS = new Set<CallSort>(["time", "duration", "tps", "tokens"]);

function like(value: string): string {
	return `%${value.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

// `now` is bound once per sort expression that references it.
const SORT_EXPRESSIONS: Record<Exclude<CallSort, "time">, string> = {
	duration: "COALESCE(ended_at, ?) - started_at",
	tps: "CASE WHEN first_byte_at IS NOT NULL AND tokens_output_total IS NOT NULL THEN (tokens_output_total * 1.0) / NULLIF((COALESCE(ended_at, ?) - first_byte_at) / 1000.0, 0) END",
	tokens: "tokens_total",
};

function buildFilter(query: CallQuery): { where: string; params: SQLInputValue[] } {
	const conditions: string[] = [];
	const params: SQLInputValue[] = [];
	const state = query.state?.trim();
	if (state === "running") {
		conditions.push("state IN ('pending', 'streaming')");
	} else if (state === "failed") {
		conditions.push("state IN ('failed', 'cancelled')");
	} else if (state) {
		params.push(state);
		conditions.push("state = ?");
	}
	if (query.provider?.trim()) {
		params.push(like(query.provider));
		conditions.push("provider LIKE ? ESCAPE '\\'");
	}
	if (query.model?.trim()) {
		params.push(like(query.model));
		conditions.push("model LIKE ? ESCAPE '\\'");
	}
	if (query.account?.trim()) {
		params.push(like(query.account), like(query.account));
		conditions.push("(account_id LIKE ? ESCAPE '\\' OR account_label LIKE ? ESCAPE '\\')");
	}
	if (query.client?.trim()) {
		params.push(like(query.client), like(query.client));
		conditions.push("(client LIKE ? ESCAPE '\\' OR client_protocol LIKE ? ESCAPE '\\')");
	}
	if (query.session?.trim()) {
		params.push(like(query.session));
		conditions.push("session_id LIKE ? ESCAPE '\\'");
	}
	if (query.q?.trim()) {
		params.push(like(query.q), like(query.q), like(query.q));
		conditions.push("(id LIKE ? ESCAPE '\\' OR model LIKE ? ESCAPE '\\' OR error_summary LIKE ? ESCAPE '\\')");
	}
	return { where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "", params };
}

function clampLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isInteger(limit) || limit < 1) return DEFAULT_LIMIT;
	return Math.min(limit, MAX_LIMIT);
}

function clampOffset(offset: number | undefined): number {
	return offset !== undefined && Number.isInteger(offset) && offset > 0 ? offset : 0;
}

function orderBy(query: CallQuery, now: number): { sql: string; params: SQLInputValue[] } {
	const sort = query.sort !== undefined && SORT_KEYS.has(query.sort) ? query.sort : "time";
	const dir = query.order === "asc" ? "ASC" : "DESC";
	if (sort === "time") {
		return { sql: `ORDER BY started_at ${dir}, id ${dir}`, params: [] };
	}
	const expr = SORT_EXPRESSIONS[sort];
	// duration and tps expressions reference the caller-supplied "now" for
	// still-running calls; tokens does not.
	const exprParams = sort === "tokens" ? [] : [now];
	// NULL sort keys (no tokens / no first byte) always sort last.
	return {
		sql: `ORDER BY (${expr}) IS NULL, (${expr}) ${dir}, started_at DESC, id DESC`,
		params: [...exprParams, ...exprParams],
	};
}

function toListItem(row: CallRow, now: number): CallListItem {
	const { attempts: _attempts, ...call } = rowToCall(row, []);
	const attemptCount = (row.attempt_count as number | undefined) ?? 0;
	const ended = row.ended_at === null ? now : Number(row.ended_at);
	const durationMs = Math.max(0, ended - Number(row.started_at));
	const firstByte = row.first_byte_at === null ? null : Number(row.first_byte_at);
	const ttftMs = firstByte === null ? null : Math.max(0, firstByte - Number(row.started_at));
	const outputTokens = row.tokens_output_total === null ? null : Number(row.tokens_output_total);
	const tps =
		firstByte === null || outputTokens === null || ended <= firstByte
			? null
			: outputTokens / ((ended - firstByte) / 1000);
	return {
		...call,
		attemptCount,
		durationMs,
		ttftMs,
		tps,
		artifactBytes: row.artifact_bytes === null ? null : Number(row.artifact_bytes),
	};
}

export function getCallFacets(db: DatabaseSync): CallFacets {
	const providers = (db.prepare("SELECT DISTINCT provider FROM calls ORDER BY provider").all() as Array<{ provider: string }>).map((r) => r.provider);
	const models = (db.prepare("SELECT DISTINCT model FROM calls ORDER BY model").all() as Array<{ model: string }>).map((r) => r.model);
	const accounts = db
		.prepare(
			`SELECT account_id AS id, MAX(account_label) AS label FROM calls
			 WHERE account_id IS NOT NULL GROUP BY account_id ORDER BY label`,
		)
		.all() as Array<{ id: string; label: string | null }>;
	const clients = (db.prepare("SELECT DISTINCT client FROM calls ORDER BY client").all() as Array<{ client: string }>).map((r) => r.client);
	return {
		providers,
		models,
		accounts: accounts.map((row) => ({ id: row.id, label: row.label ?? "" })),
		clients,
	};
}

function countFilteredCalls(db: DatabaseSync, where: string, params: readonly SQLInputValue[]): number {
	const row = db.prepare(`SELECT COUNT(*) AS total FROM calls ${where}`).get(...params) as { total: number };
	return row.total;
}

export function countCalls(db: DatabaseSync, query: CallQuery): number {
	const { where, params } = buildFilter(query);
	return countFilteredCalls(db, where, params);
}

export function listCalls(db: DatabaseSync, query: CallQuery = {}): { calls: CallListItem[]; total: number; facets: CallFacets } {
	const { where, params } = buildFilter(query);
	const now = query.now ?? Date.now();
	const limit = clampLimit(query.limit);
	const offset = clampOffset(query.offset);
	const order = orderBy(query, now);

	const rows = db
		.prepare(
			`SELECT calls.*, (SELECT COUNT(*) FROM call_attempts a WHERE a.call_id = calls.id) AS attempt_count
			 FROM calls ${where} ${order.sql} LIMIT ? OFFSET ?`,
		)
		.all(...params, ...order.params, limit, offset) as CallRow[];

	return {
		calls: rows.map((row) => toListItem(row, now)),
		total: countFilteredCalls(db, where, params),
		facets: query.includeFacets === false ? { providers: [], models: [], accounts: [], clients: [] } : getCallFacets(db),
	};
}

function neighborRow(row: CallRow | undefined): CallNeighbor | null {
	if (row === undefined) return null;
	return {
		id: String(row.id),
		startedAt: Number(row.started_at),
		state: row.state as CallState,
		provider: String(row.provider),
		model: String(row.model),
	};
}

export function getCallNeighbors(db: DatabaseSync, call: Call): { prev: CallNeighbor | null; next: CallNeighbor | null } {
	if (call.sessionId === null) return { prev: null, next: null };
	const prev = db
		.prepare(
			`SELECT id, started_at, state, provider, model FROM calls
			 WHERE session_id = ? AND (started_at < ? OR (started_at = ? AND id < ?))
			 ORDER BY started_at DESC, id DESC LIMIT 1`,
		)
		.get(call.sessionId, call.startedAt, call.startedAt, call.id) as CallRow | undefined;
	const next = db
		.prepare(
			`SELECT id, started_at, state, provider, model FROM calls
			 WHERE session_id = ? AND (started_at > ? OR (started_at = ? AND id > ?))
			 ORDER BY started_at ASC, id ASC LIMIT 1`,
		)
		.get(call.sessionId, call.startedAt, call.startedAt, call.id) as CallRow | undefined;
	return { prev: neighborRow(prev), next: neighborRow(next) };
}

export function getCallDetail(db: DatabaseSync, dataDir: string, id: string): CallDetail | null {
	const row = readCallRow(db, id);
	if (row === undefined) return null;
	const call = rowToCall(row, readAttempts(db, id));
	const artifactPath = row.artifact_path === null ? null : String(row.artifact_path);
	let artifact: CallArtifact | null = null;
	let artifactState: CallDetail["artifactState"] = "none";
	if (artifactPath !== null) {
		const result = readArtifactFile(dataDir, artifactPath);
		artifact = result.state === "ready" ? result.artifact : null;
		artifactState = result.state;
	}
	const { prev, next } = getCallNeighbors(db, call);
	return {
		call,
		artifact,
		artifactState,
		artifactBytes: row.artifact_bytes === null ? null : Number(row.artifact_bytes),
		artifactSha256: row.artifact_sha256 === null ? null : String(row.artifact_sha256),
		prev,
		next,
	};
}
