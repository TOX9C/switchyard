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
import { createCodexExecutor } from "../../src/providers/codex.ts";
import { createApiKeyExecutor } from "../../src/providers/apiKey.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { deleteAccount, saveAccountState, upsertAccount } from "../../src/storage/accounts.ts";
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
import { modelId, providerId, type ModelId, type ProviderId } from "../../src/domain/ids.ts";
import { createAccountState, createModelState } from "../../src/domain/state.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { insertQuotaSamples } from "../../src/quota/store.ts";

function tempDir(): { dir: string; db: DatabaseSync; dataDir: string; secrets: SecretBox } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-http-"));
	const db = openDb(join(dir, "switchyard.sqlite"));
	return { dir, db, dataDir: join(dir, "data"), secrets: loadSecretBox(TEST_SECRET_ENV) };
}

async function makeApp(
	t: TestContext,
	executors: Executor[],
	now?: () => number,
	oauthFetch?: OAuthFetch,
	retryBudgetMs?: number,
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
		...(now === undefined ? {} : { now }),
		oauthFetch,
		...(retryBudgetMs === undefined ? {} : { retryBudgetMs }),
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

test("POST /v1/responses exposes Codex rate-limit headers for T3 recovery", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		jsonUpstream(
			{ error: { type: "usage_limit_reached", message: "five-hour limit reached", resets_at: 1_800_000_000 } },
			{ status: 429 },
		),
		{ protocol: "openai-responses" },
	);
	const { app, db, secrets } = await makeApp(t, [executor], undefined, undefined, 0);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });

	const res = await app.inject({
		method: "POST",
		url: "/v1/responses",
		headers: { "content-type": "application/json", "user-agent": "codex_cli_rs/1.0", originator: "codex_cli_rs" },
		payload: { model: "nvidia/test-model", input: "hi" },
	});
	assert.equal(res.statusCode, 429);
	assert.equal(res.json<{ error: { type?: string; resets_at?: number } }>().error.type, "usage_limit_reached");
	assert.equal(res.json<{ error: { resets_at?: number } }>().error.resets_at, 1_800_000_000);
	assert.equal(res.headers["x-codex-active-limit"], "codex");
	assert.equal(res.headers["x-codex-primary-used-percent"], "100");
	assert.equal(res.headers["x-codex-primary-reset-at"], "1800000000");
});

test("POST /v1/responses exposes preflight quota resets for T3 recovery", async (t) => {
	const executor = stubExecutor("nvidia", () => jsonUpstream(chatCompletion()), { protocol: "openai-responses" });
	const { app, db, secrets } = await makeApp(t, [executor], undefined, undefined, 0);
	const resetAt = Date.now() + 60_000;
	for (const id of ["acct-a", "acct-b"]) {
		addAccount(db, secrets, { id, provider: "nvidia" });
		saveAccountState(db, id, createAccountState({
			models: [[modelId("test-model"), createModelState({ retryAfter: resetAt, reason: "quota" })]],
		}));
	}

	const res = await app.inject({
		method: "POST",
		url: "/v1/responses",
		headers: { "content-type": "application/json", "user-agent": "codex_cli_rs/1.0", originator: "codex_cli_rs" },
		payload: { model: "nvidia/test-model", input: "hi" },
	});
	assert.equal(res.statusCode, 429);
	assert.equal(executor.calls.length, 0);
	assert.equal(res.json<{ error: { type?: string } }>().error.type, "usage_limit_reached");
	assert.equal(res.headers["x-codex-active-limit"], "codex");
	assert.equal(res.headers["x-codex-primary-used-percent"], "100");
	assert.ok(Math.abs(Number(res.headers["x-codex-primary-reset-at"]) - Math.floor(resetAt / 1000)) <= 1);
});

