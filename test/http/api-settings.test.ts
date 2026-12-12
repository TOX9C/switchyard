import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder, type CallRecorder } from "../../src/logs/recorder.ts";
import { sessionTtlMs } from "../../src/pipeline/deps.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { makeArtifact, makeCall } from "../logs/helpers.ts";
import { TEST_SECRET_ENV } from "../pipeline/helpers.ts";

async function makeApp(t: TestContext): Promise<{ app: FastifyInstance; db: DatabaseSync; dataDir: string; recorder: CallRecorder }> {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-api-settings-"));
	const db = openDb(join(dir, "switchyard.sqlite"));
	const dataDir = join(dir, "data");
	const secrets = loadSecretBox(TEST_SECRET_ENV);
	const recorder = createCallRecorder({ db, dataDir });
	const app = await buildApp({
		db,
		secrets,
		executors: new Map(),
		recorder,
		bindings: createBindingCache({ ttlMs: () => sessionTtlMs(db) }),
		dataDir,
	});
	t.after(async () => {
		await app.close();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { app, db, dataDir, recorder };
}

test("GET /api/settings returns defaults and per-provider strategies", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });
	upsertProvider(db, { id: "antigravity" });
	const defaults = await app.inject({ method: "GET", url: "/api/settings" });
	assert.equal(defaults.json()["routing.sessionTtlMs"], 1_800_000);
	assert.equal(sessionTtlMs(db), 1_800_000);
	putSetting(db, "routing.sessionTtlMs", 42_000);
	assert.equal(sessionTtlMs(db), 42_000);

	const res = await app.inject({ method: "GET", url: "/api/settings" });
	assert.equal(res.statusCode, 200);
	const settings = res.json() as Record<string, unknown>;
	assert.equal(settings["routing.sessionTtlMs"], 42_000);
	assert.equal(settings["routing.rebindOn"], "any");
	assert.equal(settings["routing.firstByteTimeoutMs"], 300_000);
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

test("PATCH /api/settings reconciles the disk cap while idle, only after a successful patch", async (t) => {
	const { app, db, dataDir, recorder } = await makeApp(t);
	const call = makeCall({ id: "idle-cap", startedAt: Date.now() });
	recorder.begin(call);
	recorder.finish(call.id, { state: "failed", endedAt: call.startedAt }, makeArtifact());
	await recorder.flush();
	const artifact = db.prepare("SELECT state, artifact_path FROM calls WHERE id = ?");
	const path = artifact.get(call.id)?.artifact_path;
	assert.ok(typeof path === "string");
	const absolutePath = join(dataDir, path);
	assert.equal(existsSync(absolutePath), true);

	const patch = (payload: Record<string, unknown>) => app.inject({ method: "PATCH", url: "/api/settings", payload });
	assert.equal((await patch({ "logs.retentionBytes": 0, "unknown.key": true })).statusCode, 400);
	await recorder.flush();
	assert.equal((await app.inject({ url: "/api/settings" })).json()["logs.retentionBytes"], 2 * 1024 * 1024 * 1024);
	assert.equal(existsSync(absolutePath), true);

	assert.equal((await patch({ "logs.retentionBytes": 0 })).statusCode, 200);
	await recorder.flush();
	assert.equal(existsSync(absolutePath), false);
	assert.equal(artifact.get(call.id)?.state, "failed");
	assert.equal(artifact.get(call.id)?.artifact_path, null);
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
		{ "routing.firstByteTimeoutMs": 0 },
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
