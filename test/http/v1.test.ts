import assert from "node:assert/strict";
import { createServer, request, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AddressInfo } from "node:net";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/http/app.ts";
import { credentialFor } from "../../src/credentials/store.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";
import { createExecutors } from "../../src/providers/registry.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertAccount } from "../../src/storage/accounts.ts";
import { listProviderModels, setProviderModelEnabled, syncProviderModels, upsertProvider } from "../../src/storage/providers.ts";
import { createAccount } from "../../src/domain/account.ts";
import {
	addAccount,
	TEST_SECRET_ENV,
	stubExecutor,
	jsonUpstream,
	chatCompletion,
	openAIChunk,
	sseUpstream,
	SSE_DONE,
} from "../pipeline/helpers.ts";
import type { Executor } from "../../src/providers/types.ts";
import { modelId, type ModelId, type ProviderId } from "../../src/domain/ids.ts";
import { putSetting } from "../../src/storage/settings.ts";

function tempDir(): { dir: string; db: DatabaseSync; dataDir: string; secrets: SecretBox } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-http-"));
	const db = openDb(join(dir, "switchyard.sqlite"));
	return { dir, db, dataDir: join(dir, "data"), secrets: loadSecretBox(TEST_SECRET_ENV) };
}

async function makeApp(
	t: TestContext,
	executors: Executor[],
	oauthFetch?: OAuthFetch,
): Promise<{ app: FastifyInstance; db: DatabaseSync; dataDir: string; secrets: SecretBox }> {
	const { dir, db, dataDir, secrets } = tempDir();
	const map = new Map(executors.map((e) => [e.provider, e]));
	const app = await buildApp({
		db,
		secrets,
		executors: map,
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
		oauthFetch,
	});
	t.after(async () => {
		await app.close();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	return { app, db, dataDir, secrets };
}

test("POST /v1/chat/completions returns translated JSON", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion("route ok")));
	const { app, db, secrets } = await makeApp(t, [executor]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });

	const res = await app.inject({
		method: "POST",
		url: "/v1/chat/completions",
		headers: { "content-type": "application/json", "user-agent": "omp/1.0" },
		payload: { model: "nvidia/test-model", messages: [{ role: "user", content: "hi" }] },
	});
	assert.equal(res.statusCode, 200);
	const body = res.json() as { choices: { message: { content: string } }[] };
	assert.equal(body.choices[0]!.message.content, "route ok");
});

test("POST /v1/messages returns anthropic-shaped errors on failure", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		jsonUpstream({ error: { message: "nope" } }, { status: 400 }),
	);
	const { app, db, secrets } = await makeApp(t, [executor]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });

	const res = await app.inject({
		method: "POST",
		url: "/v1/messages",
		headers: { "content-type": "application/json" },
		payload: { model: "nvidia/test-model", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
	});
	assert.equal(res.statusCode, 400);
	const body = res.json() as { type?: string; error?: { type?: string } };
	assert.equal(body.type, "error");
	assert.equal(typeof body.error?.type, "string");
});

test("GET /v1/models lists provider/model ids", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()), {
		models: ["zeta-model", "alpha-model", "google/gemma-3-12b-it"],
	});
	const { app, db, secrets } = await makeApp(t, [executor]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });

	const res = await app.inject({ method: "GET", url: "/v1/models" });
	assert.equal(res.statusCode, 200);
	const body = res.json() as { object: string; data: { id: string; object: string; created: number; owned_by: string; capabilities?: string[] }[] };
	assert.equal(body.object, "list");
	assert.deepEqual(
		body.data.map((m) => m.id),
		["nvidia/alpha-model", "nvidia/google/gemma-3-12b-it", "nvidia/zeta-model"],
	);
	assert.deepEqual(body.data[1], {
		id: "nvidia/google/gemma-3-12b-it",
		object: "model",
		created: body.data[1]!.created,
		owned_by: "nvidia",
		capabilities: ["image-to-text"],
	});
});

