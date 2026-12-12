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
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { openDb } from "../../src/storage/db.ts";
import { syncProviderModels, upsertProvider } from "../../src/storage/providers.ts";
import { upsertAccount } from "../../src/storage/accounts.ts";
import { createAccount } from "../../src/domain/account.ts";
import { getSetting, putSetting } from "../../src/storage/settings.ts";
import { TEST_SECRET_ENV, addAccount, stubExecutor } from "../pipeline/helpers.ts";
import { modelId, type ProviderId } from "../../src/domain/ids.ts";
import type { Executor } from "../../src/providers/types.ts";

function tempDb(t: TestContext): { db: DatabaseSync; dataDir: string; secrets: SecretBox } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-api-providers-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return {
		db: openDb(join(dir, "switchyard.sqlite")),
		dataDir: join(dir, "data"),
		secrets: loadSecretBox(TEST_SECRET_ENV),
	};
}

async function makeApp(
	t: TestContext,
	executors: ReadonlyMap<ProviderId, Executor> = new Map(),
): Promise<{ app: FastifyInstance; db: DatabaseSync; secrets: SecretBox }> {
	const { db, dataDir, secrets } = tempDb(t);
	const app = await buildApp({
		db,
		secrets,
		executors,
		recorder: createCallRecorder({ db, dataDir }),
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
	});
	t.after(() => app.close());
	return { app, db, secrets };
}

type ProviderView = {
	id: string;
	label: string;
	enabled: boolean;
	custom: boolean;
	oauthCapable: boolean;
	aliases: string[];
	baseUrl: string | null;
	defaultProtocol: string | null;
	strategy: string;
	maxConcurrent: number;
	availableModels: Array<{ model: string; enabled: boolean }>;
	accounts: { total: number; enabled: number; benched: number; broken: number };
};

async function providers(app: FastifyInstance): Promise<ProviderView[]> {
	const res = await app.inject({ method: "GET", url: "/api/providers" });
	assert.equal(res.statusCode, 200);
	return (res.json() as { providers: ProviderView[] }).providers;
}

test("sidebar provider count includes connected providers once, even when their accounts are disabled", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	addAccount(db, secrets, { id: "a", provider: "nvidia", enabled: false });
	addAccount(db, secrets, { id: "b", provider: "nvidia", enabled: false });
	upsertProvider(db, { id: "unconnected" });
	const result = await app.inject("/api/providers?countOnly=true");
	assert.equal(result.statusCode, 200);
	assert.deepEqual(result.json(), { total: 1 });
});

test("GET /api/providers lists providers with aliases, config, strategy and account counts", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	upsertProvider(db, { id: "nvidia", label: "NVIDIA" });
	upsertProvider(db, { id: "antigravity" });
	putSetting(db, "provider_alias.gemini", "nvidia");
	putSetting(db, "provider_alias.gem", "nvidia");
	upsertAccount(
		db,
		createAccount({
			id: "nvidia--a",
			provider: "nvidia",
			label: "a",
			secret: secrets.seal(JSON.stringify({ kind: "api-key", key: "sk-aaaa" })),
		}),
	);
	upsertAccount(
		db,
		createAccount({
			id: "nvidia--b",
			provider: "nvidia",
			label: "b",
			enabled: false,
			secret: secrets.seal(JSON.stringify({ kind: "api-key", key: "sk-bbbb" })),
		}),
	);

	const list = await providers(app);
	const nvidia = list.find((p) => p.id === "nvidia");
	// Providers without accounts are not "connected" and stay out of the list.
	const antigravity = list.find((p) => p.id === "antigravity");
	assert.ok(nvidia);
	assert.equal(antigravity, undefined);
	assert.equal(nvidia.label, "NVIDIA");
	assert.equal(nvidia.custom, false);
	assert.deepEqual(nvidia.aliases, ["gem", "gemini"]);
	assert.equal(nvidia.strategy, "round-robin");
	assert.equal(nvidia.maxConcurrent, 3);
	assert.deepEqual(nvidia.accounts, { total: 2, enabled: 1, benched: 0, broken: 0 });
});

