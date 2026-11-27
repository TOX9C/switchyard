import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";
import { openDb } from "../../src/storage/db.ts";
import type { TokenBreakdown } from "../../src/domain/usage.ts";
import { recordCall } from "../../src/usage/rollup.ts";
import { usageRoutes } from "../../src/http/api-usage.ts";

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);

const breakdown: TokenBreakdown = {
	quality: "complete",
	total: 16,
	input: { total: 10, uncached: 6, cacheRead: 4, cacheWrite: 0 },
	output: { total: 6, nonReasoning: 1, reasoning: 5 },
	unclassified: 0,
};

async function setup() {
	const db = openDb(":memory:");
	recordCall(
		db,
		{
			now: NOW,
			provider: "nvidia",
			accountId: "nvidia--main--key-a",
			model: "llama",
			clientProtocol: "openai-chat",
			ok: true,
			tokens: breakdown,
			latencyMs: 1000,
			ttftMs: 200,
			genMs: 800,
		},
		{ timeZone: "UTC" },
	);
	const app = Fastify({ logger: false });
	await app.register(usageRoutes(db, { now: NOW, timeZone: "UTC" }));
	return { app, db };
}

test("GET /api/usage returns totals for the default today range", async () => {
	const { app, db } = await setup();
	const response = await app.inject({ method: "GET", url: "/api/usage" });
	assert.equal(response.statusCode, 200);
	const body = response.json();
	assert.equal(body.range, "today");
	assert.equal(body.bucket, "hour");
	assert.equal(body.totals.requests, 1);
	assert.equal(body.totals.input.total, 10);
	assert.equal(body.totals.output.reasoning, 5);
	assert.equal(body.totals.tokensPerSecond, 6 / 0.8);
	assert.equal(body.groups[0].key, "nvidia");
	assert.equal(body.groups[0].children[0].key, "nvidia/llama");
	assert.equal(body.groups[0].children[0].children[0].key, "nvidia--main--key-a");
	await app.close();
	db.close();
});

test("GET /api/usage honors every range", async () => {
	const { app, db } = await setup();
	for (const range of ["today", "24h", "7d", "30d", "all"]) {
		const response = await app.inject({ method: "GET", url: `/api/usage?range=${range}` });
		assert.equal(response.statusCode, 200, range);
		assert.equal(response.json().range, range);
	}
	await app.close();
	db.close();
});

test("GET /api/usage honors sort and dir", async () => {
	const { app, db } = await setup();
	const asc = await app.inject({ method: "GET", url: "/api/usage?range=all&sort=name&dir=asc" });
	assert.equal(asc.statusCode, 200);
	const desc = await app.inject({ method: "GET", url: "/api/usage?range=all&sort=name&dir=desc" });
	assert.equal(desc.statusCode, 200);
	await app.close();
	db.close();
});

test("GET /api/usage rejects an unknown range, sort or dir", async () => {
	const { app, db } = await setup();
	for (const url of ["/api/usage?range=week", "/api/usage?sort=bytes", "/api/usage?dir=up"]) {
		const response = await app.inject({ method: "GET", url });
		assert.equal(response.statusCode, 400, url);
		assert.equal(response.json().error.code, "INVALID_REQUEST");
	}
	await app.close();
	db.close();
});