test("POST /v1/responses short-circuits on fresh exhausted Codex quota samples", async (t) => {
	const executor = stubExecutor("codex", () => jsonUpstream(chatCompletion()), { protocol: "openai-responses" });
	const now = 1_800_000_000_000;
	const { app, db, secrets } = await makeApp(t, [executor], () => now, undefined, 0);
	const resetAt = now + 60_000;
	for (const id of ["acct-a", "acct-b"]) {
		addAccount(db, secrets, { id, provider: "codex" });
		insertQuotaSamples(db, "codex", id, now, [{
			pool: "codex:codex:5h",
			model: null,
			usedFraction: 1,
			remaining: 0,
			limit: null,
			resetAt,
		}]);
	}

	const res = await app.inject({
		method: "POST",
		url: "/v1/responses",
		headers: { "content-type": "application/json", "user-agent": "codex_cli_rs/1.0", originator: "codex_cli_rs" },
		payload: { model: "codex/gpt-6.3-astra", input: "hi" },
	});
	assert.equal(res.statusCode, 429);
	assert.equal(executor.calls.length, 0);
	assert.equal(res.json<{ error: { type?: string } }>().error.type, "usage_limit_reached");
	assert.ok(Math.abs(Number(res.headers["x-codex-primary-reset-at"]) - Math.floor(resetAt / 1000)) <= 1);
});

test("mock Codex client resumes the same request after a Switchyard usage limit", { timeout: 15_000 }, async (t) => {
	let attempts = 0;
	const resetAt = Math.floor(Date.now() / 1000) + 11;
	const executor = stubExecutor("mock", () => {
		attempts += 1;
		if (attempts === 1) {
			return jsonUpstream(
				{ error: { type: "usage_limit_reached", message: "mock five-hour limit", resets_at: resetAt } },
				{ status: 429, headers: { "retry-after": "11" } },
			);
		}
		return jsonUpstream({ id: "mock-response", object: "response", status: "completed", output: [] });
	}, { protocol: "openai-responses" });
	const { app, db, secrets } = await makeApp(t, [executor], undefined, undefined, 0);
	addAccount(db, secrets, { id: "mock-account", provider: "mock" });
	const url = await app.listen({ host: "127.0.0.1", port: 0 });
	const request = () => fetch(`${url}/v1/responses`, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			"user-agent": "codex_cli_rs/1.0",
			originator: "codex_cli_rs",
			"session-id": "mock-thread",
		},
		body: JSON.stringify({ model: "mock/test-model", input: "resume me" }),
	});

	const limited = await request();
	assert.equal(limited.status, 429);
	const limitedBody = await limited.json() as { error?: { type?: string; resets_at?: number } };
	assert.equal(limitedBody.error?.type, "usage_limit_reached");
	assert.equal(limitedBody.error?.resets_at, resetAt);
	assert.equal(Number(limited.headers.get("x-codex-primary-reset-at")), resetAt);

	const waitMs = Math.max(0, resetAt * 1_000 - Date.now() + 25);
	await delay(waitMs);
	const resumed = await request();
	assert.equal(resumed.status, 200);
	assert.equal((await resumed.json() as { id?: string }).id, "mock-response");
	assert.equal(attempts, 2);
	assert.equal(executor.calls[0]!.account.id, executor.calls[1]!.account.id);
});

test("POST /v1/responses does not emit Codex rate-limit headers for ordinary OpenAI clients", async (t) => {
	const executor = stubExecutor("nvidia", () =>
		jsonUpstream(
			{ error: { type: "usage_limit_reached", message: "five-hour limit reached", resets_at: 1_800_000_000 } },
			{ status: 429 },
		),
		{ protocol: "openai-responses" },
	);
	const { app, db, secrets } = await makeApp(t, [executor], undefined, undefined, 0);
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });

	const res = await app.inject({
		method: "POST",
		url: "/v1/responses",
		headers: { "content-type": "application/json", "user-agent": "openai-python/1.0" },
		payload: { model: "nvidia/test-model", input: "hi" },
	});
	assert.equal(res.statusCode, 429);
	assert.equal(res.headers["x-codex-active-limit"], undefined);
	assert.equal(res.json<{ error: { type?: string } }>().error.type, "rate_limit_error");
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

