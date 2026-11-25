import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute } from "../../src/domain/route.ts";
import { DirectError } from "../../src/domain/errors.ts";
import { connectionKey } from "../../src/storage/repo.ts";
import { resolveRoute } from "../../src/pipeline/resolve.ts";
import { createAffinityStore } from "../../src/routing/affinity.ts";
import { createQuotaStore } from "../../src/quota/store.ts";
import {
	addConnection,
	addCredential,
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

test("resolveRoute: multiple connections resolve to an ordered pool", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		addConnection(env.repo, { id: "a" });
		addConnection(env.repo, { id: "b" });
		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo);
		assert.equal(r.connection.id, "a");
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["a", "b"],
		);
		// An explicit @connection still resolves to a single-member pool.
		const r2 = resolveRoute(parseRoute("nvidia@b/m"), "openai-chat", env.repo);
		assert.equal(r2.connection.id, "b");
		assert.deepEqual(
			r2.pool.map((c) => c.id),
			["b"],
		);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: agy alias resolves to the antigravity provider", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, { id: "antigravity" });
		addConnection(env.repo, { id: "acct", providerId: "antigravity" });
		const r = resolveRoute(parseRoute("agy/m"), "openai-chat", env.repo);
		assert.equal(r.providerId, "antigravity");
		assert.equal(r.connection.id, "acct");
		const r2 = resolveRoute(parseRoute("agy@acct/m"), "openai-chat", env.repo);
		assert.equal(r2.providerId, "antigravity");
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: affinity binding puts the bound connection first", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		addConnection(env.repo, { id: "a" });
		addConnection(env.repo, { id: "b" });
		const affinity = createAffinityStore({ ttlMs: 60_000, maxEntries: 100, now: () => 0 });
		affinity.bind("nvidia:h:sess-1", "b");
		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo, {
			sessionKey: "h:sess-1",
			affinity,
		});
		assert.equal(r.affinityKey, "nvidia:h:sess-1");
		assert.equal(r.connection.id, "b");
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["b", "a"],
		);
		// A different session key is unaffected.
		const r2 = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo, {
			sessionKey: "h:other",
			affinity,
		});
		assert.equal(r2.connection.id, "a");
		// No session key means no affinity.
		const r3 = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo, {
			sessionKey: null,
			affinity,
		});
		assert.equal(r3.affinityKey, null);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: pool drops connections that cannot serve the model", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		const a = addConnection(env.repo, { id: "a" });
		addConnection(env.repo, { id: "b" });
		addConnection(env.repo, { id: "c" });
		addCredential(env.repo, a, "ka", "sec-a");
		const own = (conn: string, model: string) =>
			env.repo.upsertModel({
				providerId: "nvidia",
				connectionId: connectionKey("nvidia", conn),
				model,
				upstreamProtocol: null,
				upstreamBaseUrl: null,
				source: "upstream",
				enabled: true,
			});
		// a's refreshed list has m1; b's refreshed list lacks it; c was never
		// refreshed, so its models are unknown and it stays eligible.
		own("a", "m1");
		own("b", "other");
		const r = resolveRoute(parseRoute("nvidia/m1"), "openai-chat", env.repo);
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["a", "c"],
		);
		// A provider-wide record makes every connection eligible again.
		env.repo.upsertModel({
			providerId: "nvidia",
			connectionId: null,
			model: "m2",
			upstreamProtocol: null,
			upstreamBaseUrl: null,
			source: "manual",
			enabled: true,
		});
		const r2 = resolveRoute(parseRoute("nvidia/m2"), "openai-chat", env.repo);
		assert.deepEqual(
			r2.pool.map((c) => c.id),
			["a", "b", "c"],
		);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: connections whose credentials are all disabled leave the pool", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		const a = addConnection(env.repo, { id: "a" });
		const b = addConnection(env.repo, { id: "b" });
		addCredential(env.repo, a, "ka", "sec-a");
		addCredential(env.repo, b, "kb", "sec-b", { enabled: false });
		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo);
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["a"],
		);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: no eligible connection is 404 CONNECTION_NOT_FOUND", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		addConnection(env.repo, { id: "a" });
		addConnection(env.repo, { id: "b" });
		// Both accounts have refreshed lists without m1; the only m1 record
		// belongs to a connection that does not exist.
		for (const id of ["a", "b"]) {
			env.repo.upsertModel({
				providerId: "nvidia",
				connectionId: connectionKey("nvidia", id),
				model: "other",
				upstreamProtocol: null,
				upstreamBaseUrl: null,
				source: "upstream",
				enabled: true,
			});
		}
		env.repo.upsertModel({
			providerId: "nvidia",
			connectionId: connectionKey("nvidia", "ghost"),
			model: "m1",
			upstreamProtocol: null,
			upstreamBaseUrl: null,
			source: "manual",
			enabled: true,
		});
		expectDirectError(
			() => resolveRoute(parseRoute("nvidia/m1"), "openai-chat", env.repo),
			404,
			"CONNECTION_NOT_FOUND",
		);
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

test("resolveRoute: a single-connection provider records no affinity", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo);
		addConnection(env.repo, { id: "main" });
		const affinity = createAffinityStore({ ttlMs: 60_000, maxEntries: 100, now: () => 0 });
		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo, {
			sessionKey: "h:s",
			affinity,
		});
		assert.equal(r.affinityKey, null);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: soonest-reset order puts the account that resets first in front", () => {
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, { id: "antigravity" });
		addConnection(env.repo, { id: "a", providerId: "antigravity" });
		addConnection(env.repo, { id: "b", providerId: "antigravity" });
		const quota = createQuotaStore();
		const w = (resetAt: number) => [
			{ scope: "family:gemini", label: "Weekly", fractionLeft: 0.6, resetAt, kind: "limit" as const },
		];
		quota.put({ connectionKey: "antigravity/a", fetchedAt: 0, windows: w(90_000), error: null });
		quota.put({ connectionKey: "antigravity/b", fetchedAt: 0, windows: w(10_000), error: null });
		const affinity = createAffinityStore({ ttlMs: 60_000, maxEntries: 10, now: () => 0 });
		const soon = resolveRoute(parseRoute("agy/gemini-3-flash"), "openai-chat", env.repo, {
			sessionKey: null,
			affinity,
			quota,
			now: 1_000,
			accountOrder: "soonest-reset",
		});
		assert.deepEqual(soon.pool.map((c) => c.id), ["b", "a"]);
		const lru = resolveRoute(parseRoute("agy/gemini-3-flash"), "openai-chat", env.repo, {
			sessionKey: null,
			affinity,
			quota,
			now: 1_000,
			accountOrder: "least-recent",
		});
		assert.deepEqual(lru.pool.map((c) => c.id), ["a", "b"]);
	} finally {
		env.cleanup();
	}
});