test("GET /api/providers/strategies lists every selectable strategy", async (t) => {
	const { app } = await makeApp(t);
	const res = await app.inject({ method: "GET", url: "/api/providers/strategies" });
	assert.equal(res.statusCode, 200);
	const { strategies } = res.json() as { strategies: { name: string; description: string }[] };
	assert.deepEqual(
		strategies.map((s) => s.name),
		[
			"priority",
			"fill-first",
			"round-robin",
			"p2c",
			"random",
			"least-used",
			"cost-optimized",
			"expiry-first",
			"strict-random",
			"soonest-reset",
		],
	);
	for (const strategy of strategies) {
		assert.ok(strategy.description.length > 0, strategy.name);
	}
});

test("PATCH /api/providers/:id updates enabled, label, base_url, protocol and strategy", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });

	const res = await app.inject({
		method: "PATCH",
		url: "/api/providers/nvidia",
		payload: {
			enabled: false,
			label: "NVIDIA NIM",
			base_url: "https://integrate.api.nvidia.com/v1/",
			default_protocol: "openai-chat",
			strategy: "fill-first",
		},
	});
	assert.equal(res.statusCode, 200);
	const { provider } = res.json() as { provider: ProviderView };
	assert.equal(provider.enabled, false);
	assert.equal(provider.label, "NVIDIA NIM");
	assert.equal(provider.baseUrl, "https://integrate.api.nvidia.com/v1");
	assert.equal(provider.defaultProtocol, "openai-chat");
	assert.equal(provider.strategy, "fill-first");

	// strategy: null resets to the default
	const reset = await app.inject({
		method: "PATCH",
		url: "/api/providers/nvidia",
		payload: { strategy: null },
	});
	assert.equal(reset.statusCode, 200);
	assert.equal((reset.json() as { provider: ProviderView }).provider.strategy, "round-robin");
});

test("PATCH /api/providers/:id saves and validates the provider-wide key concurrency limit", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });

	const res = await app.inject({ method: "PATCH", url: "/api/providers/nvidia", payload: { maxConcurrent: 8 } });
	assert.equal(res.statusCode, 200);
	assert.equal((res.json() as { provider: ProviderView }).provider.maxConcurrent, 8);
	assert.equal(getSetting(db, "routing.maxConcurrent.nvidia"), 8);

	for (const maxConcurrent of [-1, 1.5, "5", null]) {
		const bad = await app.inject({ method: "PATCH", url: "/api/providers/nvidia", payload: { maxConcurrent } });
		assert.equal(bad.statusCode, 400, JSON.stringify(maxConcurrent));
		assert.equal(getSetting(db, "routing.maxConcurrent.nvidia"), 8);
	}
	const off = await app.inject({ method: "PATCH", url: "/api/providers/nvidia", payload: { maxConcurrent: 0 } });
	assert.equal(off.statusCode, 200);
	assert.equal((off.json() as { provider: ProviderView }).provider.maxConcurrent, 0);
});

test("PATCH /api/providers/:id rejects bad input and missing providers", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });

	for (const payload of [
		{ bogus: 1 },
		{ enabled: "yes" },
		{ label: 42 },
		{ base_url: "not a url" },
		{ base_url: "ftp://x" },
		{ default_protocol: "xmlrpc" },
		{ strategy: "chaos" },
	]) {
		const res = await app.inject({ method: "PATCH", url: "/api/providers/nvidia", payload });
		assert.equal(res.statusCode, 400, JSON.stringify(payload));
		assert.ok((res.json() as { error: { message: string } }).error.message.length > 0);
	}
	const missing = await app.inject({ method: "PATCH", url: "/api/providers/nope", payload: { enabled: false } });
	assert.equal(missing.statusCode, 404);
});

