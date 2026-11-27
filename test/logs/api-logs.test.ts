import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { buildServer } from "../../src/http/server.ts";
import { logRoutes } from "../../src/http/api-logs.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { makeCall, tempDirs } from "./helpers.ts";

function buildApp(db: import("node:sqlite").DatabaseSync, dataDir: string) {
	const app = buildServer();
	const recorder = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	app.register(logRoutes({ recorder, db, dataDir }));
	return { app, recorder };
}

test("GET /api/logs lists calls with facets", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const { app, recorder } = buildApp(db, dataDir);
	recorder.begin(makeCall({ id: "api-1", state: "done", endedAt: 1, status: 200 }));
	recorder.begin(makeCall({ id: "api-2", state: "streaming" }));

	const res = await app.inject({ method: "GET", url: "/api/logs", headers: { host: "127.0.0.1" } });
	assert.equal(res.statusCode, 200);
	const body = res.json() as { calls: Array<{ id: string }>; total: number; facets: { providers: string[] } };
	assert.equal(body.total, 2);
	assert.deepEqual(body.calls.map((c) => c.id).sort(), ["api-1", "api-2"]);
	assert.deepEqual(body.facets.providers, ["nvidia"]);

	const filtered = await app.inject({ method: "GET", url: "/api/logs?state=running", headers: { host: "127.0.0.1" } });
	assert.deepEqual((filtered.json() as { calls: Array<{ id: string }> }).calls.map((c) => c.id), ["api-2"]);
	await app.close();
	db.close();
});

test("GET /api/logs/:id returns detail or 404", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const { app, recorder } = buildApp(db, dataDir);
	recorder.begin(makeCall({ id: "api-detail", state: "done", endedAt: 1 }));

	const res = await app.inject({ method: "GET", url: "/api/logs/api-detail", headers: { host: "127.0.0.1" } });
	assert.equal(res.statusCode, 200);
	const body = res.json() as { call: { id: string }; artifactState: string };
	assert.equal(body.call.id, "api-detail");
	assert.equal(body.artifactState, "none");

	const missing = await app.inject({ method: "GET", url: "/api/logs/nope", headers: { host: "127.0.0.1" } });
	assert.equal(missing.statusCode, 404);
	await app.close();
	db.close();
});

test("GET /api/logs/stream emits recorder events as SSE", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const { app, recorder } = buildApp(db, dataDir);
	await app.listen({ host: "127.0.0.1", port: 0 });
	const address = app.server.address() as AddressInfo;

	const controller = new AbortController();
	const response = await fetch(`http://127.0.0.1:${address.port}/api/logs/stream`, {
		headers: { host: `127.0.0.1:${address.port}` },
		signal: controller.signal,
	});
	assert.equal(response.status, 200);
	assert.equal(response.headers.get("content-type"), "text/event-stream");
	const reader = response.body?.getReader();
	assert.ok(reader);
	const decoder = new TextDecoder();

	// Read the connect comment first.
	let buffer = "";
	const readUntil = async (needle: string, timeoutMs = 3000): Promise<string> => {
		const deadline = Date.now() + timeoutMs;
		while (!buffer.includes(needle)) {
			if (Date.now() > deadline) throw new Error(`timed out waiting for ${needle}; got: ${buffer}`);
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
		}
		return buffer;
	};

	await readUntil(": connected");
	recorder.begin(makeCall({ id: "sse-1", state: "pending" }));
	const seen = await readUntil('"type":"upsert"');
	assert.ok(seen.includes('"id":"sse-1"'));
	assert.ok(seen.includes("event: upsert"));

	recorder.update("sse-1", { state: "streaming" });
	await readUntil('"state":"streaming"');

	controller.abort();
	await app.close();
	db.close();
});
