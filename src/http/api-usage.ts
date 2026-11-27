// Usage API: GET /api/usage?range=today|24h|7d|30d|all&sort=tokens|requests|cost|name&dir=asc|desc
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import {
	queryUsage,
	type UsageDir,
	type UsageQueryOptions,
	type UsageRange,
	type UsageSort,
} from "../usage/query.ts";

export type UsageRoutesOptions = UsageQueryOptions;

const RANGES: readonly UsageRange[] = ["today", "24h", "7d", "30d", "all"];
const SORTS: readonly UsageSort[] = ["tokens", "requests", "cost", "name"];
const DIRS: readonly UsageDir[] = ["asc", "desc"];

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
	return reply.code(status).send({ error: { code, message } });
}

function param(query: unknown, key: string): string | undefined {
	if (typeof query !== "object" || query === null) return undefined;
	const value = (query as Record<string, unknown>)[key];
	return typeof value === "string" ? value : undefined;
}

export function usageRoutes(db: DatabaseSync, options: UsageRoutesOptions = {}) {
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/usage", async (request: FastifyRequest, reply: FastifyReply) => {
			const rawRange = param(request.query, "range") ?? "today";
			if (!(RANGES as readonly string[]).includes(rawRange)) {
				return sendError(reply, 400, "INVALID_REQUEST", 'range must be "today", "24h", "7d", "30d", or "all"');
			}
			const sortParam = param(request.query, "sort");
			if (sortParam !== undefined && !(SORTS as readonly string[]).includes(sortParam)) {
				return sendError(reply, 400, "INVALID_REQUEST", 'sort must be "tokens", "requests", "cost", or "name"');
			}
			const dirParam = param(request.query, "dir");
			if (dirParam !== undefined && !(DIRS as readonly string[]).includes(dirParam)) {
				return sendError(reply, 400, "INVALID_REQUEST", 'dir must be "asc" or "desc"');
			}
			return queryUsage(db, rawRange as UsageRange, {
				...options,
				...(sortParam === undefined ? {} : { sort: sortParam as UsageSort }),
				...(dirParam === undefined ? {} : { dir: dirParam as UsageDir }),
			});
		});
	};
}