test("POST /api/providers creates a custom OpenAI-compatible provider", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	const res = await app.inject({
		method: "POST",
		url: "/api/providers",
		payload: { id: "my-endpoint", label: "Mine", base_url: "https://llm.example.com/v1", default_protocol: "openai-responses" },
	});
	assert.equal(res.statusCode, 201);
	const { provider } = res.json() as { provider: ProviderView };
	assert.equal(provider.id, "my-endpoint");
	assert.equal(provider.custom, true);
	assert.equal(provider.baseUrl, "https://llm.example.com/v1");
	assert.equal(provider.defaultProtocol, "openai-responses");
	assert.equal(provider.strategy, "round-robin");

	// A provider with no accounts is not listed until one is connected.
	assert.equal((await providers(app)).some((p) => p.id === "my-endpoint"), false);
	upsertAccount(
		db,
		createAccount({
			id: "my-endpoint--a",
			provider: "my-endpoint",
			label: "a",
			secret: secrets.seal(JSON.stringify({ kind: "api-key", key: "sk-x" })),
		}),
	);
	const list = await providers(app);
	assert.ok(list.some((p) => p.id === "my-endpoint"));
});

test("POST /api/providers rejects invalid, duplicate and built-in ids", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "taken" });

	for (const payload of [
		{ id: "Bad Id", base_url: "https://x.com" },
		{ id: "-lead", base_url: "https://x.com" },
		{ id: "nvidia", base_url: "https://x.com" },
		{ id: "taken", base_url: "https://x.com" },
		{ id: "ok-id" },
		{ id: "ok-id", base_url: "not a url" },
		{ id: "ok-id", base_url: "https://x.com", default_protocol: "carrier-pigeon" },
		{ id: "ok-id", base_url: "https://x.com", extra: true },
	]) {
		const res = await app.inject({ method: "POST", url: "/api/providers", payload });
		assert.equal(res.statusCode, 400, JSON.stringify(payload));
	}
});

test("provider model sync discovers once and toggles one shared catalog", async (t) => {
	const discoveredFrom: string[] = [];
	const base = stubExecutor("nvidia", () => { throw new Error("not used"); });
	const executor: Executor = {
		...base,
		async listModels(ctx) {
			discoveredFrom.push(ctx.account.id);
			return [modelId("model/b"), modelId("model/a")];
		},
	};
	const { app, db, secrets } = await makeApp(t, new Map([[executor.provider, executor]]));
	addAccount(db, secrets, { id: "nvidia--models-a", provider: "nvidia", priority: 0 });
	addAccount(db, secrets, { id: "nvidia--models-b", provider: "nvidia", priority: 1 });

	const synced = await app.inject({ method: "POST", url: "/api/providers/nvidia/models/sync" });
	assert.equal(synced.statusCode, 200);
	assert.deepEqual(discoveredFrom, ["nvidia--models-a"]);
	assert.deepEqual((await providers(app))[0]?.availableModels, [
		{ model: "model/a", enabled: true },
		{ model: "model/b", enabled: true },
	]);

	const toggled = await app.inject({
		method: "PATCH",
		url: "/api/providers/nvidia/models",
		payload: { model: "model/a", enabled: false },
	});
	assert.equal(toggled.statusCode, 200);
	assert.deepEqual((await providers(app))[0]?.availableModels, [
		{ model: "model/a", enabled: false },
		{ model: "model/b", enabled: true },
	]);
});

test("provider model responses include media capabilities", async (t) => {
	const base = stubExecutor("nvidia", () => { throw new Error("not used"); });
	const executor: Executor = {
		...base,
		async listModels() {
			return [modelId("google/gemma-3-12b-it")];
		},
	};
	const { app, db, secrets } = await makeApp(t, new Map([[executor.provider, executor]]));
	addAccount(db, secrets, { id: "nvidia--capabilities", provider: "nvidia" });
	assert.equal((await app.inject({ method: "POST", url: "/api/providers/nvidia/models/sync" })).statusCode, 200);
	assert.deepEqual((await providers(app))[0]?.availableModels, [
		{ model: "google/gemma-3-12b-it", enabled: true, capabilities: ["image-to-text"] },
	]);
});

