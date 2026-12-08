// Fastify routes for the call logs: list+facets, detail, and the SSE feed that
// replaces OmniRoute's 2-10s polling of /api/usage/call-logs.
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { CallRecorder, CallRecorderEvent } from "../logs/recorder.ts";
import { countCalls, getCallDetail, listCalls, type CallQuery, type CallSort } from "../logs/query.ts";

const SORTS = new Set<CallSort>(["time", "duration", "tps", "tokens"]);
const SSE_HEARTBEAT_MS = 15_000;

function single(value: string | string[] | undefined): string | undefined {
	return Array.isArray(value) ? value[0] : value;
}

function toQuery(query: Record<string, unknown>): CallQuery {
	const num = (key: string): number | undefined => {
		const raw = single(query[key] as string | string[] | undefined);
		if (raw === undefined) return undefined;
		const parsed = Number.parseInt(raw, 10);
		return Number.isNaN(parsed) ? undefined : parsed;
	};
	const sort = single(query.sort as string | string[] | undefined);
	const order = single(query.order as string | string[] | undefined);
	return {
		state: single(query.state as string | string[] | undefined),
		provider: single(query.provider as string | string[] | undefined),
		model: single(query.model as string | string[] | undefined),
		account: single(query.account as string | string[] | undefined),
		client: single(query.client as string | string[] | undefined),
		session: single(query.session as string | string[] | undefined),
		q: single(query.q as string | string[] | undefined),
		sort: sort !== undefined && SORTS.has(sort as CallSort) ? (sort as CallSort) : undefined,
		order: order === "asc" ? "asc" : order === "desc" ? "desc" : undefined,
		limit: num("limit"),
		offset: num("offset"),
		now: num("now"),
	};
}

function sseWrite(raw: NodeJS.WritableStream, chunk: string): void {
	try {
		raw.write(chunk);
	} catch {
		// Client went away mid-write; the close handler cleans up.
	}
}

export type LogRoutesOptions = {
	recorder: CallRecorder;
	db: DatabaseSync;
	dataDir: string;
};

export function logRoutes(options: LogRoutesOptions): FastifyPluginAsync {
	const { recorder, db, dataDir } = options;
	return async function plugin(app: FastifyInstance): Promise<void> {
		app.get("/api/logs", async (request) => {
			const params = request.query as Record<string, string | string[] | undefined>;
			const query = toQuery(params);
			if (single(params.countOnly) === "true") return { total: countCalls(db, query) };
			// The synchronous listed rows and revision reflect the same recorder state.
			return { ...listCalls(db, query), revision: recorder.revision() };
		});

		app.get("/api/logs/stream", async (_request, reply) => {
			reply.hijack();
			const raw = reply.raw;
			raw.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache, no-transform",
				connection: "keep-alive",
				"x-accel-buffering": "no",
			});
			sseWrite(raw, ": connected\n\n");
			const unsubscribe = recorder.subscribe((event: CallRecorderEvent) => {
				sseWrite(raw, `event: ${event.type}\ndata: ${JSON.stringify({ ...event, revision: recorder.revision() })}\n\n`);
			});
			const heartbeat = setInterval(() => {
				sseWrite(raw, `: heartbeat ${Date.now()}\n\n`);
			}, SSE_HEARTBEAT_MS);
			heartbeat.unref();
			const cleanup = () => {
				clearInterval(heartbeat);
				unsubscribe();
			};
			raw.on("close", cleanup);
			raw.on("error", cleanup);
		});

		app.get<{ Params: { id: string } }>("/api/logs/:id", async (request, reply) => {
			const detail = getCallDetail(db, dataDir, request.params.id);
			if (detail === null) {
				return reply.code(404).send({ error: { code: "NOT_FOUND", message: "call not found" } });
			}
			return detail;
		});
	};
}
