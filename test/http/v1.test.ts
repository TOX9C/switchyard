import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AddressInfo } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/http/app.ts";
import { createExecutors } from "../../src/providers/registry.ts";
import { createApiKeyExecutor } from "../../src/providers/apiKey.ts";
import type { OAuthFetch } from "../../src/oauth/http.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { deleteAccount, upsertAccount } from "../../src/storage/accounts.ts";
import { setProviderModelEnabled, syncProviderModels, upsertProvider } from "../../src/storage/providers.ts";
import { createAccount } from "../../src/domain/account.ts";
import { listProviderConfigs } from "../../src/providers/config.ts";
import {
	addAccount,
	TEST_SECRET_ENV,
	stubExecutor,
	jsonUpstream,
	chatCompletion,
} from "../pipeline/helpers.ts";
import type { Executor } from "../../src/providers/types.ts";
import { modelId, providerId, type ModelId, type ProviderId } from "../../src/domain/ids.ts";
import { putSetting } from "../../src/storage/settings.ts";

function tempDir(t: TestContext): { dir: string; db: DatabaseSync; dataDir: string; secrets: SecretBox } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-http-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const db = openDb(join(dir, "switchyard.sqlite"));
	return { dir, db, dataDir: join(dir, "data"), secrets: loadSecretBox(TEST_SECRET_ENV) };
}

