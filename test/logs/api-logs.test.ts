import assert from "node:assert/strict";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { buildServer } from "../../src/http/server.ts";
import { logRoutes } from "../../src/http/api-logs.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { makeCall, tempDirs } from "./helpers.ts";

function buildApp(db: DatabaseSync, dataDir: string) {
	const app = buildServer();
	const recorder = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	app.addHook("onClose", () => recorder.close());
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
	const light = (await app.inject("/api/logs?includeFacets=false")).json();
	assert.deepEqual(light.facets, { providers: [], models: [], accounts: [], clients: [] });
	assert.equal(light.total, body.total);
	assert.equal(light.calls.length, body.calls.length);

	const filtered = await app.inject({ method: "GET", url: "/api/logs?state=running", headers: { host: "127.0.0.1" } });
	assert.deepEqual((filtered.json() as { calls: Array<{ id: string }> }).calls.map((c) => c.id), ["api-2"]);
	await app.close();
	db.close();
});

test("sidebar log count returns a filtered total without selecting rows or facets", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const { app, recorder } = buildApp(db, dataDir);
	t.after(async () => { await app.close(); db.close(); });
	recorder.begin(makeCall({ id: "running" }));
	recorder.begin(makeCall({ id: "finished", state: "done", endedAt: 1 }));
	const prepare = db.prepare.bind(db);
	let prepares = 0;
	db.prepare = (sql) => { prepares++; return prepare(sql); };
	const result = await app.inject("/api/logs?countOnly=true&state=running");
	assert.equal(result.statusCode, 200);
	assert.deepEqual(result.json(), { total: 1 });
	assert.equal(prepares, 1);
});

test("paginated metric sorts break equal values and timestamps by call ID", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const { app, recorder } = buildApp(db, dataDir);
	t.after(async () => { await app.close(); db.close(); });
	for (const id of ["a", "c", "b"]) recorder.begin(makeCall({ id, state: "done", endedAt: 1_700_000_001_000 }));
	for (const sort of ["duration", "tps", "tokens"]) {
		const top = await app.inject(`/api/logs?sort=${sort}&limit=2`);
		const tail = await app.inject(`/api/logs?sort=${sort}&limit=2&offset=2`);
		const ids = (r: typeof top) => r.json<{ calls: { id: string }[] }>().calls.map((c) => c.id);
		assert.deepEqual([...ids(top), ...ids(tail)], ["c", "b", "a"]);
	}
});

test("log page revisions change when a terminal event reorders rows without changing the total", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const { app, recorder } = buildApp(db, dataDir);
	t.after(async () => { await app.close(); db.close(); });
	recorder.begin(makeCall({ id: "running" }));
	recorder.begin(makeCall({ id: "done", state: "done", endedAt: 1_700_000_001_000 }));
	const query = "/api/logs?sort=duration&limit=1&now=1700000030000";
	const first = (await app.inject(query)).json<{ total: number; revision: string }>();
	recorder.finish("running", { state: "done", endedAt: 1_700_000_000_500 }, null);
	const second = (await app.inject(`${query}&offset=1`)).json<typeof first>();
	assert.equal(first.total, second.total);
	assert.notEqual(first.revision, second.revision);
	assert.equal(second.revision, (await app.inject(query)).json<typeof first>().revision);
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

test("app close ends an active log stream before closing the recorder", { timeout: 4_000 }, async (t) => {
	const { db, dataDir } = tempDirs(t);
	const { app } = buildApp(db, dataDir);
	let stream: ServerResponse | undefined;
	app.addHook("onRequest", async (_request, { raw }) => { stream = raw; });
	let streamEndedAtRecorderClose = false;
	app.addHook("onClose", async () => {
		streamEndedAtRecorderClose = stream?.writableEnded === true;
	});
	const url = await app.listen({ host: "127.0.0.1", port: 0 });
	const controller = new AbortController();
	try {
		const response = await fetch(`${url}/api/logs/stream`, {
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(1_500)]),
		});
		const reader = response.body!.getReader();
		assert.equal(new TextDecoder().decode((await reader.read()).value), ": connected\n\n");
		const [eof] = await Promise.all([reader.read(), app.close()]);
		assert.equal(eof.done, true);
		assert.equal(streamEndedAtRecorderClose, true);
	} finally {
		controller.abort();
		await app.close();
		db.close();
	}
});

