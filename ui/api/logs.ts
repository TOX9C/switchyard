import { get, qs } from "./http.ts";
import type {
	Call,
	CallDetail,
	CallFacets,
	CallListItem,
	CallRecorderEvent,
} from "./types.ts";

export type LogsQuery = {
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
};

export type LogsPage = { calls: CallListItem[]; total: number; facets: CallFacets };

export function listCalls(query: LogsQuery, signal?: AbortSignal): Promise<LogsPage> {
	return get<LogsPage>(`/api/logs${qs({ ...query })}`, signal);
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

export type LogsStreamHandlers = {
	onUpsert: (call: Call) => void;
	onDelete?: (ids: string[]) => void;
	onError?: () => void;
};

// Subscribes to /api/logs/stream (SSE "upsert"/"delete" events). Returns an
// unsubscribe function. No snapshot event exists — callers fetch /api/logs
// first, then reconcile.
export function subscribeLogs(handlers: LogsStreamHandlers): () => void {
	const source = new EventSource("/api/logs/stream");
	const onMessage = (kind: "upsert" | "delete") => (event: Event) => {
		try {
			const data = JSON.parse((event as MessageEvent).data) as CallRecorderEvent;
			if (kind === "upsert" && data.type === "upsert") handlers.onUpsert(data.call);
			if (kind === "delete" && data.type === "delete") handlers.onDelete?.(data.ids);
		} catch {
			// Malformed event; ignore.
		}
	};
	source.addEventListener("upsert", onMessage("upsert"));
	source.addEventListener("delete", onMessage("delete"));
	source.onerror = () => handlers.onError?.();
	return () => source.close();
}

