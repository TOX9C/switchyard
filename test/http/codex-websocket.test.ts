import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { buildApp } from "../../src/http/app.ts";
import { createCodexExecutor } from "../../src/providers/codex.ts";
import { addAccount, makeHarness } from "../pipeline/helpers.ts";
import { getAccount, upsertAccount } from "../../src/storage/accounts.ts";

// Both legs use actual loopback WebSocket handshakes; only the vendor is a fixture.
test("opt-in Codex WebSocket keeps incremental turns on one upstream socket", { timeout: 8000 }, async (t) => {
	const refused: string[] = [];
	const upstream = new WebSocketServer({
		port: 0, host: "127.0.0.1",
		verifyClient: ({ req }, accept) => {
			if (req.headers.authorization === "Bearer sk-codex-refused") {
				refused.push(req.headers.authorization);
				accept(false, 401);
			} else accept(true);
		},
	});
	t.after(() => { for (const client of upstream.clients) client.terminate(); upstream.close(); });
	await once(upstream, "listening");
	const address = upstream.address();
	assert.ok(address && typeof address !== "string");
	const frames: Record<string, unknown>[] = [];
	let sockets = 0;
	let drop = false;
	let rejectTurn = false;
	upstream.on("connection", (socket) => {
		sockets++;
		socket.on("message", (data) => {
			frames.push(JSON.parse(data.toString()));
			if (drop) { socket.terminate(); return; }
			if (rejectTurn) {
				socket.send(JSON.stringify({ type: "error", status: 404, error: { code: "previous_response_not_found", message: "fixture lost state" } }));
				return;
			}
			socket.send(JSON.stringify({ type: "response.completed", response: { id: `resp_${frames.length}`, output: [], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } }));
		});
	});
	const executor = createCodexExecutor();
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "codex-one", provider: "codex" });
	addAccount(h.db, h.secrets, { id: "codex-refused", provider: "codex", priority: -1 });
	const app = await buildApp({ ...h.deps, dataDir: h.dataDir, codexWebSockets: true,
		codexSocket: (url, headers) => {
			assert.equal(url, "wss://api.openai.com/v1/responses");
			assert.match(headers["openai-beta"] ?? "", /responses_websockets/);
			return new WebSocket(`ws://127.0.0.1:${address.port}/responses`, { headers });
		},
	});
	t.after(() => app.close());
	const url = (await app.listen({ host: "127.0.0.1", port: 0 })).replace(/^http/, "ws") + "/v1/responses";
	const client = new WebSocket(url);
	t.after(() => client.terminate());
	const [upgradeRes] = await once(client, "upgrade");
	assert.equal(upgradeRes.headers["x-codex-websocket-max-message-bytes"], String(256 * 1024 * 1024));
	if (client.readyState !== WebSocket.OPEN) await once(client, "open");
	const first = once(client, "message");
	client.send(JSON.stringify({ type: "response.create", model: "codex/gpt-6.2-sol", generate: false, input: [] }));
	assert.equal(JSON.parse((await first)[0].toString()).response.id, "resp_1");
	const next = once(client, "message");
	const delta = [{ type: "message", role: "user", content: [{ type: "input_text", text: "continue" }] }];
	client.send(JSON.stringify({ type: "response.create", model: "codex/gpt-6.2-sol", previous_response_id: "resp_1", input: delta, parallel_tool_calls: false }));
	assert.equal(JSON.parse((await next)[0].toString()).response.id, "resp_2");
	assert.equal(sockets, 1);
	assert.equal(frames[0]?.generate, false);
	assert.equal(frames[1]?.previous_response_id, "resp_1");
	assert.equal(frames[1]?.parallel_tool_calls, false);
	assert.equal(frames[1]?.model, "gpt-6.2-sol");
	assert.equal(frames[1]?.stream, undefined);
	assert.deepEqual(frames[1]?.input, delta);
	assert.equal(h.db.prepare("SELECT count(*) AS n FROM calls WHERE state='done'").get()?.n, 2);
	const rejected = once(client, "message");
	client.send(JSON.stringify({ type: "response.create", previous_response_id: "wrong", input: delta }));
	assert.equal(JSON.parse((await rejected)[0].toString()).code, "previous_response_not_found");
	assert.equal(frames.length, 2);
	const pinned = getAccount(h.db, "codex-one");
	assert.ok(pinned);
	addAccount(h.db, h.secrets, { id: "codex-other", provider: "codex", priority: -1 });
	upsertAccount(h.db, { ...pinned, enabled: false });
	const blocked = once(client, "message");
	const pinClose = once(client, "close");
	client.send(JSON.stringify({ type: "response.create", previous_response_id: "resp_2", input: delta }));
	assert.equal(JSON.parse((await blocked)[0].toString()).status, 429);
	assert.equal((await pinClose)[0], 1012);
	assert.equal(frames.length, 2);
	assert.equal(sockets, 1);
	const reconnect = new WebSocket(url);
	t.after(() => reconnect.terminate());
	await once(reconnect, "open");
	const stale = once(reconnect, "message");
	reconnect.send(JSON.stringify({ type: "response.create", model: "codex/gpt-6.2-sol", previous_response_id: "resp_2", input: delta }));
	assert.equal(JSON.parse((await stale)[0].toString()).code, "previous_response_not_found");
	const replay = once(reconnect, "message");
	reconnect.send(JSON.stringify({ type: "response.create", model: "codex/gpt-6.2-sol", input: delta }));
	assert.equal(JSON.parse((await replay)[0].toString()).response.id, "resp_3");
	assert.equal(sockets, 2);
	drop = true;
	const dropped = once(reconnect, "close");
	reconnect.send(JSON.stringify({ type: "response.create", previous_response_id: "resp_3", input: delta }));
	assert.equal((await dropped)[0], 1012);
	assert.equal(frames.length, 4);
	assert.equal(sockets, 2);
	addAccount(h.db, h.secrets, { id: "codex-fresh", provider: "codex", priority: -2 });
	const invalid = new WebSocket(url);
	t.after(() => invalid.terminate());
	await once(invalid, "open");
	drop = false;
	rejectTurn = true;
	const failed = once(invalid, "message");
	const errorClose = once(invalid, "close");
	invalid.send(JSON.stringify({ type: "response.create", model: "codex/gpt-6.2-sol", input: delta }));
	const failure = JSON.parse((await failed)[0].toString());
	assert.equal(failure.status, 404);
	assert.equal(failure.error.code, "previous_response_not_found");
	await errorClose;
	const call = h.db.prepare("SELECT status, failure FROM calls ORDER BY rowid DESC LIMIT 1").get();
	assert.equal(call?.status, 400);
	assert.equal(call?.failure, "bad_request");
	assert.equal(h.db.prepare("SELECT count(*) AS n FROM account_model_state WHERE account_id='codex-fresh'").get()?.n, 0);
	assert.equal(refused.length, 1);
	assert.equal(h.db.prepare("SELECT count(*) AS n FROM call_attempts WHERE account_id='codex-refused' AND status=401").get()?.n, 1);

	const foreign = new WebSocket(url, { origin: "https://unrelated.example" });
	foreign.on("error", () => {});
	t.after(() => foreign.terminate());
	const [, response] = await once(foreign, "unexpected-response");
	assert.equal(response.statusCode, 403);
	response.resume();
});

test("Responses upgrade is not enabled by default", { timeout: 5000 }, async (t) => {
	const h = makeHarness(t, [createCodexExecutor()]);
	const app = await buildApp({ ...h.deps, dataDir: h.dataDir });
	t.after(() => app.close());
	const url = await app.listen({ host: "127.0.0.1", port: 0 });
	const result = await fetch(`${url}/v1/responses`);
	assert.equal(result.status, 404);
});
