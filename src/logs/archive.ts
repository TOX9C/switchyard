import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { LogEntry } from "./store.ts";

// What the conversation viewer shows: the request as an OpenAI-style chat
// body (every client protocol is converted to it) and the assistant turn.
export type LogBody = { request: unknown; response: unknown };

export type LogRow = Omit<LogEntry, "attemptDetails" | "credentialLabels"> & {
	credentialLabel: string | null;
	bodyBytes: number;
};

export type LogSort = "time" | "latency" | "tps" | "tokens";

export type LogFilter = {
	q?: string;
	status?: string;
	providerId?: string;
	model?: string;
	key?: string;
	client?: string;
	sort?: LogSort;
	dir?: "asc" | "desc";
	limit?: number;
	offset?: number;
};

export type LogFacets = { providers: string[]; models: string[]; keys: string[]; clients: string[] };

export type ArchiveLimits = { maxAgeMs: number; maxBytes: number };

export interface LogArchive {
	write(entry: LogEntry, body: LogBody | null): void;
	list(f: LogFilter): { rows: LogRow[]; total: number };
	get(requestId: string): { entry: LogEntry; body: LogBody | null } | null;
	facets(): LogFacets;
	stats(): { rows: number; bytes: number };
	prune(): void;
	close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS request_logs(
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	request_id TEXT NOT NULL UNIQUE,
	started_at INTEGER NOT NULL,
	finished_at INTEGER,
	client TEXT NOT NULL,
	client_protocol TEXT NOT NULL,
	upstream_protocol TEXT NOT NULL,
	provider_id TEXT NOT NULL,
	connection_id TEXT NOT NULL,
	model TEXT NOT NULL,
	status TEXT NOT NULL,
	http_status INTEGER,
	latency_ms INTEGER,
	tps REAL,
	input_tokens INTEGER,
	output_tokens INTEGER,
	attempts INTEGER NOT NULL,
	credential_label TEXT,
	error_code TEXT,
	meta BLOB NOT NULL,
	body BLOB,
	bytes INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS request_logs_started ON request_logs(started_at);
CREATE INDEX IF NOT EXISTS request_logs_model ON request_logs(model);
CREATE INDEX IF NOT EXISTS request_logs_key ON request_logs(credential_label);
`;

const SORT_SQL: Record<LogSort, string> = {
	time: "id",
	latency: "latency_ms",
	tps: "tps",
	tokens: "COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)",
};

const pack = (v: unknown): Uint8Array =>
	zstdCompressSync(Buffer.from(JSON.stringify(v)), {
		params: { [constants.ZSTD_c_compressionLevel]: 6 },
	});

const unpack = (b: unknown): unknown =>
	b instanceof Uint8Array ? JSON.parse(zstdDecompressSync(b).toString("utf8")) : null;

const iso = (ms: unknown): string | null => (typeof ms === "number" ? new Date(ms).toISOString() : null);
const numOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);

type Rec = Record<string, unknown>;

function rowOf(r: Rec): LogRow {
	return {
		sequence: Number(r.id),
		requestId: String(r.request_id),
		startedAt: iso(r.started_at) ?? "",
		finishedAt: iso(r.finished_at),
		client: String(r.client),
		clientProtocol: String(r.client_protocol) as LogRow["clientProtocol"],
		upstreamProtocol: String(r.upstream_protocol) as LogRow["upstreamProtocol"],
		providerId: String(r.provider_id),
		connectionId: String(r.connection_id),
		model: String(r.model),
		status: String(r.status) as LogRow["status"],
		httpStatus: numOrNull(r.http_status),
		latencyMs: numOrNull(r.latency_ms),
		tps: numOrNull(r.tps),
		inputTokens: numOrNull(r.input_tokens),
		outputTokens: numOrNull(r.output_tokens),
		attempts: Number(r.attempts),
		credentialLabel: r.credential_label === null ? null : String(r.credential_label),
		error: r.error_code === null ? null : { code: String(r.error_code), message: "" },
		bodyBytes: Number(r.bytes),
	};
}

const LIST_COLUMNS = `id, request_id, started_at, finished_at, client, client_protocol, upstream_protocol,
	provider_id, connection_id, model, status, http_status, latency_ms, tps, input_tokens, output_tokens,
	attempts, credential_label, error_code, bytes`;

// Finished requests on disk with their conversation, zstd-compressed. Rows
// older than maxAgeMs go first; then the oldest rows until the stored bytes
// fit under maxBytes.
export function openLogArchive(path: string, limits: ArchiveLimits, now: () => number): LogArchive {
	const db = new DatabaseSync(path);
	db.exec("PRAGMA auto_vacuum = INCREMENTAL");
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA synchronous = NORMAL");
	db.exec(SCHEMA);

	const insert = db.prepare(
		`INSERT OR REPLACE INTO request_logs(request_id, started_at, finished_at, client, client_protocol,
		 upstream_protocol, provider_id, connection_id, model, status, http_status, latency_ms, tps,
		 input_tokens, output_tokens, attempts, credential_label, error_code, meta, body, bytes)
		 VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	);
	let bytes = Number(db.prepare("SELECT COALESCE(SUM(bytes), 0) AS b FROM request_logs").get()?.b ?? 0);
	let writesSincePrune = 0;