test("model switches update a warm /v1 catalog and stale aliased requests get a permanent error", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()), { models: ["one", "two"] });
	const { app, db, secrets } = await makeApp(t, [executor]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
	putSetting(db, "provider_alias.nim", "nvidia");
	syncProviderModels(db, "nvidia", [modelId("one")]);
	const modelNames = async () => (await app.inject({ method: "GET", url: "/v1/models" }))
		.json<{ data: { id: string }[] }>().data.map(({ id }) => id);
	assert.deepEqual(await modelNames(), ["nvidia/one", "nvidia/two"]);
	setProviderModelEnabled(db, "nvidia", modelId("one"), false);
	assert.deepEqual(await modelNames(), ["nvidia/two"]);
	for (const stream of [false, true]) {
		const res = await app.inject({
			method: "POST", url: "/v1/chat/completions",
			payload: { model: "nim/one", stream, messages: [{ role: "user", content: "hi" }] },
		});
		assert.equal(res.statusCode, 404);
		assert.equal(res.json().error.code, "model_not_found");
	}
	assert.equal(executor.calls.length, 0);
	assert.deepEqual(db.prepare("SELECT DISTINCT status, failure, account_id FROM calls").all().map((row) => ({ ...row })), [
		{ status: 404, failure: "unknown_model", account_id: null },
	]);
	setProviderModelEnabled(db, "nvidia", modelId("one"), true);
	assert.deepEqual(await modelNames(), ["nvidia/one", "nvidia/two"]);
});

test("catalog uses switches changed while another provider is discovering models", async (t) => {
	const first = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()), { models: ["one"] });
	const second = stubExecutor("other", () => jsonUpstream(chatCompletion()));
	const discovering = Promise.withResolvers<void>();
	const discovered = Promise.withResolvers<ModelId[]>();
	const { app, db, secrets } = await makeApp(t, [first, {
		...second,
		async listModels() {
			discovering.resolve();
			return discovered.promise;
		},
	}]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
	syncProviderModels(db, "nvidia", [modelId("one")]);
	assert.equal((await app.inject({ method: "GET", url: "/v1/models" })).statusCode, 200);
	addAccount(db, secrets, { id: "acct-b", provider: "other" });
	const listing = app.inject({ method: "GET", url: "/v1/models" });
	await discovering.promise;
	setProviderModelEnabled(db, "nvidia", modelId("one"), false);
	discovered.resolve([modelId("two")]);
	const result = (await listing).json<{ data: { id: string }[] }>();
	assert.deepEqual(result.data.map(({ id }) => id), ["other/two"]);
});

for (const [method, url] of [["GET", "/v1/models"], ["POST", "/api/providers/claude-code/models/sync"]] as const) {
	test(`${method} ${url} stops only its own model lookup on HTTP disconnect`, async (t) => {
		const refresh = Promise.withResolvers<Response>();
		const entered = Promise.withResolvers<void>();
		const stopped = Promise.withResolvers<unknown>();
		const oauthFetch: OAuthFetch = () => refresh.promise;
		const first = stubExecutor("claude-code", () => jsonUpstream(chatCompletion()));
		first.listModels = async (ctx) => {
			entered.resolve();
			try {
				await ctx.credential();
			} catch (error) {
				stopped.resolve(error);
			}
			return [modelId("fixture")];
		};
		let laterLookups = 0;
		const second = stubExecutor("other", () => jsonUpstream(chatCompletion()));
		second.listModels = async () => {
			laterLookups++;
			return [modelId("later")];
		};
		const { app, db, secrets } = await makeApp(t, [first, second], oauthFetch);
		const account = addAccount(db, secrets, { id: "acct-a", provider: "claude-code" });
		addAccount(db, secrets, { id: "acct-b", provider: "other" });
		upsertAccount(db, { ...account, secret: secrets.seal(JSON.stringify({
			kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: 1, meta: {},
		})) });
		const address = await app.listen({ host: "127.0.0.1", port: 0 });
		const client = request(new URL(url, address), { method });
		client.on("error", () => {});
		client.end();
		await entered.promise;
		const survivingWait = credentialFor({ db, secrets, fetch: oauthFetch }, account)();
		client.destroy();
		try {
			const error = await Promise.race([stopped.promise, delay(500, undefined, { ref: false })]);
			assert.equal((error as Error | undefined)?.name, "AbortError");
			await setImmediate();
			assert.equal(laterLookups, 0);
			assert.deepEqual(listProviderModels(db, account.provider), []);
		} finally {
			refresh.resolve(Response.json({ access_token: "new", expires_in: 3600 }));
			const credential = await survivingWait;
			assert.equal(credential.kind === "oauth" && credential.accessToken, "new");
		}
	});
}

