import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder } from "../../src/logs/recorder.ts";
import { createExecutors } from "../../src/providers/registry.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox } from "../../src/storage/secrets.ts";
import { updateProviderConfig } from "../../src/storage/providers.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { addAccount, chatBody, chatCompletion, TEST_SECRET_ENV } from "../pipeline/helpers.ts";
import type { UpstreamFetch } from "../../src/net/egress.ts";

const oldUrl = "http://127.0.0.1:43123/old";
const newUrl = "http://127.0.0.1:43123/new";
const catalogUrl = "https://api.deepseek.com/v1";

type Discovery = (url: string) => string | Promise<string>;

async function setup(t: TestContext, options: {
	seed?: Parameters<typeof addAccount>[2];
	legacy?: boolean;
	discover?: Discovery;
	beforeChat?: (url: string) => void | Promise<void>;
	onCall?: () => void;
} = {}) {
	const db = openDb(":memory:");
	const secrets = loadSecretBox(TEST_SECRET_ENV);
	if (options.seed !== undefined) {
		addAccount(db, secrets, options.seed);
		if (options.legacy) {
			putSetting(db, `provider_config.${options.seed.provider}`, { baseUrl: oldUrl, protocol: "openai-chat" });
		} else {
			updateProviderConfig(db, options.seed.provider, { baseUrl: oldUrl, defaultProtocol: "openai-chat" });
		}
	}
	const fetch: UpstreamFetch = async (url, init) => {
		const isModelList = init.method === "GET" && url.endsWith("/models");
		if (url === `${newUrl}/messages` && init.headers["x-api-key"] === "sk-seed") {
			assert.equal(JSON.parse(init.body!).model, "m");
			return Response.json({
				id: "msg_synthetic", type: "message", role: "assistant", model: "m",
				content: [{ type: "text", text: "new endpoint and protocol" }],
				stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 2 },
			});
		}
		for (const [base, model, key] of [
			[oldUrl, "old-model", options.seed === undefined ? "synthetic" : "sk-seed"],
			[newUrl, "new-model", "sk-seed"],
			[catalogUrl, "catalog-model", "synthetic"],
		]) {
			if (isModelList && url === `${base}/models`
				&& (base === newUrl ? init.headers["x-api-key"] === key : init.headers.authorization === `Bearer ${key}`)) {
				return Response.json({ data: [{ id: options.discover === undefined ? model : await options.discover(url) }] });
			}
			if (url === `${base}/chat/completions` && base !== newUrl && init.headers.authorization === `Bearer ${key}`) {
				await options.beforeChat?.(url);
				assert.equal(JSON.parse(init.body!).model, "m");
				return Response.json(chatCompletion(model));
			}
		}
		return Response.json({ error: "unexpected synthetic request" }, { status: 400 });
	};
	const dataDir = mkdtempSync(join(tmpdir(), "switchyard-provider-config-"));
	const recorder = createCallRecorder({ db, dataDir });
	if (options.onCall !== undefined) recorder.subscribe(options.onCall);
	const app = await buildApp({
		db, secrets, dataDir, recorder,
		executors: createExecutors(db, [], { fetch }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		now: () => 1000,
		retryBudgetMs: options.beforeChat === undefined ? 0 : 3000,
	});
	t.after(async () => {
		await app.close();
		await recorder.flush();
		db.close();
		rmSync(dataDir, { recursive: true, force: true });
	});
	const create = () => app.inject({
		method: "POST", url: "/api/providers/custom",
		payload: { id: "synthetic", name: "Synthetic", protocol: "openai-chat", baseUrl: oldUrl, keys: ["synthetic"] },
	});
	const chat = (id: string) => app.inject({ method: "POST", url: "/v1/chat/completions", payload: chatBody(`${id}/m`) });
	const list = async () => (await app.inject("/v1/models")).json<{ data: { id: string }[] }>().data.map(({ id }) => id);
	const sync = (id: string) => app.inject({ method: "POST", url: `/api/providers/${id}/models/sync` });
	const patch = () => app.inject({ method: "PATCH", url: "/api/providers/synthetic", payload: {
		base_url: newUrl, default_protocol: "anthropic",
	} });
	return { app, db, create, chat, list, sync, patch };
}

test("new custom and catalog API-key providers route, list and sync without restart", async (t) => {
	const { app, create, chat, list, sync } = await setup(t);
	assert.deepEqual(await list(), []);
	assert.equal((await create()).statusCode, 201);
	assert.equal((await app.inject({
		method: "POST", url: "/api/providers/catalog/deepseek/keys", payload: { keys: ["synthetic"] },
	})).statusCode, 201);
	for (const [id, model] of [["synthetic", "old-model"], ["deepseek", "catalog-model"]]) {
		const response = await chat(id);
		assert.equal(response.statusCode, 200, response.body);
		assert.equal(response.json().choices[0].message.content, model);
		const synced = await sync(id);
		assert.equal(synced.statusCode, 200, synced.body);
		assert.deepEqual(synced.json().provider.availableModels, [{ model, enabled: true }]);
	}
	assert.deepEqual(await list(), ["deepseek/catalog-model", "synthetic/old-model"]);
});