async function makeApp(
	t: TestContext,
	executors: Executor[],
	now?: () => number,
	oauthFetch?: OAuthFetch,
): Promise<{ app: FastifyInstance; db: DatabaseSync; dataDir: string; secrets: SecretBox }> {
	const { db, dataDir, secrets } = tempDir(t);
	const map = new Map(executors.map((e) => [e.provider, e]));
	const app = await buildApp({
		db,
		secrets,
		executors: map,
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
		...(now === undefined ? {} : { now }),
		oauthFetch,
	});
	t.after(() => app.close());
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

test("overlapping cold catalogs share bounded parallel discovery and honor an account removed mid-flight", async (t) => {
	const gate = Promise.withResolvers<void>();
	const calls: string[] = [];
	const executors = Array.from({ length: 6 }, (_, i) => {
		const base = stubExecutor(`test-${i}`, () => jsonUpstream(chatCompletion()));
		return { ...base, async listModels() {
			calls.push(base.provider);
			await gate.promise;
			return [modelId("available")];
		} };
	});
	const { app, db, secrets } = await makeApp(t, executors);
	for (const { provider } of executors) addAccount(db, secrets, { id: provider, provider });
	const listing = () => app.inject({ method: "GET", url: "/v1/models" });
	const first = listing();
	const second = listing();
	try {
		// Drain Fastify injection before checking the blocked discovery workers.
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
		assert.deepEqual(calls, ["test-0", "test-1", "test-2", "test-3"]);
		deleteAccount(db, "test-0");
	} finally {
		gate.resolve();
		await Promise.all([first, second]);
	}
	const ids = (res: Awaited<typeof first>) => res.json<{ data: { id: string }[] }>().data.map((m) => m.id);
	const expected = ["test-1/available", "test-2/available", "test-3/available", "test-4/available", "test-5/available"];
	assert.deepEqual(ids(await first), expected);
	assert.deepEqual(ids(await second), expected);
	assert.equal(calls.length, 6);
});

test("a catalog deadline releases the listing even if one provider ignores cancellation", async (t) => {
	const stalled = stubExecutor("stalled", () => jsonUpstream(chatCompletion()));
	const working = stubExecutor("working", () => jsonUpstream(chatCompletion()), { models: ["available"] });
	const started = Promise.withResolvers<AbortSignal>();
	const { app, db, secrets } = await makeApp(t, [working, {
		...stalled,
		async listModels({ signal }) {
			started.resolve(signal);
			return Promise.withResolvers<ModelId[]>().promise;
		},
	}]);
	addAccount(db, secrets, { id: "working", provider: "working" });
	const warm = await app.inject("/v1/models");
	assert.deepEqual(warm.json<{ data: { id: string }[] }>().data.map((m) => m.id), ["working/available"]);
	addAccount(db, secrets, { id: "stalled", provider: "stalled" });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const listing = app.inject("/v1/models");
	const signal = await started.promise;
	t.mock.timers.tick(30_000);
	const result = (await listing).json<{ data: { id: string }[] }>();
	assert.equal(signal.aborted, true);
	assert.deepEqual(result.data.map((m) => m.id), ["working/available"]);
});

test("typed transient catalog failures cannot renew the stale age or cross accounts", async (t) => {
	let clock = 1_000;
	let status = 200;
	const executor = createApiKeyExecutor({
		provider: providerId("nvidia"), providerBaseUrl: "https://fixture.invalid/v1", defaultProtocol: "openai-chat",
		fetchFn: async () => Response.json({ data: [{ id: "prior" }] }, { status }),
	});
	const { app, db, secrets } = await makeApp(t, [executor], () => clock);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
	const names = async () => (await app.inject({ method: "GET", url: "/v1/models" }))
		.json<{ data: { id: string }[] }>().data.map((m) => m.id);
	assert.deepEqual(await names(), ["nvidia/prior"]);
	clock += 11 * 60_000;
	status = 503;
	assert.deepEqual(await names(), ["nvidia/prior"]);
	clock += 19 * 60_000;
	assert.deepEqual(await names(), []);
	status = 200;
	assert.deepEqual(await names(), ["nvidia/prior"]);
	clock += 11 * 60_000;
	status = 503;
	deleteAccount(db, "acct-a");
	addAccount(db, secrets, { id: "acct-b", provider: "nvidia" });
	assert.deepEqual(await names(), []);
	status = 200;
	assert.deepEqual(await names(), ["nvidia/prior"]);
});

for (const invalid of [401, 403, 404]) {
	test(`HTTP ${invalid} hides and invalidates a previously authorized catalog`, async (t) => {
		let clock = 1_000;
		let status = 200;
		const executor = createApiKeyExecutor({
			provider: providerId("nvidia"), providerBaseUrl: "https://fixture.invalid/v1", defaultProtocol: "openai-chat",
			fetchFn: async () => Response.json({ data: [{ id: "prior" }] }, { status }),
		});
		const { app, db, secrets } = await makeApp(t, [executor], () => clock);
		addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
		const ids = async () => (await app.inject("/v1/models")).json<{ data: { id: string }[] }>().data.map((m) => m.id);
		assert.deepEqual(await ids(), ["nvidia/prior"]);
		clock += 11 * 60_000;
		status = invalid;
		assert.deepEqual(await ids(), []);
		status = 503;
		assert.deepEqual(await ids(), []);
	});
}

test("the catalog deadline bounds credential waits and reaches OAuth transport", async (t) => {
	const clock = 1_800_000_000_000;
	const base = stubExecutor("claude-code", () => jsonUpstream(chatCompletion()));
	const started = Promise.withResolvers<AbortSignal | undefined>();
	const upstream = Promise.withResolvers<Response>();
	const credentialWait = Promise.withResolvers<PromiseSettledResult<unknown>>();
	const { app, db, secrets } = await makeApp(t, [{ ...base, async listModels({ credential }) {
		try {
			credentialWait.resolve({ status: "fulfilled", value: await credential() });
			return [modelId("late")];
		} catch (reason) {
			credentialWait.resolve({ status: "rejected", reason });
			throw reason;
		}
	} }], () => clock, (_url, init) => {
		started.resolve(init.signal);
		return upstream.promise; // Even a transport that ignores the signal cannot hold the caller.
	});
	const account = addAccount(db, secrets, { id: "acct-a", provider: "claude-code" });
	const secret = secrets.seal(JSON.stringify({ kind: "oauth", accessToken: "old", refreshToken: "fixture", expiresAt: clock, meta: {} }));
	upsertAccount(db, { ...account, secret });
	t.mock.timers.enable({ apis: ["setTimeout"] });
	try {
		const listing = app.inject("/v1/models");
		const signal = await started.promise;
		t.mock.timers.tick(30_000);
		assert.equal((await listing).json().data.length, 0);
		assert.equal(signal?.aborted, true);
		assert.equal((await credentialWait.promise).status, "rejected");
	} finally {
		upstream.resolve(Response.json({ access_token: "late-token", expires_in: 3600 }));
		const turn = Promise.withResolvers<void>();
		setImmediate(turn.resolve);
		await turn.promise;
	}
	assert.equal(db.prepare("SELECT secret_sealed FROM accounts WHERE id = ?").get(account.id)?.secret_sealed, secret);
});

test("an OAuth denial cannot reuse a stale catalog while its response body is pending", async (t) => {
	let clock = 1_800_000_000_000;
	const started = Promise.withResolvers<void>();
	const base = stubExecutor("claude-code", () => jsonUpstream(chatCompletion()));
	let upstreamBody!: ReadableStreamDefaultController<Uint8Array>;
	const { app, db, secrets } = await makeApp(t, [{ ...base, async listModels({ credential }) {
		await credential();
		return [modelId("prior")];
	} }], () => clock, async () => {
		const body = new ReadableStream<Uint8Array>({ start(controller) { upstreamBody = controller; } });
		started.resolve();
		return new Response(body, { status: 401 });
	});
	const account = addAccount(db, secrets, { id: "acct-a", provider: "claude-code" });
	upsertAccount(db, { ...account, secret: secrets.seal(JSON.stringify({
		kind: "oauth", accessToken: "old", refreshToken: "fixture", expiresAt: clock + 11 * 60_000, meta: {},
	})) });
	assert.equal((await app.inject("/v1/models")).json().data.length, 1);
	clock += 11 * 60_000;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const listing = app.inject("/v1/models");
	await started.promise;
	try {
		t.mock.timers.tick(30_000);
		assert.deepEqual((await listing).json().data, []);
	} finally {
		try { upstreamBody.close(); } catch { /* rejected response body was cancelled */ }
	}
});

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
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const db = openDb(join(dir, "switchyard.sqlite"));
	const dataDir = join(dir, "data");
	const secrets = loadSecretBox(TEST_SECRET_ENV);

	upsertProvider(db, { id: "fake" });
	db.prepare("UPDATE providers SET base_url = ?, default_protocol = ? WHERE id = ?").run(
		`http://127.0.0.1:${port}/v1`,
		"openai-chat",
		"fake",
	);
	const executors = createExecutors(listProviderConfigs(db), [], {});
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
	t.after(() => app.close());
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
