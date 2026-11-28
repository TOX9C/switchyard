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
import { getProvider, upsertProvider } from "../../src/storage/providers.ts";
import { listAccountsByProvider, upsertAccount } from "../../src/storage/accounts.ts";
import { createAccount } from "../../src/domain/account.ts";
import { TEST_SECRET_ENV } from "../pipeline/helpers.ts";

type CatalogEntryView = {
	id: string;
	name: string;
	logo: string;
	group: string;
	methods: string[];
	description: string;
	baseUrl?: string;
	protocol?: string;
	keyUrl?: string;
};

async function makeApp(t: TestContext): Promise<{ app: FastifyInstance; db: DatabaseSync; secrets: SecretBox }> {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-api-catalog-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const db = openDb(join(dir, "switchyard.sqlite"));
	const dataDir = join(dir, "data");
	const secrets = loadSecretBox(TEST_SECRET_ENV);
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

async function catalog(app: FastifyInstance): Promise<CatalogEntryView[]> {
	const res = await app.inject({ method: "GET", url: "/api/providers/catalog" });
	assert.equal(res.statusCode, 200, res.body);
	return (res.json() as { entries: CatalogEntryView[] }).entries;
}

function addAccount(db: DatabaseSync, secrets: SecretBox, provider: string, key: string): void {
	upsertProvider(db, { id: provider });
	upsertAccount(
		db,
		createAccount({
			id: `${provider}--test`,
			provider,
			label: "test",
			secret: secrets.seal(JSON.stringify({ kind: "api-key", key })),
		}),
	);
}

test("GET /api/providers/catalog lists entries, custom last, connected excluded", async (t) => {
	const { app, db, secrets } = await makeApp(t);
	addAccount(db, secrets, "openai", "sk-live");

	const entries = await catalog(app);
	const ids = entries.map((entry) => entry.id);
	assert.ok(ids.includes("openai") === false, "connected provider must be excluded");
	assert.ok(ids.includes("anthropic"));
	assert.ok(ids.includes("antigravity"));
	assert.ok(ids.includes("claude-code"));
	assert.equal(entries[entries.length - 1].id, "custom");
	assert.equal(entries[entries.length - 1].group, "custom");
	// Every API-key entry carries the fields the executor needs.
	for (const entry of entries.filter((e) => e.group === "api-key")) {
		assert.ok(entry.baseUrl !== undefined && entry.baseUrl.startsWith("https://"), entry.id);
		assert.ok(entry.protocol === "openai-chat" || entry.protocol === "anthropic", entry.id);
		assert.ok(entry.methods.includes("api-key"), entry.id);
	}
});

test("POST /api/providers/catalog/:id/keys creates provider row and dedupes keys", async (t) => {
	const { app, db, secrets } = await makeApp(t);

	const res = await app.inject({
		method: "POST",
		url: "/api/providers/catalog/groq/keys",
		payload: { keys: ["gsk-1", "gsk-2", "gsk-1", "  "], label: "team" },
	});
	assert.equal(res.statusCode, 201, res.body);
	const body = res.json() as { provider: string; added: number; skipped: number; accounts: { id: string }[] };
	assert.equal(body.provider, "groq");
	assert.equal(body.added, 2);
	assert.equal(body.skipped, 2);
	assert.equal(body.accounts.length, 2);

	const provider = getProvider(db, "groq");
	assert.ok(provider !== null);
	assert.equal(provider.baseUrl, "https://api.groq.com/openai/v1");
	assert.equal(provider.defaultProtocol, "openai-chat");
	assert.equal(listAccountsByProvider(db, "groq").length, 2);

	// Re-submitting the same keys adds nothing.
	const again = await app.inject({
		method: "POST",
		url: "/api/providers/catalog/groq/keys",
		payload: { keys: ["gsk-1", "gsk-3"] },
	});
	assert.equal(again.statusCode, 201);
	const second = again.json() as { added: number; skipped: number };
	assert.equal(second.added, 1);
	assert.equal(second.skipped, 1);
	assert.equal(listAccountsByProvider(db, "groq").length, 3);

	// Unknown catalog id and bad bodies.
	const missing = await app.inject({ method: "POST", url: "/api/providers/catalog/nope/keys", payload: { keys: ["k"] } });
	assert.equal(missing.statusCode, 404);
	const bad = await app.inject({ method: "POST", url: "/api/providers/catalog/groq/keys", payload: { keys: "nope" } });
	assert.equal(bad.statusCode, 400);

	// A connected provider leaves the catalog.
	assert.equal((await catalog(app)).some((entry) => entry.id === "groq"), false);
});

test("POST /api/providers/custom validates and creates an endpoint provider", async (t) => {
	const { app, db } = await makeApp(t);

	const res = await app.inject({
		method: "POST",
		url: "/api/providers/custom",
		payload: {
			id: "lab-box",
			name: "Lab Box",
			baseUrl: "https://llm.internal.example/v1",
			protocol: "anthropic",
			keys: ["sk-lab-1", "sk-lab-1"],
		},
	});
	assert.equal(res.statusCode, 201, res.body);
	const body = res.json() as { provider: { id: string; baseUrl: string; protocol: string }; added: number; skipped: number };
	assert.equal(body.provider.id, "lab-box");
	assert.equal(body.provider.baseUrl, "https://llm.internal.example/v1");
	assert.equal(body.provider.protocol, "anthropic");
	assert.equal(body.added, 1);
	assert.equal(body.skipped, 1);

	const provider = getProvider(db, "lab-box");
	assert.equal(provider?.baseUrl, "https://llm.internal.example/v1");
	assert.equal(provider?.defaultProtocol, "anthropic");

	for (const payload of [
		{ id: "Bad Id", name: "x", baseUrl: "https://x.com", protocol: "openai-chat" },
		{ id: "ok", name: "", baseUrl: "https://x.com", protocol: "openai-chat" },
		{ id: "ok", name: "x", baseUrl: "http://example.com", protocol: "openai-chat" },
		{ id: "ok", name: "x", baseUrl: "ftp://x", protocol: "openai-chat" },
		{ id: "ok", name: "x", baseUrl: "https://x.com", protocol: "carrier-pigeon" },
		{ id: "lab-box", name: "dup", baseUrl: "https://x.com", protocol: "openai-chat" },
		{ id: "ok", name: "x", baseUrl: "https://x.com", protocol: "openai-chat", bogus: 1 },
	]) {
		const bad = await app.inject({ method: "POST", url: "/api/providers/custom", payload });
		assert.equal(bad.statusCode, 400, JSON.stringify(payload));
	}

	// http is allowed for localhost/private ranges.
	const local = await app.inject({
		method: "POST",
		url: "/api/providers/custom",
		payload: { id: "local-llm", name: "Local", baseUrl: "http://localhost:11434/v1", protocol: "openai-chat", keys: [] },
	});
	assert.equal(local.statusCode, 201, local.body);

	// Provider rows without keys are valid too.
	const bare = await app.inject({
		method: "POST",
		url: "/api/providers/custom",
		payload: { id: "no-keys", name: "NoKeys", baseUrl: "https://x.com/v1", protocol: "gemini" },
	});
	assert.equal(bare.statusCode, 201, bare.body);
});