test("catalog does not advertise a provider name shadowed by an alias", async (t) => {
	const source = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()), { models: ["one", "two"] });
	const shadowed = stubExecutor("gemini", () => jsonUpstream(chatCompletion()), { models: ["one"] });
	const { app, db, secrets } = await makeApp(t, [source, shadowed]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(db, secrets, { id: "acct-b", provider: "gemini" });
	putSetting(db, "provider_alias.gemini", "nvidia");
	syncProviderModels(db, "nvidia", [modelId("one")]);
	setProviderModelEnabled(db, "nvidia", modelId("one"), false);
	const listing = (await app.inject({ method: "GET", url: "/v1/models" })).json<{ data: { id: string }[] }>();
	assert.deepEqual(listing.data.map(({ id }) => id), ["nvidia/two"]);
});

test("api usage route is mounted", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()));
	const { app, db, secrets } = await makeApp(t, [executor]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
	await app.inject({
		method: "POST",
		url: "/v1/chat/completions",
		headers: { "content-type": "application/json" },
		payload: { model: "nvidia/test-model", messages: [{ role: "user", content: "hi" }] },
	});
	const res = await app.inject({ method: "GET", url: "/api/usage?range=today" });
	assert.equal(res.statusCode, 200);
});

test("real HTTP SSE reaches EOF without replay or durable success when metering rolls back", async (t) => {
	const executor = stubExecutor("nvidia", () => sseUpstream(`${openAIChunk("delivered once")}data: ${JSON.stringify({
		usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
	})}\n\n${SSE_DONE}`));
	const { app, db, secrets } = await makeApp(t, [executor]);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(db, secrets, { id: "acct-b", provider: "nvidia" });
	db.exec(`CREATE TRIGGER reject_hourly BEFORE INSERT ON hourly_usage
		BEGIN SELECT RAISE(ABORT, 'synthetic rollup failure'); END`);
	const address = await app.listen({ host: "127.0.0.1", port: 0 });
	const res = await fetch(`${address}/v1/chat/completions`, {
		method: "POST", headers: { "content-type": "application/json" },
		body: JSON.stringify({ model: "nvidia/test-model", stream: true, messages: [{ role: "user", content: "hi" }] }),
		signal: AbortSignal.timeout(2_000),
	});
	assert.equal(res.status, 200);
	assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
	const text = await res.text();
	assert.equal(text.match(/delivered once/g)?.length, 1);
	assert.ok(text.endsWith(SSE_DONE), "already-forwarded protocol frames are left intact, with no extra terminal frame");
	assert.doesNotMatch(text, /synthetic rollup failure/);
	assert.equal(executor.calls.length, 1);
	const row = db.prepare("SELECT ended_at, tokens_total, artifact_path FROM calls").get();
	assert.deepEqual({ ...row }, { ended_at: null, tokens_total: null, artifact_path: null });
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM daily_usage").get()?.n, 0);
	assert.equal(db.prepare("SELECT COUNT(*) AS n FROM hourly_usage").get()?.n, 0);
});

