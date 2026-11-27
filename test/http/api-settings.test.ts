import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { TEST_SECRET_ENV } from "../pipeline/helpers.ts";

async function makeApp(t: TestContext): Promise<{ app: FastifyInstance; db: DatabaseSync }> {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-api-settings-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const db = openDb(join(dir, "switchyard.sqlite"));
	const dataDir = join(dir, "data");
	const secrets = loadSecretBox(TEST_SECRET_ENV);
	const app = await buildApp({
		db,
		secrets,
		executors: new Map(),
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
	});
	t.after(() => app.close());
	return { app, db };
}

test("GET /api/settings returns defaults and per-provider strategies", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });
	upsertProvider(db, { id: "antigravity" });
	putSetting(db, "routing.sessionTtlMs", 42_000);

	const res = await app.inject({ method: "GET", url: "/api/settings" });
	assert.equal(res.statusCode, 200);
	const settings = res.json() as Record<string, unknown>;
	assert.equal(settings["routing.sessionTtlMs"], 42_000);
	assert.equal(settings["routing.rebindOn"], "any");
	assert.equal(settings["pipeline.firstByteTimeoutMs"], 120_000);
	assert.equal(settings["logs.retentionDays"], 7);
	assert.equal(settings["logs.retentionBytes"], 2 * 1024 * 1024 * 1024);
	assert.equal(settings["logs.retentionFailedDays"], 30);
	assert.equal(settings["routing.strategy.nvidia"], "round-robin");
	assert.equal(settings["routing.strategy.antigravity"], "soonest-reset");
});

test("PATCH /api/settings applies validated values", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });

	const res = await app.inject({
		method: "PATCH",
		url: "/api/settings",
		payload: {
			"routing.sessionTtlMs": 60_000,
			"routing.rebindOn": "quota",
			"logs.retentionDays": 14,
			"routing.strategy.nvidia": "fill-first",
		},
	});
	assert.equal(res.statusCode, 200);
	const settings = res.json() as Record<string, unknown>;
	assert.equal(settings["routing.sessionTtlMs"], 60_000);
	assert.equal(settings["routing.rebindOn"], "quota");
	assert.equal(settings["logs.retentionDays"], 14);
	assert.equal(settings["routing.strategy.nvidia"], "fill-first");

	// null clears a per-provider strategy back to the default.
	const cleared = await app.inject({
		method: "PATCH",
		url: "/api/settings",
		payload: { "routing.strategy.nvidia": null },
	});
	assert.equal(cleared.statusCode, 200);
	assert.equal((cleared.json() as Record<string, unknown>)["routing.strategy.nvidia"], "round-robin");
});

test("PATCH /api/settings rejects unknown keys and bad values", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });

	const cases: Array<Record<string, unknown>> = [
		{ "totally.unknown": 1 },
		{ "routing.strategy.ghost-provider": "round-robin" },
		{ "routing.sessionTtlMs": -5 },
		{ "routing.sessionTtlMs": 1.5 },
		{ "routing.sessionTtlMs": "60000" },
		{ "routing.rebindOn": "sometimes" },
		{ "pipeline.firstByteTimeoutMs": 0 },
		{ "logs.retentionDays": 0 },
		{ "logs.retentionBytes": -1 },
		{ "logs.retentionFailedDays": 3.14 },
		{ "routing.strategy.nvidia": "chaos" },
		{ "routing.strategy.nvidia": 42 },
	];
	for (const payload of cases) {
		const res = await app.inject({ method: "PATCH", url: "/api/settings", payload });
		assert.equal(res.statusCode, 400, JSON.stringify(payload));
		assert.ok((res.json() as { error: { message: string } }).error.message.length > 0);
	}

	const badBody = await app.inject({ method: "PATCH", url: "/api/settings", payload: [] });
	assert.equal(badBody.statusCode, 400);
});
