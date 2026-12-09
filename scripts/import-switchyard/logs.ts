// One-time import of old Switchyard request_logs (logs.sqlite) into calls,
// call_attempts and per-call zstd artifacts. Old meta/body blobs are zstd
// JSON written by main:src/logs/archive.ts @ main.
import type { DatabaseSync } from "node:sqlite";
import { zstdDecompressSync } from "node:zlib";
import type { Attempt, Call, CallArtifact, CallState, FailureCode } from "../../src/domain/call.ts";
import type { TokenBreakdown } from "../../src/domain/usage.ts";
import { accountId, modelId, providerId, type AccountId } from "../../src/domain/ids.ts";
import type { ClientProtocol } from "../../src/protocols/types.ts";
import {
	artifactRelativePath,
	compressArtifact,
	prepareArtifactForStorage,
	writeArtifactFile,
} from "../../src/logs/artifact.ts";
import { insertCall, setArtifact } from "../../src/logs/rows.ts";
import { importedAccountId } from "./usage.ts";

export type LogImportCounts = {
	total: number;
	inserted: number;
	unchanged: number;
	skippedAmd: number;
	skippedInvalid: number;
	artifactErrors: number;
	missing: boolean;
};

type OldRequestLogRow = {
	request_id: unknown;
	started_at: unknown;
	finished_at: unknown;
	client: unknown;
	client_protocol: unknown;
	upstream_protocol: unknown;
	provider_id: unknown;
	connection_id: unknown;
	model: unknown;
	status: unknown;
	http_status: unknown;
	latency_ms: unknown;
	tps: unknown;
	input_tokens: unknown;
	output_tokens: unknown;
	attempts: unknown;
	credential_label: unknown;
	error_code: unknown;
	meta: unknown;
	body: unknown;
	bytes: unknown;
};

type OldAttemptDetail = {
	credentialLabel?: unknown;
	connectionId?: unknown;
	outcome?: unknown;
	httpStatus?: unknown;
	cooldownUntil?: unknown;
	waitedMs?: unknown;
};

type OldMeta = {
	credentialLabels?: unknown;
	attemptDetails?: unknown;
	error?: unknown;
};

