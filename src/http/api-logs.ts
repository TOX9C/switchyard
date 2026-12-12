// Fastify routes for the call logs: list+facets, detail, and the SSE feed that
// replaces OmniRoute's 2-10s polling of /api/usage/call-logs.
import type { FastifyInstance, FastifyPluginAsync } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import type { CallRecorder, CallRecorderEvent } from "../logs/recorder.ts";
import { countCalls, getCallDetail, listCalls, type CallQuery, type CallSort } from "../logs/query.ts";

const SORTS = new Set<CallSort>(["time", "duration", "tps", "tokens"]);
const SSE_HEARTBEAT_MS = 15_000;
const SSE_BACKLOG_BYTES = 256 * 1024;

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
		includeFacets: single(query.includeFacets as string | string[] | undefined) !== "false",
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

export type LogRoutesOptions = {
	recorder: CallRecorder;
	db: DatabaseSync;
	dataDir: string;
};

export function logRoutes(options: LogRoutesOptions): FastifyPluginAsync {
	const { recorder, db, dataDir } = options;
	return async function plugin(app: FastifyInstance): Promise<void> {
		const subscribers = new Set<() => void>();
		let closing = false;
		app.addHook("preClose", async () => {
			closing = true;
			for (const close of subscribers) close();
		});

		app.get("/api/logs", async (request) => {
			const params = request.query as Record<string, string | string[] | undefined>;
			const query = toQuery(params);
			if (single(params.countOnly) === "true") return { total: countCalls(db, query) };
			// The synchronous listed rows and revision reflect the same recorder state.
			return { ...listCalls(db, query), revision: recorder.revision() };
		});

		app.get("/api/logs/stream", async (_request, reply) => {
			if (closing) return reply.code(503).send();
			reply.hijack();
			const raw = reply.raw;
			raw.writeHead(200, {
				"content-type": "text/event-stream",
				"cache-control": "no-cache, no-transform",
				connection: "keep-alive",
				"x-accel-buffering": "no",
			});
			const queue: { chunk: string; bytes: number }[] = [];
			let queuedBytes = 0;
			let closed = false;
			let blocked = false;
			const write = (chunk: string): void => {
				try {
					blocked = !raw.write(chunk);
				} catch {
					destroy();
				}
			};
			const drain = () => {
				blocked = false;
				while (!closed && !blocked && queue.length > 0) {
					const frame = queue.shift()!;
					queuedBytes -= frame.bytes;
					write(frame.chunk);
				}
			};
			const unsubscribe = recorder.subscribe((event: CallRecorderEvent) => {
				if (closed) return;
				const chunk = `event: ${event.type}\ndata: ${JSON.stringify({ ...event, revision: recorder.revision() })}\n\n`;
				if (!blocked && queue.length === 0) {
					write(chunk);
					return;
				}
				const bytes = Buffer.byteLength(chunk);
				// On reconnect the dashboard refetches; never silently drop events.
				if (queuedBytes + bytes > SSE_BACKLOG_BYTES) {
					destroy();
					return;
				}
				queue.push({ chunk, bytes });
				queuedBytes += bytes;
			});
			const heartbeat = setInterval(() => {
				if (!blocked && queue.length === 0) write(`: heartbeat ${Date.now()}\n\n`);
			}, SSE_HEARTBEAT_MS);
			heartbeat.unref();
			const cleanup = () => {
				if (closed) return;
				closed = true;
				clearInterval(heartbeat);
				unsubscribe();
				queue.length = 0;
				raw.off("drain", drain);
				subscribers.delete(close);
			};
			const destroy = () => {
				cleanup();
				raw.destroy();
			};
			const close = () => {
				if (blocked || queue.length > 0) return destroy();
				cleanup();
				raw.end();
			};
			subscribers.add(close);
			raw.on("drain", drain);
			raw.once("close", cleanup);
			raw.once("error", destroy);
			write(": connected\n\n");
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
