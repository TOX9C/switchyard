import type { FastifyInstance } from "fastify";
import { localDay } from "../usage/day.ts";
import { buildUsageTree } from "../usage/tree.ts";
import type { ServerDeps } from "./v1.ts";
import { isRecord, sendError, USAGE_BREAKDOWNS, type UsageBreakdown } from "./validate.ts";

export function registerUsageApi(app: FastifyInstance, deps: ServerDeps): void {
	app.get("/api/usage", async (request, reply) => {
		const q = request.query;
		if (!isRecord(q)) {
			return sendError(reply, 400, "INVALID_REQUEST", "invalid query string");
		}
		const rangeRaw = q.range;
		if (rangeRaw !== "today" && rangeRaw !== "month" && rangeRaw !== "all") {
			return sendError(
				reply,
				400,
				"INVALID_REQUEST",
				'range must be "today", "month", or "all"',
			);
		}
		let by: UsageBreakdown | undefined;
		if (q.by !== undefined) {
			if (
				typeof q.by !== "string" ||
				!(USAGE_BREAKDOWNS as readonly string[]).includes(q.by)
			) {
				return sendError(
					reply,
					400,
					"INVALID_REQUEST",
					`by must be one of ${USAGE_BREAKDOWNS.join(", ")}`,
				);
			}
			by = q.by as UsageBreakdown;
		}
		const today = localDay(deps.now(), deps.tz);
		const range =
			rangeRaw === "all"
				? ("all" as const)
				: rangeRaw === "today"
					? { fromDay: today, toDay: today }
					: { fromDay: `${today.slice(0, 7)}-01`, toDay: today };
		const out: Record<string, unknown> = {
			range,
			totals: deps.repo.usageTotals(range),
		};
		if (by !== undefined) out.rows = deps.repo.usageBreakdown(by, range);
		return out;
	});

	// Provider > model > account tree with exact speed figures.
	app.get("/api/usage/tree", async (request, reply) => {
		const q = isRecord(request.query) ? request.query : {};
		const raw = q.range ?? "today";
		if (raw !== "today" && raw !== "month" && raw !== "all") {
			return sendError(reply, 400, "INVALID_REQUEST", 'range must be "today", "month", or "all"');
		}
		const today = localDay(deps.now(), deps.tz);
		const range =
			raw === "all"
				? ("all" as const)
				: raw === "today"
					? { fromDay: today, toDay: today }
					: { fromDay: `${today.slice(0, 7)}-01`, toDay: today };
		return { range, tree: buildUsageTree(deps.repo.usageDetail(range)) };
	});

	// Every upstream key that made an attempt in the range, busiest first.
	app.get("/api/usage/keys", async (request, reply) => {
		const q = isRecord(request.query) ? request.query : {};
		const raw = q.range ?? "today";
		if (raw !== "today" && raw !== "month" && raw !== "all") {
			return sendError(reply, 400, "INVALID_REQUEST", 'range must be "today", "month", or "all"');
		}
		const today = localDay(deps.now(), deps.tz);
		const range =
			raw === "all"
				? ("all" as const)
				: raw === "today"
					? { fromDay: today, toDay: today }
					: { fromDay: `${today.slice(0, 7)}-01`, toDay: today };
		return { range, keys: deps.repo.keyUsage(range) };
	});

	// Requests per local hour for one day (default today), for the traffic chart.
	app.get("/api/usage/hourly", async (request, reply) => {
		const q = isRecord(request.query) ? request.query : {};
		const day = q.day === undefined ? localDay(deps.now(), deps.tz) : q.day;
		if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
			return sendError(reply, 400, "INVALID_REQUEST", "day must be YYYY-MM-DD");
		}
		return { day, hours: deps.repo.hourlyUsage(day) };
	});
}
