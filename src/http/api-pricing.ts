// Pricing API: GET /api/pricing lists overrides plus snapshot metadata,
// PUT /api/pricing/:model writes a manual override (never touched by
// refresh), POST /api/pricing/refresh re-fetches the models.dev snapshot.
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { isRecord } from "../pipeline/prepare.ts";
import { loadPriceBook } from "../pricing/pricing.ts";
import { refreshPrices, type PricingFetch } from "../pricing/refresh.ts";

export type PricingRoutesDeps = {
	db: DatabaseSync;
	now?: () => number;
	// Injectable for tests; defaults to global fetch.
	fetch?: PricingFetch;
};

type OverrideRow = Record<string, unknown>;

const RATE_FIELDS = ["input", "cache_read", "cache_write", "output", "reasoning"] as const;
type RateField = (typeof RATE_FIELDS)[number];

function sendError(reply: FastifyReply, status: number, code: string, message: string) {
	return reply.code(status).send({ error: { code, message } });
}

function overrideRows(db: DatabaseSync): OverrideRow[] {
	return db
		.prepare(
			`SELECT model, input, cache_read, cache_write, output, reasoning, source, updated_at
			FROM pricing_overrides ORDER BY model`,
		)
		.all() as OverrideRow[];
}

function parseRates(body: unknown): Partial<Record<RateField, number>> | null {
	if (!isRecord(body)) return null;
	const rates: Partial<Record<RateField, number>> = {};
	let seen = 0;
	for (const field of RATE_FIELDS) {
		const value = body[field];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
		rates[field] = value;
		seen += 1;
	}
	// camelCase aliases match the price-book shape.
	for (const [camel, snake] of [
		["cacheRead", "cache_read"],
		["cacheWrite", "cache_write"],
	] as const) {
		const value = body[camel];
		if (value === undefined) continue;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
		rates[snake] = value;
		seen += 1;
	}
	return seen === 0 ? null : rates;
}

export function pricingRoutes(deps: PricingRoutesDeps) {
	const now = deps.now ?? (() => Date.now());
	const fetchImpl: PricingFetch =
		deps.fetch ??
		(async (url) => {
			const res = await fetch(url);
			return { ok: res.ok, status: res.status, json: () => res.json() };
		});
	return async function routes(app: FastifyInstance): Promise<void> {
		app.get("/api/pricing", async () => {
			const book = loadPriceBook();
			return {
				snapshot: { source: book.source, fetchedAt: book.fetchedAt, models: Object.keys(book.models).length },
				overrides: overrideRows(deps.db),
			};
		});

		app.put("/api/pricing/:model", async (request: FastifyRequest, reply: FastifyReply) => {
			const model = (request.params as Record<string, unknown>).model;
			if (typeof model !== "string" || model === "") {
				return sendError(reply, 400, "INVALID_REQUEST", "model is required");
			}
			const rates = parseRates(request.body);
			if (rates === null) {
				return sendError(reply, 400, "INVALID_REQUEST", "body must set at least one non-negative rate (USD per 1M tokens)");
			}
			deps.db
				.prepare(
					`INSERT INTO pricing_overrides(model, input, cache_read, cache_write, output, reasoning, source, updated_at)
					VALUES(?, ?, ?, ?, ?, ?, 'manual', ?)
					ON CONFLICT(model) DO UPDATE SET
						input = excluded.input,
						cache_read = excluded.cache_read,
						cache_write = excluded.cache_write,
						output = excluded.output,
						reasoning = excluded.reasoning,
						source = 'manual',
						updated_at = excluded.updated_at`,
				)
				.run(
					model,
					rates.input ?? null,
					rates.cache_read ?? null,
					rates.cache_write ?? null,
					rates.output ?? null,
					rates.reasoning ?? null,
					now(),
				);
			return { model, source: "manual" };
		});

		app.post("/api/pricing/refresh", async (_request: FastifyRequest, reply: FastifyReply) => {
			try {
				return await refreshPrices(deps.db, fetchImpl, now());
			} catch (error) {
				return sendError(
					reply,
					502,
					"UPSTREAM_ERROR",
					error instanceof Error ? error.message : "pricing refresh failed",
				);
			}
		});
	};
}
