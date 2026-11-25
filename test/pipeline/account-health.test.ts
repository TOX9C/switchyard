import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute } from "../../src/domain/route.ts";
import { DirectError } from "../../src/domain/errors.ts";
import { markUnhealthy } from "../../src/accounts/health.ts";
import { connectionKey } from "../../src/storage/repo.ts";
import { resolveRoute } from "../../src/pipeline/resolve.ts";
import { createAffinityStore } from "../../src/routing/affinity.ts";
import { executeRequest } from "../../src/pipeline/execute.ts";
import { createMemorySink } from "../../src/pipeline/sink.ts";
import type { QuotaSnapshot } from "../../src/quota/types.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	chatRequestBody,
	jsonScript,
	makeDeps,
	makeRepoEnv,
	sseOkStream,
	sseScript,
	startMockUpstream,
	type MockUpstream,
	type RepoEnv,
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

function seedTwoConnections(env: RepoEnv, providerId = "nvidia") {
	addProvider(env.repo, { id: providerId, baseUrl: "http://127.0.0.1:9" });
	const a = addConnection(env.repo, { id: "a", providerId });
	const b = addConnection(env.repo, { id: "b", providerId });
	addCredential(env.repo, a, "ka", "sa");
	addCredential(env.repo, b, "kb", "sb");
	return { a, b };
}

function snap(windows: QuotaSnapshot["windows"], key = "nvidia/a"): QuotaSnapshot {
	return { connectionKey: key, fetchedAt: 1, windows, error: null };
}

function noAffinity() {
	return createAffinityStore({ ttlMs: 60_000, maxEntries: 100, now: () => 1_000 });
}

test("resolveRoute: disabled accounts leave the pool; explicit route is 503", () => {
	const env = makeRepoEnv();
	try {
		seedTwoConnections(env);
		markUnhealthy(env.repo, "nvidia/a", "sign-in renewal failed (HTTP 401)", 10);

		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo);
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["b"],
		);

		expectDirectError(
			() => resolveRoute(parseRoute("nvidia@a/m"), "openai-chat", env.repo),
			503,
			"ACCOUNT_DISABLED",
		);

		markUnhealthy(env.repo, "nvidia/b", "model listing failed (HTTP 403)", 11);
		expectDirectError(
			() => resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo),
			503,
			"ACCOUNT_DISABLED",
		);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: exhausted quota moves a connection behind healthy ones", () => {
	const env = makeRepoEnv();
	try {
		seedTwoConnections(env);
		const store = new Map<string, QuotaSnapshot>([
			[
				"nvidia/a",
				snap([
					{
						scope: "m",
						label: "m",
						fractionLeft: 0,
						resetAt: 9_999_999,
					},
				]),
			],
		]);
		const quota = { get: (k: string) => store.get(k) ?? null };
		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo, {
			sessionKey: null,
			affinity: noAffinity(),
			quota,
			now: 1_000,
		});
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["b", "a"],
		);

		// An expired reset no longer exhausts the account.
		store.set(
			"nvidia/a",
			snap([
				{ scope: "m", label: "m", fractionLeft: 0, resetAt: 500 },
			]),
		);
		const r2 = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo, {
			sessionKey: null,
			affinity: noAffinity(),
			quota,
			now: 1_000,
		});
		assert.deepEqual(
			r2.pool.map((c) => c.id).sort(),
			["a", "b"],
		);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: star-scoped exhaustion covers every model", () => {
	const env = makeRepoEnv();
	try {
		seedTwoConnections(env);
		const quota = {
			get: (k: string) =>
				k === "nvidia/a"
					? snap([{ scope: "*", label: "5-hour", fractionLeft: 0, resetAt: null }])
					: null,
		};
		const r = resolveRoute(parseRoute("nvidia/other-model"), "openai-chat", env.repo, {
			sessionKey: null,
			affinity: noAffinity(),
			quota,
			now: 1_000,
		});
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["b", "a"],
		);
	} finally {
		env.cleanup();
	}
});

