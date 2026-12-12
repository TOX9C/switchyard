import { get, qs } from "./http.ts";
import { createLogsHub, type LogsHub, type LogsStreamHandlers } from "./logs-stream.ts";
import type {
	Call,
	CallDetail,
	CallFacets,
	CallListItem,
} from "./types.ts";

export type LogsQuery = {
	includeFacets?: boolean;
	state?: string;
	provider?: string;
	model?: string;
	account?: string;
	client?: string;
	session?: string;
	q?: string;
	sort?: "time" | "duration" | "tps" | "tokens";
	order?: "asc" | "desc";
	limit?: number;
	offset?: number;
	now?: number;
};

export type LogsPage = { calls: CallListItem[]; total: number; facets: CallFacets; revision: string };

export function listCalls(query: LogsQuery, signal?: AbortSignal): Promise<LogsPage> {
	return get<LogsPage>(`/api/logs${qs({ ...query })}`, signal);
}

export function getLogCount(signal?: AbortSignal): Promise<{ total: number }> {
	return get("/api/logs?countOnly=true", signal);
}

export function getCall(id: string, signal?: AbortSignal): Promise<CallDetail> {
	return get<CallDetail>(`/api/logs/${encodeURIComponent(id)}`, signal);
}

// Mirrors src/logs/query.ts toListItem so live SSE rows match fetched rows.
export function callToListItem(call: Call, now: number): CallListItem {
	const { attempts: _attempts, ...rest } = call;
	const ended = call.endedAt === null ? now : call.endedAt;
	const durationMs = Math.max(0, ended - call.startedAt);
	const ttftMs = call.firstByteAt === null ? null : Math.max(0, call.firstByteAt - call.startedAt);
	const outputTokens = call.tokens?.output.total ?? null;
	const tps =
		call.firstByteAt === null || outputTokens === null || ended <= call.firstByteAt
			? null
			: outputTokens / ((ended - call.firstByteAt) / 1000);
	return {
		...rest,
		attemptCount: call.attempts.length,
		durationMs,
		ttftMs,
		tps,
		artifactBytes: null,
	};
}

// Live updates from /api/logs/stream, over one shared stream per tab (see
// logs-stream.ts). No snapshot event exists: callers fetch /api/logs first,
// then reconcile, and refetch on onResync.
let hub: LogsHub | null = null;

export function subscribeLogs(handlers: LogsStreamHandlers): () => void {
	hub ??= createLogsHub({
		open: () => new EventSource("/api/logs/stream"),
		isHidden: () => document.hidden,
		onVisibilityChange: (fn) => {
			document.addEventListener("visibilitychange", fn);
			return () => document.removeEventListener("visibilitychange", fn);
		},
	});
	return hub.subscribe(handlers);
}
