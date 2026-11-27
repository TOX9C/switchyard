// Usage API: GET /api/usage?range=today|month|all (default today).
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { queryUsage, type UsageQueryOptions, type UsageRange } from "../usage/query.ts";

export type UsageRoutesOptions = UsageQueryOptions;

const RANGES: readonly UsageRange[] = ["today", "month", "all"];

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
	return reply.code(status).send({ error: { code, message } });
}

export function usageRoutes(db: DatabaseSync, options: UsageRoutesOptions = {}) {
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/usage", async (request: FastifyRequest, reply: FastifyReply) => {
			const query = request.query;
			const raw = typeof query === "object" && query !== null ? (query as Record<string, unknown>).range : undefined;
			const range = raw === undefined ? "today" : raw;
			if (typeof range !== "string" || !(RANGES as readonly string[]).includes(range)) {
				return sendError(reply, 400, "INVALID_REQUEST", 'range must be "today", "month", or "all"');
			}
			return queryUsage(db, range as UsageRange, options);
		});
	};
}