test("resolveRoute: affinity-bound exhausted connection yields to a healthy one", () => {
	const env = makeRepoEnv();
	try {
		seedTwoConnections(env);
		const affinity = createAffinityStore({ ttlMs: 60_000, maxEntries: 100, now: () => 1_000 });
		affinity.bind("nvidia:sess", "a");
		const quota = {
			get: (k: string) =>
				k === "nvidia/a"
					? snap([{ scope: "m", label: "m", fractionLeft: 0, resetAt: 5_000 }])
					: null,
		};
		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo, {
			sessionKey: "sess",
			affinity,
			quota,
			now: 1_000,
		});
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["b", "a"],
		);
		// Without exhaustion the bound connection leads.
		const r2 = resolveRoute(parseRoute("nvidia/m"), "openai-chat", env.repo, {
			sessionKey: "sess",
			affinity,
			now: 1_000,
		});
		assert.equal(r2.pool[0]?.id, "a");
	} finally {
		env.cleanup();
	}
});

// ---------------------------------------------------------------------------
// Pipeline hooks
// ---------------------------------------------------------------------------

async function hookFixture(
	providerId: string,
	status: number,
	over: Partial<Parameters<typeof makeDeps>[1]> = {},
) {
	const mock: MockUpstream = await startMockUpstream();
	const env = makeRepoEnv();
	addProvider(env.repo, { id: providerId, baseUrl: mock.url });
	const conn = addConnection(env.repo, { id: "main", providerId });
	addCredential(env.repo, conn, "k1", "sec-1");
	mock.setScript("sec-1", jsonScript(status, { error: { message: "nope" } }));
	const calls = { auth: [] as string[], rate: [] as string[] };
	const depsEnv = makeDeps(env.repo, {
		onAccountAuthFailed: (p, c) => calls.auth.push(`${p}/${c}`),
		onRateLimited: (p, c) => calls.rate.push(`${p}/${c}`),
		...over,
	});
	const route = resolveRoute(
		parseRoute(`${providerId}@main/m`),
		"openai-chat",
		env.repo,
	);
	return { mock, env, depsEnv, route, calls };
}

async function runRequest(
	f: Awaited<ReturnType<typeof hookFixture>>,
) {
	const sink = createMemorySink();
	await executeRequest(
		{
			requestId: "req-hooks",
			client: "test",
			route: f.route,
			body: chatRequestBody("m"),
			stream: false,
			signal: new AbortController().signal,
			sink,
		},
		f.depsEnv.deps,
	);
	return sink;
}

test("pipeline: auth-failed fires onAccountAuthFailed only for OAuth providers", async () => {
	const oauth = await hookFixture("antigravity", 401);
	try {
		const sink = await runRequest(oauth);
		assert.deepEqual(oauth.calls.auth, ["antigravity/main"]);
		assert.deepEqual(oauth.calls.rate, []);
		// The response is the usual all-keys-failed error, unaffected by hooks.
		assert.equal(sink.status, 502);
	} finally {
		oauth.env.cleanup();
		await oauth.mock.close();
	}

	const plain = await hookFixture("nvidia", 401);
	try {
		await runRequest(plain);
		assert.deepEqual(plain.calls.auth, []);
	} finally {
		plain.env.cleanup();
		await plain.mock.close();
	}
});

test("pipeline: 429 fires onRateLimited for any provider", async () => {
	const f = await hookFixture("nvidia", 429);
	try {
		const sink = await runRequest(f);
		assert.deepEqual(f.calls.rate, ["nvidia/main"]);
		assert.deepEqual(f.calls.auth, []);
		// Single key rate-limited: the request surfaces 429.
		assert.equal(sink.status, 429);
	} finally {
		f.env.cleanup();
		await f.mock.close();
	}
});

test("pipeline: successful request fires neither hook", async () => {
	const mock = await startMockUpstream();
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, { id: "antigravity", baseUrl: mock.url });
		const conn = addConnection(env.repo, { id: "main", providerId: "antigravity" });
		addCredential(env.repo, conn, "k1", "sec-1");
		mock.setScript("sec-1", sseScript(sseOkStream("m")));
		const calls = { auth: 0, rate: 0 };
		const depsEnv = makeDeps(env.repo, {
			onAccountAuthFailed: () => calls.auth++,
			onRateLimited: () => calls.rate++,
		});
		const route = resolveRoute(
			parseRoute("antigravity@main/m"),
			"openai-chat",
			env.repo,
		);
		const sink = createMemorySink();
		await executeRequest(
			{
				requestId: "req-ok",
				client: "test",
				route,
				body: chatRequestBody("m", true),
				stream: true,
				signal: new AbortController().signal,
				sink,
			},
			depsEnv.deps,
		);
		assert.equal(sink.status, 200);
		assert.equal(calls.auth, 0);
		assert.equal(calls.rate, 0);
	} finally {
		env.cleanup();
		await mock.close();
	}
});
