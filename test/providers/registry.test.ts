import assert from "node:assert/strict";
import { test } from "node:test";
import { providerId } from "../../src/domain/ids.ts";
import { createExecutors } from "../../src/providers/registry.ts";
import type { Executor } from "../../src/providers/types.ts";
import { openDb } from "../../src/storage/db.ts";
import { upsertProvider, updateProviderConfig } from "../../src/storage/providers.ts";
import { mid, streamResponse, stubFetch, testCall, testContext } from "./helpers.ts";

const fetchStub = () => stubFetch(() => streamResponse("{}"));

test("createExecutors always provides the api-key builtins", () => {
	const { fetchFn } = fetchStub();
	using db = openDb(":memory:");
	const executors = createExecutors(db, [], { fetch: fetchFn });
	for (const id of ["nvidia", "opencode-go", "opencode-zen"]) {
		assert.equal(executors.get(providerId(id))?.protocolFor(mid("unmapped")), "openai-chat");
	}
});

test("custom provider rows become compatible executors", async () => {
	const { fetchFn, calls } = fetchStub();
	using db = openDb(":memory:");
	upsertProvider(db, { id: "custom" });
	upsertProvider(db, { id: "local" });
	updateProviderConfig(db, "custom", { baseUrl: "https://custom.example.com/v1", defaultProtocol: "anthropic" });
	const executors = createExecutors(db, [], { fetch: fetchFn });
	assert.equal(executors.get(providerId("local")), undefined);
	const custom = executors.get(providerId("custom"));
	assert.ok(custom);
	await custom.execute(testCall(), testContext());
	assert.equal(calls[0].url, "https://custom.example.com/v1/messages");
});

test("NVIDIA honors current row config without dropping provider-specific egress", async () => {
	const { fetchFn, calls } = fetchStub();
	using db = openDb(":memory:");
	upsertProvider(db, { id: "nvidia" });
	const executors = createExecutors(db, [], { fetchFor: (id) => {
		assert.equal(id, "nvidia");
		return fetchFn;
	} });
	await executors.get(providerId("nvidia"))!.execute(testCall(), testContext());
	updateProviderConfig(db, "nvidia", { baseUrl: "https://nim.example.com/v1" });
	await executors.get(providerId("nvidia"))!.execute(testCall(), testContext());
	assert.deepEqual(calls.map(({ url }) => url), [
		"https://integrate.api.nvidia.com/v1/chat/completions",
		"https://nim.example.com/v1/chat/completions",
	]);
});

test("extra executors are added and win on id conflicts", () => {
	const { fetchFn } = fetchStub();
	const fake: Executor = {
		provider: providerId("claude-code"),
		protocolFor: () => "anthropic",
		execute: async () => ({ status: 200, headers: new Headers(), body: null }),
		listModels: async () => [mid("claude-x")],
	};
	using db = openDb(":memory:");
	upsertProvider(db, { id: "claude-code" });
	updateProviderConfig(db, "claude-code", { baseUrl: "https://custom.example.com/v1", defaultProtocol: "gemini" });
	const executors = createExecutors(db, [fake], { fetch: fetchFn });
	assert.equal(executors.get(providerId("claude-code")), fake);
	const clash: Executor = { ...fake, provider: providerId("nvidia") };
	const withClash = createExecutors(db, [clash], { fetch: fetchFn });
	assert.equal(withClash.get(providerId("nvidia")), clash);
});

test("existing unsafe provider configurations fail closed before credential dispatch", () => {
	using db = openDb(":memory:");
	upsertProvider(db, { id: "nvidia" });
	const registry = createExecutors(db);
	assert.ok(registry.get(providerId("nvidia")));
	updateProviderConfig(db, "nvidia", { baseUrl: "http://public.example/v1" });
	assert.equal(registry.get(providerId("nvidia")), undefined);
});