test("provider model controls validate input and known models", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	addAccount(db, secrets, { id: "nvidia--model-validation", provider: "nvidia" });
	for (const payload of [{}, { model: "" }, { model: "m" }, { model: "m", enabled: "yes" }, { model: "m", enabled: true, extra: 1 }]) {
		const res = await app.inject({ method: "PATCH", url: "/api/providers/nvidia/models", payload });
		assert.equal(res.statusCode, 400, JSON.stringify(payload));
	}
	const missingModel = await app.inject({
		method: "PATCH",
		url: "/api/providers/nvidia/models",
		payload: { model: "m", enabled: false },
	});
	assert.equal(missingModel.statusCode, 404);
	const missingProvider = await app.inject({
		method: "POST",
		url: "/api/providers/nope/models/sync",
	});
	assert.equal(missingProvider.statusCode, 404);
});

test("provider model controls toggle many models at once", async (t) => {
	const base = stubExecutor("nvidia", () => { throw new Error("not used"); });
	const executor: Executor = {
		...base,
		async listModels() {
			return [modelId("model/a"), modelId("model/b"), modelId("model/c")];
		},
	};
	const { app, db, secrets } = await makeApp(t, new Map([[executor.provider, executor]]));
	addAccount(db, secrets, { id: "nvidia--bulk", provider: "nvidia" });
	assert.equal((await app.inject({ method: "POST", url: "/api/providers/nvidia/models/sync" })).statusCode, 200);

	const off = await app.inject({
		method: "PATCH",
		url: "/api/providers/nvidia/models",
		payload: { models: ["model/a", "model/b"], enabled: false },
	});
	assert.equal(off.statusCode, 200);
	assert.deepEqual((await providers(app))[0]?.availableModels, [
		{ model: "model/a", enabled: false },
		{ model: "model/b", enabled: false },
		{ model: "model/c", enabled: true },
	]);

	for (const payload of [
		{ models: [], enabled: true },
		{ models: "model/a", enabled: true },
		{ models: ["model/a", 3], enabled: true },
		{ model: "model/a", models: ["model/a"], enabled: true },
	]) {
		const res = await app.inject({ method: "PATCH", url: "/api/providers/nvidia/models", payload });
		assert.equal(res.statusCode, 400, JSON.stringify(payload));
	}
	const unknown = await app.inject({
		method: "PATCH",
		url: "/api/providers/nvidia/models",
		payload: { models: ["nope"], enabled: true },
	});
	assert.equal(unknown.statusCode, 404);
});

test("provider model sync failure preserves the saved catalog", async (t) => {
	let fail = false;
	const base = stubExecutor("nvidia", () => { throw new Error("not used"); });
	const executor: Executor = {
		...base,
		async listModels() {
			if (fail) throw new Error("model listing failed with HTTP 401. secret-marker");
			return [modelId("model/a")];
		},
	};
	const { app, db, secrets } = await makeApp(t, new Map([[executor.provider, executor]]));
	addAccount(db, secrets, { id: "nvidia--sync-error", provider: "nvidia" });
	assert.equal((await app.inject({ method: "POST", url: "/api/providers/nvidia/models/sync" })).statusCode, 200);
	fail = true;

	const res = await app.inject({ method: "POST", url: "/api/providers/nvidia/models/sync" });
	assert.equal(res.statusCode, 502);
	assert.match(res.body, /HTTP 401/);
	assert.doesNotMatch(res.body, /secret-marker/);
	assert.deepEqual((await providers(app))[0]?.availableModels, [{ model: "model/a", enabled: true }]);
});