type OldBody = {
	request?: unknown;
	response?: unknown;
};

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tableExists(db: DatabaseSync, name: string): boolean {
	return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

function unpackJson(blob: unknown): unknown {
	if (!(blob instanceof Uint8Array)) return null;
	try {
		return JSON.parse(zstdDecompressSync(blob).toString("utf8"));
	} catch {
		return null;
	}
}

function num(value: unknown): number | null {
	return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
	return typeof value === "string" && value !== "" ? value : null;
}

function asMeta(value: unknown): OldMeta {
	return isRecord(value) ? (value as OldMeta) : {};
}

function asBody(value: unknown): OldBody | null {
	return isRecord(value) ? (value as OldBody) : null;
}

function asAttemptDetails(value: unknown): OldAttemptDetail[] {
	if (!Array.isArray(value)) return [];
	return value.filter(isRecord) as OldAttemptDetail[];
}

function asError(value: unknown): { code: string | null; message: string | null } | null {
	if (!isRecord(value)) return null;
	return { code: str(value.code), message: str(value.message) };
}

function callStateFor(status: unknown): CallState {
	switch (status) {
		case "success":
			return "done";
		case "error":
			return "failed";
		case "cancelled":
			return "cancelled";
		case "running":
			return "streaming";
		default:
			return "failed";
	}
}

function knownStatus(status: unknown): boolean {
	return status === "success" || status === "error" || status === "cancelled" || status === "running";
}

function failureForOutcome(outcome: unknown, httpStatus: number | null): FailureCode | null {
	switch (outcome) {
		case "success":
			return null;
		case "network-error":
			return "network";
		case "client-error":
			return httpStatus === 400 ? "bad_request" : "upstream_http";
		case "server-error":
		case "rate-limited":
		case "auth-failed":
		case "forbidden":
		case "payment-required":
			return "upstream_http";
		default:
			return "internal";
	}
}

function failureForCall(state: CallState, row: OldRequestLogRow, meta: OldMeta): FailureCode | null {
	if (state !== "failed") return null;
	const errorCode = str(row.error_code);
	if (errorCode === "UPSTREAM_STREAM_ERROR") return "stream_truncated";
	const details = asAttemptDetails(meta.attemptDetails);
	const last = details.at(-1);
	const outcome = last === undefined ? null : str(last.outcome);
	if (outcome !== null) return failureForOutcome(outcome, num(last?.httpStatus));
	if (errorCode === "KEYS_UNAVAILABLE" || errorCode === "ALL_KEYS_FAILED") return "all_blocked";
	if (errorCode === "UPSTREAM_ERROR") return num(row.http_status) === 400 ? "bad_request" : "upstream_http";
	return "internal";
}

function errorSummaryFor(state: CallState, row: OldRequestLogRow, meta: OldMeta): string | null {
	if (state === "cancelled") return null;
	if (!knownStatus(row.status)) return `unknown old status: ${String(row.status)}`;
	const error = asError(meta.error);
	if (error?.message !== null && error?.message !== undefined) return error.message;
	const code = str(row.error_code);
	if (code !== null) return code;
	const status = num(row.http_status);
	return status === null ? null : `HTTP ${status}`;
}

function firstByteAtFor(row: OldRequestLogRow): number | null {
	const started = num(row.started_at);
	const finished = num(row.finished_at);
	const output = num(row.output_tokens);
	const tps = num(row.tps);
	if (started === null || finished === null || output === null || output <= 0 || tps === null || tps <= 0) {
		return null;
	}
	const first = finished - (output / tps) * 1000;
	if (!Number.isFinite(first)) return null;
	return Math.max(started, Math.min(finished, Math.round(first)));
}

function streamFor(row: OldRequestLogRow, body: OldBody | null): boolean {
	if (isRecord(body?.request) && body.request.stream === true) return true;
	const output = num(row.output_tokens);
	return num(row.tps) !== null && output !== null && output > 0;
}

// Old request_logs kept only input/output totals. The canonical breakdown
// keeps those totals but marks quality unclassified because the cache and
// reasoning splits were never persisted per request.
function tokensFor(row: OldRequestLogRow): TokenBreakdown | null {
	const input = num(row.input_tokens);
	const output = num(row.output_tokens);
	if (input === null && output === null) return null;
	const inputTotal = Math.max(0, input ?? 0);
	const outputTotal = Math.max(0, output ?? 0);
	const total = inputTotal + outputTotal;
	return {
		quality: "unclassified",
		total,
		input: { total: inputTotal, uncached: inputTotal, cacheRead: 0, cacheWrite: 0 },
		output: { total: outputTotal, nonReasoning: outputTotal, reasoning: 0 },
		unclassified: 0,
	};
}

function clientResponseFor(body: OldBody | null, meta: OldMeta, state: CallState): unknown {
	const response = body?.response;
	if (isRecord(response)) {
		if (Array.isArray(response.choices)) return response;
		return {
			choices: [{ index: 0, message: response, finish_reason: state === "done" ? "stop" : null }],
		};
	}
	if (state === "failed") {
		const error = asError(meta.error);
		if (error !== null) return { error: { code: error.code, message: error.message } };
	}
	return null;
}

function loadCredentialIds(oldDb: DatabaseSync): Map<string, string> {
	const rows = oldDb
		.prepare(
			`SELECT conn.provider_id AS providerId, conn.connection_id AS connectionId,
			        c.id AS credentialId, c.label AS credentialLabel
			 FROM credentials c
			 JOIN connections conn ON conn.id = c.connection_id
			 ORDER BY c.key`,
		)
		.all() as Array<Record<string, unknown>>;
	const map = new Map<string, string>();
	for (const row of rows) {
		const provider = str(row.providerId);
		const connection = str(row.connectionId);
		const credential = str(row.credentialId);
		const label = typeof row.credentialLabel === "string" ? row.credentialLabel : "";
		if (provider === null || connection === null || credential === null) continue;
		map.set(`${provider}\u0000${connection}\u0000${label}`, credential);
	}
	return map;
}

function credentialIdFor(
	credentialIds: Map<string, string>,
	provider: string,
	detail: OldAttemptDetail,
	fallbackLabel: string | null,
	fallbackConnection: string,
): { credentialId: string | null; label: string | null; connectionId: string } {
	const label = str(detail.credentialLabel) ?? fallbackLabel;
	const connection = str(detail.connectionId) ?? fallbackConnection;
	const credentialId = credentialIds.get(`${provider}\u0000${connection}\u0000${label ?? ""}`) ?? null;
	return { credentialId, label, connectionId: connection };
}

function attemptAccount(
	provider: string,
	connection: string,
	credentialId: string | null,
	label: string | null,
): AccountId {
	return accountId(importedAccountId(provider, connection, credentialId ?? label ?? "unknown"));
}

function attemptsFor(
	row: OldRequestLogRow,
	meta: OldMeta,
	call: { startedAt: number; endedAt: number | null },
	provider: string,
	credentialIds: Map<string, string>,
	fallbackLabel: string | null,
	fallbackConnection: string,
): Attempt[] {
	const details = asAttemptDetails(meta.attemptDetails);
	const count = Math.max(num(row.attempts) ?? 0, details.length);
	const out: Attempt[] = [];
	for (let i = 0; i < count; i += 1) {
		const detail = details[i] ?? {};
		const mapped = credentialIdFor(credentialIds, provider, detail, fallbackLabel, fallbackConnection);
		const httpStatus = num(detail.httpStatus);
		const outcome = str(detail.outcome);
		out.push({
			accountId: attemptAccount(provider, mapped.connectionId, mapped.credentialId, mapped.label),
			accountLabel: mapped.label ?? "",
			startedAt: call.startedAt,
			endedAt: call.endedAt ?? call.startedAt,
			status: httpStatus,
			failure: outcome === null ? null : failureForOutcome(outcome, httpStatus),
			errorSummary: outcome !== null && outcome !== "success" ? `old outcome: ${outcome}` : null,
			benched: null,
		});
	}
	return out;
}

function callFromRow(
	row: OldRequestLogRow,
	credentialIds: Map<string, string>,
): { call: Call; artifact: CallArtifact | null } {
	const requestId = str(row.request_id);
	const startedAt = num(row.started_at);
	const provider = str(row.provider_id);
	const connection = str(row.connection_id);
	const model = str(row.model);
	if (requestId === null || startedAt === null || provider === null || connection === null || model === null) {
		throw new Error("request_logs row is missing a required field");
	}
	const state = callStateFor(row.status);
	const terminal = state !== "streaming";
	const endedAt = terminal ? (num(row.finished_at) ?? startedAt) : num(row.finished_at);
	const meta = asMeta(unpackJson(row.meta));
	const body = asBody(unpackJson(row.body));
	const details = asAttemptDetails(meta.attemptDetails);
	const last = details.at(-1) ?? {};
	const mapped = credentialIdFor(credentialIds, provider, last, str(row.credential_label), connection);
	const account = mapped.credentialId === null
		? null
		: accountId(importedAccountId(provider, mapped.connectionId, mapped.credentialId));
	const attempts = attemptsFor(row, meta, { startedAt, endedAt }, provider, credentialIds, str(row.credential_label), connection);
	const clientProtocol = (str(row.client_protocol) ?? "openai-chat") as ClientProtocol;
	const call: Call = {
		id: requestId,
		state,
		startedAt,
		firstByteAt: firstByteAtFor(row),
		endedAt,
		client: str(row.client) ?? "unknown",
		clientProtocol,
		stream: streamFor(row, body),
		provider: providerId(provider),
		model: modelId(model),
		sessionId: null,
		accountId: account,
		accountLabel: mapped.label ?? str(row.credential_label),
		sticky: null,
		status: num(row.http_status),
		failure: failureForCall(state, row, meta),
		errorSummary: errorSummaryFor(state, row, meta),
		tokens: tokensFor(row),
		attempts,
	};
	const artifact: CallArtifact | null = body === null && asError(meta.error) === null
		? null
		: {
			clientRequest: body?.request ?? null,
			attempts: call.attempts.map(() => ({ upstreamRequest: null, upstreamResponse: null })),
			clientResponse: clientResponseFor(body, meta, state),
		};
	return { call, artifact };
}

export async function importLogs(options: {
	oldDb: DatabaseSync;
	newDb: DatabaseSync;
	logsDb: DatabaseSync;
	dataDir: string;
}): Promise<LogImportCounts> {
	const { oldDb, newDb, logsDb, dataDir } = options;
	const counts: LogImportCounts = {
		total: 0,
		inserted: 0,
		unchanged: 0,
		skippedAmd: 0,
		skippedInvalid: 0,
		artifactErrors: 0,
		missing: false,
	};
	if (!tableExists(logsDb, "request_logs")) return counts;

	const credentialIds = loadCredentialIds(oldDb);
	const existing = new Set(
		(newDb.prepare("SELECT id FROM calls").all() as Array<{ id: string }>).map((row) => row.id),
	);
	const rows = logsDb
		.prepare(
			`SELECT request_id, started_at, finished_at, client, client_protocol, upstream_protocol,
			        provider_id, connection_id, model, status, http_status, latency_ms, tps,
			        input_tokens, output_tokens, attempts, credential_label, error_code, meta, body, bytes
			 FROM request_logs ORDER BY id`,
		)
		.all() as unknown as OldRequestLogRow[];

	for (const row of rows) {
		counts.total += 1;
		if (str(row.provider_id) === "amd") {
			counts.skippedAmd += 1;
			continue;
		}
		let built: { call: Call; artifact: CallArtifact | null };
		try {
			built = callFromRow(row, credentialIds);
		} catch {
			counts.skippedInvalid += 1;
			continue;
		}
		const { call, artifact } = built;
		if (existing.has(call.id)) {
			counts.unchanged += 1;
			continue;
		}
		insertCall(newDb, call);
		existing.add(call.id);
		counts.inserted += 1;
		if (artifact !== null) {
			try {
				const { compressed, sha256 } = compressArtifact(prepareArtifactForStorage(call, artifact));
				const path = artifactRelativePath(call.startedAt, call.id);
				await writeArtifactFile(dataDir, path, compressed);
				setArtifact(newDb, call.id, path, compressed.byteLength, sha256);
			} catch {
				counts.artifactErrors += 1;
			}
		}
	}
	return counts;
}
