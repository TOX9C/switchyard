import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute } from "../../src/domain/route.ts";
import { DirectError } from "../../src/domain/errors.ts";
import { connectionKey } from "../../src/storage/repo.ts";
import { resolveRoute } from "../../src/pipeline/resolve.ts";
import {
	addConnection,
	addProvider,
	makeRepoEnv,
} from "./helpers.ts";

function expectDirectError(fn: () => unknown, status: number, code: string) {
	try {
		fn();
		assert.fail(`expected DirectError ${status} ${code}`);
	} catch (e) {
		assert.ok(e instanceof DirectError, `expected DirectError, got ${String(e)}`);
		assert.equal(e.status, status);
		assert.equal(e.code, code);
	}
}

test("resolveRoute: provider not found is 404 PROVIDER_NOT_FOUND", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, { id: "nvidia" });
		expectDirectError(
			() => resolveRoute(parseRoute("other/m"), "openai-chat", env.repo),
			404,
			"PROVIDER_NOT_FOUND",
		);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: named connection missing is 404 CONNECTION_NOT_FOUND", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		addConnection(env.repo);
		expectDirectError(
			() => resolveRoute(parseRoute("nvidia@nope/m"), "openai-chat", env.repo),
			404,
			"CONNECTION_NOT_FOUND",
		);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: CONNECTION_REQUIRED before any upstream call", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		addConnection(env.repo, { id: "a" });
		addConnection(env.repo, { id: "b" });
		expectDirectError(
			() => resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo),
			409,
			"CONNECTION_REQUIRED",
		);
		// An explicit @connection still resolves.
		const r = resolveRoute(parseRoute("nvidia@b/m"), "openai-chat", env.repo);
		assert.equal(r.connection.id, "b");
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: single connection is used without @", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		addConnection(env.repo, { id: "solo" });
		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo);
		assert.equal(r.connection.id, "solo");
		assert.equal(r.connectionKey, connectionKey("nvidia", "solo"));
		assert.equal(r.upstreamProtocol, "openai-chat");
		assert.equal(r.upstreamBaseUrl, "http://127.0.0.1:9");
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: unknown model passes through with provider defaults", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, {
			baseUrl: "http://upstream.example",
			defaultUpstreamProtocol: "anthropic",
		});
		addConnection(env.repo);
		const r = resolveRoute(parseRoute("nvidia/some/unknown-model"), "openai-chat", env.repo);
		assert.equal(r.model, "some/unknown-model");
		assert.equal(r.upstreamProtocol, "anthropic");
		assert.equal(r.upstreamBaseUrl, "http://upstream.example");
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: model record lookup order connection > provider-wide > default", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, {
			baseUrl: "http://default.example",
			defaultUpstreamProtocol: "openai-chat",
		});
		const conn = addConnection(env.repo, { id: "work" });
		const connKey = connectionKey("nvidia", "work");
		// provider-wide record
		env.repo.upsertModel({
			providerId: "nvidia",
			connectionId: null,
			model: "m1",
			upstreamProtocol: "openai-responses",
			upstreamBaseUrl: "http://wide.example",
			source: "manual",
			enabled: true,
		});
		// connection-specific record wins
		env.repo.upsertModel({
			providerId: "nvidia",
			connectionId: connKey,
			model: "m1",
			upstreamProtocol: "gemini",
			upstreamBaseUrl: "http://conn.example",
			source: "manual",
			enabled: true,
		});
		const r1 = resolveRoute(parseRoute("nvidia@work/m1"), "openai-chat", env.repo);
		assert.equal(r1.upstreamProtocol, "gemini");
		assert.equal(r1.upstreamBaseUrl, "http://conn.example");
		void conn;
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: provider-wide record applies when no connection-specific one", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		addConnection(env.repo);
		env.repo.upsertModel({
			providerId: "nvidia",
			connectionId: null,
			model: "m2",
			upstreamProtocol: "anthropic",
			upstreamBaseUrl: null,
			source: "manual",
			enabled: true,
		});
		const r = resolveRoute(parseRoute("nvidia/m2"), "openai-chat", env.repo);
		assert.equal(r.upstreamProtocol, "anthropic");
		assert.equal(r.upstreamBaseUrl, "http://127.0.0.1:9");
	} finally {
		env.cleanup();
	}
});