test("GET /api/logs/stream emits recorder events as SSE and ends on app drain", { timeout: 4_000 }, async (t) => {
	const { db, dataDir } = tempDirs(t);
	const { app, recorder } = buildApp(db, dataDir);
	await app.listen({ host: "127.0.0.1", port: 0 });
	const address = app.server.address() as AddressInfo;

	const controller = new AbortController();
	const response = await fetch(`http://127.0.0.1:${address.port}/api/logs/stream`, {
		headers: { host: `127.0.0.1:${address.port}` },
		signal: AbortSignal.any([controller.signal, AbortSignal.timeout(1_500)]),
	});
	t.after(() => controller.abort());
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
	const page = (await app.inject("/api/logs")).json<{ revision: string }>();
	assert.ok(seen.includes(`"revision":"${page.revision}"`));
	assert.ok(seen.includes('"id":"sse-1"'));
	assert.ok(seen.includes("event: upsert"));

	recorder.update("sse-1", { state: "streaming" });
	await readUntil('"state":"streaming"');

	const [eof] = await Promise.all([reader.read(), app.close()]);
	assert.deepEqual(eof, { value: undefined, done: true });
	db.close();
});

for (const overflow of [false, true]) {
	test(`log SSE ${overflow ? "disconnects a subscriber with a full backlog" : "delivers queued events in order after drain"}`, { timeout: 4_000 }, async (t) => {
		const { db, dataDir } = tempDirs(t);
		const { app, recorder } = buildApp(db, dataDir);
		const active = Promise.withResolvers<ServerResponse>();
		app.addHook("onRequest", async (_request, { raw }) => { active.resolve(raw); });
		const url = await app.listen({ host: "127.0.0.1", port: 0 });
		const controller = new AbortController();
		t.after(async () => { controller.abort(); await app.close(); db.close(); });
		const response = await fetch(`${url}/api/logs/stream`, {
			signal: AbortSignal.any([controller.signal, AbortSignal.timeout(1_500)]),
		});
		const raw = await active.promise;
		const reader = response.body!.getReader();
		assert.equal(Buffer.from((await reader.read()).value!).toString(), ": connected\n\n");
		const socket = raw.socket!;
		socket.cork(); // exercise a real socket drain, not HTTP chunk coalescing
		const closed = once(raw, "close");
		try {
			const label = "a".repeat(80 * 1024);
			const publish = (id: string) => recorder.begin(makeCall({ id, accountLabel: label }));
			publish("first");
			assert.equal(raw.writableNeedDrain, true);
			const buffered = raw.writableLength;
			publish("second");
			if (overflow) {
				for (const id of ["third", "fourth", "fifth"]) publish(id);
				await assert.rejects(reader.read(), { name: "TypeError" });
				await closed;
				assert.equal((await app.inject({ url: "/health" })).statusCode, 200);
				return;
			}
			assert.equal(raw.writableLength, buffered, "the second frame must not enter Node's full write buffer");
			socket.uncork();
			const decoder = new TextDecoder();
			let data = "";
			while (data.split("\n\n").length < 3) {
				const { done, value } = await reader.read();
				assert.equal(done, false);
				data += decoder.decode(value, { stream: true });
			}
			assert.deepEqual(data.trimEnd().split("\n\n").map((frame) => {
				const [event, payload] = frame.split("\n");
				assert.equal(event, "event: upsert");
				return JSON.parse(payload!.slice(6)).call.id;
			}), ["first", "second"]);
		} finally {
			socket.uncork();
		}
	});
}