test("DELETE /api/providers/:id removes custom providers only", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });
	upsertProvider(db, { id: "custom-x" });

	const builtin = await app.inject({ method: "DELETE", url: "/api/providers/nvidia" });
	assert.equal(builtin.statusCode, 400);

	const missing = await app.inject({ method: "DELETE", url: "/api/providers/nope" });
	assert.equal(missing.statusCode, 404);

	const res = await app.inject({ method: "DELETE", url: "/api/providers/custom-x" });
	assert.equal(res.statusCode, 200);
	assert.deepEqual(res.json(), { deleted: true });
	assert.equal((await providers(app)).some((p) => p.id === "custom-x"), false);
});

test("provider edits roll back settings, route, revision, discoveries and cooldowns together", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	addAccount(db, secrets, { id: "a", provider: "nvidia" });
	syncProviderModels(db, "nvidia", [modelId("live")]);
	db.exec("INSERT INTO account_state VALUES ('a', 9999, 'unauthorized', 1)");
	const snapshot = () => ["providers", "provider_models", "account_state", "settings"].map(table =>
		db.prepare("SELECT * FROM " + table).all());
	const before = snapshot();
	const patch = (strategy: string) => app.inject({
		method: "PATCH", url: "/api/providers/nvidia",
		payload: { enabled: false, label: "Changed", baseUrl: "https://other.example", strategy, maxConcurrent: 3 },
	});
	assert.equal((await patch("invalid")).statusCode, 400);
	assert.deepEqual(snapshot(), before);
	db.exec("CREATE TRIGGER fail_edit BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT, 'fault'); END");
	assert.equal((await patch("round-robin")).statusCode, 500);
	assert.deepEqual(snapshot(), before);
});

test("provider endpoints enforce the same URL policy for creation and edits", async (t) => {
	const { app, db } = await makeApp(t);
	upsertProvider(db, { id: "nvidia" });
	for (const baseUrl of ["http://remote.example", "http://fc.example", "https://user:pass@host", "https://host?x", "https://host/#"]) {
		assert.equal((await app.inject({ method: "POST", url: "/api/providers", payload: { id: "new", baseUrl } })).statusCode, 400);
		assert.equal((await app.inject({ method: "PATCH", url: "/api/providers/nvidia", payload: { baseUrl } })).statusCode, 400);
	}
	for (const baseUrl of ["http://[::1]:11434", "http://[fd00::2]", "http://192.168.0.2/v1", null]) {
		assert.equal((await app.inject({ method: "PATCH", url: "/api/providers/nvidia", payload: { baseUrl } })).statusCode, 200);
	}
});

test("a credential change during model sync preserves previous discoveries", async (t) => {
	const base = stubExecutor("codex", () => { throw new Error("unused"); });
	const executor: Executor = { ...base, async listModels(ctx) {
		await ctx.credential();
		db.prepare("UPDATE accounts SET secret_sealed = ?").run(secrets.seal("changed"));
		return [modelId("stale")];
	} };
	const { app, db, secrets } = await makeApp(t, new Map([[executor.provider, executor]]));
	addAccount(db, secrets, { id: "a", provider: "codex" });
	syncProviderModels(db, "codex", [modelId("live")]);
	assert.equal((await app.inject({ method: "POST", url: "/api/providers/codex/models/sync" })).statusCode, 409);
	const [view] = await providers(app);
	assert.equal(view.oauthCapable, true);
	assert.deepEqual(view.availableModels, [{ model: "live", enabled: true }]);
});

test("dashboard account health queries stay constant as accounts are added", async t => {
	const { app, db, secrets } = await makeApp(t);
	const prepare = db.prepare.bind(db);
	let statements = 0;
	db.prepare = sql => { statements++; return prepare(sql); };
	const measure = async () => {
		const counts = [];
		for (const url of ["/api/providers", "/api/accounts", "/api/overview"]) {
			statements = 0;
			const result = await app.inject(url);
			assert.equal(result.statusCode, 200);
			counts.push(statements);
		}
		return counts;
	};
	addAccount(db, secrets, { id: "a", provider: "nvidia" });
	const single = await measure();
	for (let i = 0; i < 25; i++) addAccount(db, secrets, { id: "b" + i, provider: "nvidia" });
	assert.deepEqual(await measure(), single);
});
