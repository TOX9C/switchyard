import assert from "node:assert/strict";
import { test } from "node:test";
import { providerId } from "../../src/domain/ids.ts";
import { createExecutors } from "../../src/providers/registry.ts";
import type { Executor } from "../../src/providers/types.ts";
import { mid, streamResponse, stubFetch, testCall, testContext } from "./helpers.ts";

const fetchStub = () => stubFetch(() => streamResponse("{}"));

test("createExecutors always provides the api-key builtins", () => {
	const { fetchFn } = fetchStub();
	const executors = createExecutors([], [], { fetch: fetchFn });
	assert.deepEqual(
		[...executors.keys()].sort(),
		["nvidia", "opencode-go", "opencode-zen"],
	);
});

test("custom provider rows become compatible executors", async () => {
	const { fetchFn, calls } = fetchStub();
	const executors = createExecutors(
		[
			{ id: providerId("custom"), baseUrl: "https://custom.example.com/v1", defaultProtocol: "anthropic" },
			{ id: providerId("local"), baseUrl: null, defaultProtocol: null },
		],
		[],
		{ fetch: fetchFn },
	);
	assert.equal(executors.has(providerId("custom")), true);
	// No base URL means no executor can be built.
	assert.equal(executors.has(providerId("local")), false);
	const custom = executors.get(providerId("custom"));
	assert.ok(custom);
	await custom.execute(testCall(), testContext());
	assert.equal(calls[0].url, "https://custom.example.com/v1/messages");
});

test("provider row base_url overrides the builtin default", async () => {
	const { fetchFn, calls } = fetchStub();
	const executors = createExecutors(
		[{ id: providerId("nvidia"), baseUrl: "https://nim.example.com/v1", defaultProtocol: null }],
		[],
		{ fetch: fetchFn },
	);
	const nvidia = executors.get(providerId("nvidia"));
	assert.ok(nvidia);
	await nvidia.execute(testCall(), testContext());
	assert.equal(calls[0].url, "https://nim.example.com/v1/chat/completions");
});

test("extra executors are added and win on id conflicts", () => {
	const { fetchFn } = fetchStub();
	const fake: Executor = {
		provider: providerId("claude-code"),
		protocolFor: () => "anthropic",
		execute: async () => ({ status: 200, headers: new Headers(), body: null }),
		listModels: async () => [mid("claude-x")],
	};
	const executors = createExecutors([], [fake], { fetch: fetchFn });
	assert.equal(executors.get(providerId("claude-code")), fake);
	const clash: Executor = { ...fake, provider: providerId("nvidia") };
	const withClash = createExecutors([], [clash], { fetch: fetchFn });
	assert.equal(withClash.get(providerId("nvidia")), clash);
});
