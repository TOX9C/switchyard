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
import { upsertProvider } from "../../src/storage/providers.ts";
import { upsertAccount } from "../../src/storage/accounts.ts";
import { createAccount } from "../../src/domain/account.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { TEST_SECRET_ENV } from "../pipeline/helpers.ts";

function tempDb(t: TestContext): { db: DatabaseSync; dataDir: string; secrets: SecretBox } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-api-providers-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return {
		db: openDb(join(dir, "switchyard.sqlite")),
		dataDir: join(dir, "data"),
		secrets: loadSecretBox(TEST_SECRET_ENV),
	};
}

async function makeApp(t: TestContext): Promise<{ app: FastifyInstance; db: DatabaseSync; secrets: SecretBox }> {
	const { db, dataDir, secrets } = tempDb(t);
	const app = await buildApp({
		db,
		secrets,
		executors: new Map(),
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
	accounts: { total: number; enabled: number; benched: number; broken: number };
};

async function providers(app: FastifyInstance): Promise<ProviderView[]> {
	const res = await app.inject({ method: "GET", url: "/api/providers" });
	assert.equal(res.statusCode, 200);
	return (res.json() as { providers: ProviderView[] }).providers;
}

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