test("editing an endpoint and protocol takes effect across inference, listing and Sync without restart", async (t) => {
	const { app, chat, list, sync, patch } = await setup(t, { seed: { id: "seed", provider: "synthetic" }, legacy: true });
	const before = await chat("synthetic");
	assert.equal(before.statusCode, 200, before.body);
	assert.equal(before.json().choices[0].message.content, "old-model");
	assert.deepEqual(await list(), ["synthetic/old-model"]);
	assert.equal((await sync("synthetic")).statusCode, 200);
	const off = await app.inject({ method: "PATCH", url: "/api/providers/synthetic/models", payload: {
		model: "old-model", enabled: false,
	} });
	assert.equal(off.statusCode, 200, off.body);
	const patched = await patch();
	assert.equal(patched.statusCode, 200, patched.body);
	assert.deepEqual(patched.json().provider.availableModels, [{ model: "old-model", enabled: false }]);
	const response = await chat("synthetic");
	assert.equal(response.statusCode, 200, response.body);
	assert.equal(response.json().choices[0].message.content, "new endpoint and protocol");
	assert.deepEqual(await list(), ["synthetic/new-model"]);
	const synced = await sync("synthetic");
	assert.equal(synced.statusCode, 200, synced.body);
	assert.deepEqual(synced.json().provider.availableModels, [
		{ model: "new-model", enabled: true }, { model: "old-model", enabled: false },
	]);
});

test("deleting and re-adding identical provider config does not reuse a warm model catalog", async (t) => {
	let model = "deleted-model";
	const { app, create, chat, list, sync } = await setup(t, { discover: () => model });
	assert.equal((await create()).statusCode, 201);
	assert.deepEqual(await list(), ["synthetic/deleted-model"]);
	assert.equal((await sync("synthetic")).statusCode, 200);
	assert.equal((await app.inject({ method: "DELETE", url: "/api/providers/synthetic" })).statusCode, 200);
	assert.equal((await chat("synthetic")).statusCode, 404);
	// Recreate before listing again, with the same endpoint, protocol and timestamps.
	model = "readded-model";
	assert.equal((await create()).statusCode, 201);
	assert.deepEqual(await list(), ["synthetic/readded-model"]);
	const synced = await sync("synthetic");
	assert.equal(synced.statusCode, 200, synced.body);
	assert.deepEqual(synced.json().provider.availableModels, [{ model: "readded-model", enabled: true }]);
});

test("editing a legacy provider setting invalidates public and saved discovery without restart", async (t) => {
	const { app, db, chat, list, sync } = await setup(t, { seed: { id: "seed", provider: "synthetic" }, legacy: true });
	assert.deepEqual(await list(), ["synthetic/old-model"]);
	assert.equal((await sync("synthetic")).statusCode, 200);
	putSetting(db, "provider_config.synthetic", { baseUrl: newUrl, protocol: "anthropic" });
	assert.deepEqual((await app.inject("/api/providers")).json().providers[0].availableModels, []);
	assert.deepEqual(await list(), ["synthetic/new-model"]);
	const response = await chat("synthetic");
	assert.equal(response.statusCode, 200, response.body);
	assert.equal(response.json().choices[0].message.content, "new endpoint and protocol");
});

test("an endpoint edit discards in-flight /v1 discovery and admin Sync from the old config", { timeout: 3000 }, async (t) => {
	const listStarted = Promise.withResolvers<void>();
	const syncStarted = Promise.withResolvers<void>();
	const oldModel = Promise.withResolvers<string>();
	let oldRequests = 0;
	const { app, list, sync, patch } = await setup(t, {
		seed: { id: "seed", provider: "synthetic" },
		discover(url) {
			if (url === `${newUrl}/models`) return "new-model";
			(++oldRequests === 1 ? listStarted : syncStarted).resolve();
			return oldModel.promise;
		},
	});
	const listing = list();
	await Promise.race([listStarted.promise, listing.then(() => assert.fail("listing did not reach the upstream"))]);
	const syncing = sync("synthetic");
	try {
		await Promise.race([syncStarted.promise, syncing.then(() => assert.fail("Sync did not reach the upstream"))]);
		assert.equal((await patch()).statusCode, 200);
	} finally {
		oldModel.resolve("obsolete-model");
	}
	assert.deepEqual(await listing, []);
	assert.equal((await syncing).statusCode, 409);
	assert.deepEqual((await app.inject("/api/providers")).json().providers[0].availableModels, []);
	assert.deepEqual(await list(), ["synthetic/new-model"]);
});

test("a queued request does not start an upstream attempt on an edited provider revision", { timeout: 3000 }, async (t) => {
	const started = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const admitted = Promise.withResolvers<void>();
	let calls = 0;
	const { app, chat, patch } = await setup(t, {
		seed: { id: "seed", provider: "synthetic" },
		async beforeChat() {
			started.resolve();
			await release.promise;
		},
		onCall() {
			if (++calls === 2) admitted.resolve();
		},
	});
	assert.equal((await app.inject({
		method: "PATCH", url: "/api/providers/synthetic", payload: { maxConcurrent: 1 },
	})).statusCode, 200);
	const first = chat("synthetic");
	await Promise.race([started.promise, first.then(() => assert.fail("first request did not reach the upstream"))]);
	const queued = chat("synthetic");
	try {
		await Promise.race([admitted.promise, queued.then(() => assert.fail("second request did not queue"))]);
		assert.equal((await patch()).statusCode, 200);
	} finally {
		release.resolve();
	}
	assert.equal((await first).statusCode, 200);
	assert.equal((await queued).statusCode, 503);
	assert.equal((await chat("synthetic")).json().choices[0].message.content, "new endpoint and protocol");
});