test("GET /v1/models preserves live Codex input modalities only for the advertising account", async (t) => {
	const executor = createCodexExecutor({ fetch: async () => Response.json({ models: [
		{ slug: "gpt-6.3-astra", input_modalities: ["text", "image", "audio"], instructions: "private" },
		{ slug: "gpt-6.2-astra", input_modalities: ["text", "image"] },
		{ slug: "other", input_modalities: ["text", "audio"] },
		{ slug: "missing" },
		{ slug: "invalid", input_modalities: "audio" },
	] }) });
	const { app, db, secrets } = await makeApp(t, [executor], () => 1000);
	const account = addAccount(db, secrets, { id: "acct", provider: "codex" });
	upsertAccount(db, { ...account, secret: secrets.seal(JSON.stringify({ kind: "oauth", accessToken: "fixture" })) });
	const list = async () => (await app.inject({ method: "GET", url: "/v1/models" }))
		.json<{ data: { id: string }[] }>().data;
	const base = { object: "model", created: 1, owned_by: "codex" };
	assert.deepEqual(await list(), [
		{ ...base, id: "codex/gpt-6.2-astra", input_modalities: ["text", "image"] },
		{ ...base, id: "codex/gpt-6.3-astra", input_modalities: ["text", "image", "audio"] },
		{ ...base, id: "codex/invalid" },
		{ ...base, id: "codex/missing" },
		{ ...base, id: "codex/other", input_modalities: ["text", "audio"] },
	]);
	const sync = await app.inject({ method: "POST", url: "/api/providers/codex/models/sync" });
	assert.equal(sync.statusCode, 200);
	assert.deepEqual(listProviderModels(db, "codex").map(m => m.model), ["gpt-6.2-astra", "gpt-6.3-astra", "invalid", "missing", "other"]);
	upsertAccount(db, account);
	const bundled = (await list()).find(entry => entry.id === "codex/gpt-6.3-astra");
	assert.deepEqual(bundled, { ...base, id: "codex/gpt-6.3-astra" });
});

test("POST /v1/responses forwards Codex WAV attachments and tool output intact", async (t) => {
	let upstreamInput: unknown;
	const executor = createCodexExecutor({ fetch: async (_url, init) => {
		upstreamInput = JSON.parse(init.body!).input;
		return new Response('data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[]}}\n\n');
	} });
	const { app, db, secrets } = await makeApp(t, [executor]);
	addAccount(db, secrets, { id: "acct", provider: "codex" });
	const audio = { type: "input_audio", audio_url: "data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQIAAAAAAA==" };
	const input = [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "Listen" }, audio] },
		{ type: "custom_tool_call", call_id: "call_clip", name: "exec", input: "audio(await tools.clip())" },
		{ type: "custom_tool_call_output", call_id: "call_clip", output: [audio] },
	];
	const res = await app.inject({ method: "POST", url: "/v1/responses", payload: { model: "codex/gpt-6.3-astra", input } });
	assert.equal(res.statusCode, 200);
	assert.deepEqual(upstreamInput, input);
});