	const prune = () => {
		writesSincePrune = 0;
		db.prepare("DELETE FROM request_logs WHERE started_at < ?").run(now() - limits.maxAgeMs);
		bytes = Number(db.prepare("SELECT COALESCE(SUM(bytes), 0) AS b FROM request_logs").get()?.b ?? 0);
		if (bytes > limits.maxBytes) {
			// Newest rows are kept until their running total passes the cap.
			const cut = db
				.prepare(
					`SELECT id FROM (SELECT id, SUM(bytes) OVER (ORDER BY id DESC) AS s FROM request_logs)
					 WHERE s > ? ORDER BY id DESC LIMIT 1`,
				)
				.get(limits.maxBytes);
			if (cut !== undefined) db.prepare("DELETE FROM request_logs WHERE id <= ?").run(Number(cut.id));
			bytes = Number(db.prepare("SELECT COALESCE(SUM(bytes), 0) AS b FROM request_logs").get()?.b ?? 0);
		}
		db.exec("PRAGMA incremental_vacuum");
	};
	prune();

	const where = (f: LogFilter): { sql: string; params: SQLInputValue[] } => {
		const parts: string[] = [];
		const params: SQLInputValue[] = [];
		const eq = (col: string, v: string | undefined) => {
			if (v !== undefined && v !== "") {
				parts.push(`${col} = ?`);
				params.push(v);
			}
		};
		eq("status", f.status);
		eq("provider_id", f.providerId);
		eq("model", f.model);
		eq("credential_label", f.key);
		eq("client", f.client);
		const q = f.q?.trim();
		if (q) {
			const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
			parts.push(
				`(model LIKE ? ESCAPE '\\' OR client LIKE ? ESCAPE '\\' OR credential_label LIKE ? ESCAPE '\\'
				 OR error_code LIKE ? ESCAPE '\\' OR request_id LIKE ? ESCAPE '\\' OR provider_id LIKE ? ESCAPE '\\')`,
			);
			params.push(like, like, like, like, like, like);
		}
		return { sql: parts.length === 0 ? "" : `WHERE ${parts.join(" AND ")}`, params };
	};

	return {
		write(entry, body) {
			const meta = pack({
				credentialLabels: entry.credentialLabels,
				attemptDetails: entry.attemptDetails,
				error: entry.error,
			});
			const packedBody = body === null ? null : pack(body);
			const size = meta.byteLength + (packedBody?.byteLength ?? 0);
			insert.run(
				entry.requestId,
				Date.parse(entry.startedAt),
				entry.finishedAt === null ? null : Date.parse(entry.finishedAt),
				entry.client,
				entry.clientProtocol,
				entry.upstreamProtocol,
				entry.providerId,
				entry.connectionId,
				entry.model,
				entry.status,
				entry.httpStatus,
				entry.latencyMs,
				entry.tps,
				entry.inputTokens ?? null,
				entry.outputTokens ?? null,
				entry.attempts,
				entry.credentialLabels[entry.credentialLabels.length - 1] ?? null,
				entry.error?.code ?? null,
				meta,
				packedBody,
				size,
			);
			bytes += size;
			writesSincePrune++;
			if (bytes > limits.maxBytes || writesSincePrune >= 500) prune();
		},
		list(f) {
			const w = where(f);
			const sort = SORT_SQL[f.sort ?? "time"] ?? "id";
			const dir = f.dir === "asc" ? "ASC" : "DESC";
			const limit = Math.min(Math.max(f.limit ?? 100, 1), 500);
			const offset = Math.max(f.offset ?? 0, 0);
			const rows = db
				.prepare(
					`SELECT ${LIST_COLUMNS} FROM request_logs ${w.sql}
					 ORDER BY ${sort} IS NULL, ${sort} ${dir}, id DESC LIMIT ? OFFSET ?`,
				)
				.all(...w.params, limit, offset) as Rec[];
			const total = Number(db.prepare(`SELECT COUNT(*) AS n FROM request_logs ${w.sql}`).get(...w.params)?.n ?? 0);
			return { rows: rows.map(rowOf), total };
		},
		get(requestId) {
			const r = db.prepare(`SELECT ${LIST_COLUMNS}, meta, body FROM request_logs WHERE request_id = ?`).get(requestId) as
				| Rec
				| undefined;
			if (r === undefined) return null;
			const base = rowOf(r);
			const meta = (unpack(r.meta) ?? {}) as Partial<Pick<LogEntry, "credentialLabels" | "attemptDetails" | "error">>;
			const { credentialLabel: _c, bodyBytes: _b, ...rest } = base;
			return {
				entry: {
					...rest,
					credentialLabels: meta.credentialLabels ?? [],
					attemptDetails: meta.attemptDetails ?? [],
					error: meta.error ?? null,
				},
				body: (unpack(r.body) as LogBody | null) ?? null,
			};
		},
		facets() {
			const col = (c: string) =>
				(db.prepare(`SELECT DISTINCT ${c} AS v FROM request_logs WHERE ${c} IS NOT NULL ORDER BY ${c}`).all() as Rec[]).map(
					(r) => String(r.v),
				);
			return {
				providers: col("provider_id"),
				models: col("model"),
				keys: col("credential_label"),
				clients: col("client"),
			};
		},
		stats() {
			return {
				rows: Number(db.prepare("SELECT COUNT(*) AS n FROM request_logs").get()?.n ?? 0),
				bytes,
			};
		},
		prune,
		close() {
			db.close();
		},
	};
}