// End-to-end: real HTTP server as the upstream, real compatible executor,
// streamed /v1/chat/completions through buildApp on port 0.
test("end-to-end streamed chat completion against a fake OpenAI upstream", async (t) => {
	const upstream = createServer((req, res) => {
		if (req.method === "POST" && req.url === "/v1/chat/completions") {
			res.writeHead(200, { "content-type": "text/event-stream" });
			res.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-e2e",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { role: "assistant", content: "e2e " }, finish_reason: null }],
				})}\n\n`,
			);
			res.write(
				`data: ${JSON.stringify({
					id: "chatcmpl-e2e",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { content: "works" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
				})}\n\n`,
			);
			res.write("data: [DONE]\n\n");
			res.end();
			return;
		}
		res.writeHead(404).end();
	});
	await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => upstream.close(() => resolve())));
	const port = (upstream.address() as AddressInfo).port;

	const dir = mkdtempSync(join(tmpdir(), "switchyard-e2e-"));
	const db = openDb(join(dir, "switchyard.sqlite"));
	const dataDir = join(dir, "data");
	const secrets = loadSecretBox(TEST_SECRET_ENV);

	upsertProvider(db, { id: "fake" });
	db.prepare("UPDATE providers SET base_url = ?, default_protocol = ? WHERE id = ?").run(
		`http://127.0.0.1:${port}/v1`,
		"openai-chat",
		"fake",
	);
	const executors = createExecutors(db);
	const credential = JSON.stringify({ kind: "api-key", key: "sk-fake" });
	upsertAccount(
		db,
		createAccount({
			id: "fake-main",
			provider: "fake",
			label: "fake",
			secret: secrets.seal(credential),
		}),
	);

	const app = await buildApp({
		db,
		secrets,
		executors,
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
	});
	t.after(async () => {
		await app.close();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	await app.listen({ host: "127.0.0.1", port: 0 });
	const appPort = (app.server.address() as AddressInfo).port;

	const res = await fetch(`http://127.0.0.1:${appPort}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			model: "fake/test-model",
			stream: true,
			messages: [{ role: "user", content: "say hi" }],
		}),
	});
	assert.equal(res.status, 200);
	assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
	const text = await res.text();
	assert.ok(text.includes('"content":"e2e "'), text);
	assert.ok(text.includes('"content":"works"'), text);
	assert.ok(text.includes("[DONE]"), text);
});

for (const disconnect of [false, true]) {
	test(`backpressured inference ${disconnect ? "cancels upstream on disconnect" : "pauses upstream and resumes in order"}`, { timeout: 4_000 }, async (t) => {
		const firstWrite = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<void>();
		const first = "a".repeat(128 * 1024);
		const chunks = [openAIChunk(first), openAIChunk("second"), SSE_DONE];
		let pulls = 0;
		const executor = stubExecutor("nvidia", () => ({
			status: 200,
			headers: new Headers({ "content-type": "text/event-stream" }),
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					const chunk = chunks[pulls++];
					if (chunk === undefined) return; // wait for the test to finish or disconnect
					controller.enqueue(Buffer.from(chunk));
					if (chunk === SSE_DONE && !disconnect) controller.close();
				},
				cancel() { cancelled.resolve(); },
			}),
		}));
		const { app, db, secrets } = await makeApp(t, [executor]);
		addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
		putSetting(db, "routing.streamIdleTimeoutMs", 50);
		const blocked = Promise.withResolvers<ServerResponse>();
		app.addHook("onRequest", async (_request, { raw }) => {
			raw.cork(); // real Node writable backpressure, released by the test
			// Observe the first write without replacing the native backpressure result.
			const write = raw.write;
			raw.write = function (this: ServerResponse, ...args: unknown[]) {
				const ready = Reflect.apply(write, this, args) as boolean;
				if (!ready) firstWrite.resolve();
				return ready;
			};
			blocked.resolve(raw);
		});
		const url = await app.listen({ host: "127.0.0.1", port: 0 });
		const client = new AbortController();
		const response = fetch(`${url}/v1/chat/completions`, {
			method: "POST", headers: { "content-type": "application/json" },
			body: JSON.stringify({ model: "nvidia/test-model", stream: true, messages: [{ role: "user", content: "hello" }] }),
			signal: AbortSignal.any([client.signal, AbortSignal.timeout(2_000)]),
		}).then((res) => res.text());
		void response.catch(() => {});
		const raw = await blocked.promise;
		try {
			await Promise.race([firstWrite.promise, response]);
			// Exercise the real Node drain wait across a real upstream idle deadline.
			await delay(150);
			assert.equal(raw.writableNeedDrain, true);
			assert.equal(pulls, 2, "only the stream's own one-chunk prefetch may run before drain");
			assert.equal(executor.calls[0]!.signal.aborted, false);
			if (disconnect) {
				client.abort();
				await assert.rejects(response, { name: "AbortError" });
				await cancelled.promise;
				assert.equal(executor.calls[0]!.signal.aborted, true);
				return;
			}
			raw.uncork();
			const text = await response;
			assert.ok(text.indexOf(`"content":"${first}"`) >= 0);
			assert.ok(text.indexOf('"content":"second"') > text.indexOf(first));
			assert.ok(text.endsWith("data: [DONE]\n\n"));
			assert.ok(!text.includes('"error"'));
		} finally {
			client.abort();
			raw.uncork();
		}
	});
}