test("POST /v1/chat/completions and /v1/responses normalize Codex audio and preserve video_read", async (t) => {
	const seen: Record<string, unknown>[] = [];
	const executor = createCodexExecutor({ fetch: async (_url, init) => {
		seen.push(JSON.parse(init.body!) as Record<string, unknown>);
		return new Response('data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}}\n\n');
	} });
	const { app, db, secrets } = await makeApp(t, [executor]);
	addAccount(db, secrets, { id: "acct", provider: "codex" });

	const chatRes = await app.inject({
		method: "POST",
		url: "/v1/chat/completions",
		payload: {
			model: "codex/gpt-6.3-astra",
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Listen" },
						{ type: "input_audio", input_audio: { data: "SUQzAw==", format: "mp3" } },
					],
				},
				{
					role: "assistant",
					content: null,
					tool_calls: [{ id: "call_1", type: "function", function: { name: "clip", arguments: "{}" } }],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: JSON.stringify([{ type: "input_audio", input_audio: { data: "AAAAIGZ0eXA=", format: "m4a" } }]),
				},
			],
			tools: [{ type: "function", function: { name: "clip", parameters: { type: "object" } } }],
		},
	});
	assert.equal(chatRes.statusCode, 200);
	const chatInput = seen[0]!.input as Record<string, unknown>[];
	assert.deepEqual(chatInput[0]!.content, [
		{ type: "input_text", text: "Listen" },
		{ type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQzAw==" },
	]);
	assert.deepEqual(chatInput[2]!.output, [{ type: "input_audio", audio_url: "data:audio/mp4;base64,AAAAIGZ0eXA=" }]);

	const videoTool = { type: "video_read", execution: "server" };
	const videoRef = { type: "input_video_reference", execution: "server", file_id: "file-vid" };
	const respRes = await app.inject({
		method: "POST",
		url: "/v1/responses",
		payload: {
			model: "codex/gpt-6.3-astra",
			tools: [videoTool],
			input: [{
				type: "message",
				role: "user",
				content: [
					videoRef,
					{ type: "input_audio", audio_url: "data:audio/mp3;base64,SUQzAw==" },
				],
			}],
		},
	});
	assert.equal(respRes.statusCode, 200);
	assert.deepEqual(seen[1]!.tools, [videoTool]);
	assert.deepEqual((seen[1]!.input as Record<string, unknown>[])[0]!.content, [
		videoRef,
		{ type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQzAw==" },
	]);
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
		const { app, db, secrets } = await makeApp(t, [first, second], undefined, oauthFetch);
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
			await setImmediate();
			if (method === "POST") {
				const error = await Promise.race([stopped.promise, delay(500, undefined, { ref: false })]);
				assert.equal((error as Error | undefined)?.name, "AbortError");
				assert.equal(laterLookups, 0);
				assert.deepEqual(listProviderModels(db, account.provider), []);
			} else {
				// The parallel catalog job has its own lifetime; another client can join it.
				const secondClient = app.inject("/v1/models");
				refresh.resolve(Response.json({ access_token: "new", expires_in: 3600 }));
				assert.deepEqual((await secondClient).json().data.map((m: { id: string }) => m.id), ["claude-code/fixture", "other/later"]);
				assert.equal(laterLookups, 1);
			}
		} finally {
			refresh.resolve(Response.json({ access_token: "new", expires_in: 3600 }));
			const credential = await survivingWait;
			assert.equal(credential.kind === "oauth" && credential.accessToken, "new");
		}
	});
}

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
		await setImmediate();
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
		await setImmediate();
	}
	assert.equal(db.prepare("SELECT secret_sealed FROM accounts WHERE id = ?").get(account.id)?.secret_sealed, secret);
});

test("an OAuth denial cannot reuse a stale catalog while its response body is pending", async (t) => {
	let clock = 1_800_000_000_000;
	const started = Promise.withResolvers<void>();
	const base = stubExecutor("claude-code", () => jsonUpstream(chatCompletion()));
	let upstreamBody!: ReadableStreamDefaultController<Uint8Array>;
	const oauthFetch: OAuthFetch = async () => {
		const body = new ReadableStream<Uint8Array>({ start(controller) { upstreamBody = controller; } });
		started.resolve();
		return new Response(body, { status: 401 });
	};
	const { app, db, secrets } = await makeApp(t, [{ ...base, async listModels({ credential }) {
		await credential();
		return [modelId("prior")];
	} }], () => clock, oauthFetch);
	const account = addAccount(db, secrets, { id: "acct-a", provider: "claude-code" });
	upsertAccount(db, { ...account, secret: secrets.seal(JSON.stringify({
		kind: "oauth", accessToken: "old", refreshToken: "fixture", expiresAt: clock + 11 * 60_000, meta: {},
	})) });
	assert.equal((await app.inject("/v1/models")).json().data.length, 1);
	clock += 11 * 60_000;
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const refresh = credentialFor({ db, secrets, now: () => clock, fetch: oauthFetch }, account)();
	const refreshRejected = assert.rejects(refresh, { name: "CredentialTimeoutError" });
	await started.promise;
	const listing = app.inject("/v1/models");
	await setImmediate(); // let the catalog join the refresh started outside discovery
	try {
		t.mock.timers.tick(30_000);
		assert.deepEqual((await listing).json().data, []);
		await refreshRejected;
	} finally {
		upstreamBody.close();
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
