import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { openDb } from "../../src/storage/db.ts";
import { pricingRoutes } from "../../src/http/api-pricing.ts";
import type { PricingFetch } from "../../src/pricing/refresh.ts";

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

const DOC = {
	moonshotai: { models: { "llama-3": { cost: { input: 3, output: 6 } } } },
};

function stubFetch(ok = true, status = 200): PricingFetch {
	return async () => ({ ok, status, json: async () => DOC });
}

async function setup(fetchImpl?: PricingFetch) {
	const db = openDb(":memory:");
	db.prepare(
		`INSERT INTO daily_usage(day, provider_id, account_id, model, client_protocol, requests)
		VALUES('2026-01-15', 'p', 'a', 'llama-3', 'openai-chat', 1)`,
	).run();
	const app = Fastify({ logger: false });
	await app.register(
		pricingRoutes({ db, now: () => NOW, ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }) }),
	);
	return { app, db };
}

test("GET /api/pricing returns snapshot metadata and overrides", async () => {
	const { app, db } = await setup();
	const response = await app.inject({ method: "GET", url: "/api/pricing" });
	assert.equal(response.statusCode, 200);
	const body = response.json();
	assert.equal(typeof body.snapshot.source, "string");
	assert.ok(Array.isArray(body.overrides));
	await app.close();
	db.close();
});

test("PUT /api/pricing/:model writes a manual override", async () => {
	const { app, db } = await setup();
	const response = await app.inject({
		method: "PUT",
		url: "/api/pricing/llama-3",
		payload: { input: 1.5, cacheRead: 0.5, output: 3 },
	});
	assert.equal(response.statusCode, 200);
	const row = db
		.prepare("SELECT model, input, cache_read, output, source FROM pricing_overrides WHERE model = 'llama-3'")
		.get() as Record<string, unknown>;
	assert.equal(row.input, 1.5);
	assert.equal(row.cache_read, 0.5);
	assert.equal(row.source, "manual");
	await app.close();
	db.close();
});

test("PUT /api/pricing/:model rejects empty or negative rates", async () => {
	const { app, db } = await setup();
	for (const payload of [{}, { input: -1 }, { input: "x" }]) {
		const response = await app.inject({ method: "PUT", url: "/api/pricing/m", payload });
		assert.equal(response.statusCode, 400, JSON.stringify(payload));
	}
	await app.close();
	db.close();
});

test("POST /api/pricing/refresh stores prices for models in use", async () => {
	const { app, db } = await setup(stubFetch());
	const response = await app.inject({ method: "POST", url: "/api/pricing/refresh" });
	assert.equal(response.statusCode, 200);
	const body = response.json();
	assert.equal(body.priced, 1);
	const row = db
		.prepare("SELECT input, output, source FROM pricing_overrides WHERE model = 'p/llama-3'")
		.get() as Record<string, unknown>;
	assert.equal(row.input, 3);
	assert.equal(row.source, "refresh");
	await app.close();
	db.close();
});

test("POST /api/pricing/refresh reports upstream failure as 502", async () => {
	const { app, db } = await setup(stubFetch(false, 503));
	const response = await app.inject({ method: "POST", url: "/api/pricing/refresh" });
	assert.equal(response.statusCode, 502);
	assert.equal(response.json().error.code, "UPSTREAM_ERROR");
	await app.close();
	db.close();
});
