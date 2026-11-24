import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute } from "../../src/domain/route.ts";
import { DirectError } from "../../src/domain/errors.ts";
import type { ChatRequest } from "../../src/protocols/index.ts";
import { connectionKey, credentialKey } from "../../src/storage/repo.ts";
import { resolveRoute, type ResolvedRoute } from "../../src/pipeline/resolve.ts";
import { executeRequest } from "../../src/pipeline/execute.ts";
import { createMemorySink } from "../../src/pipeline/sink.ts";
import { sessionKey } from "../../src/routing/session.ts";
import {
	AFFINITY_TTL_MS,
	createAffinityStore,
	type AffinityStore,
} from "../../src/routing/affinity.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	chatChunk,
	chatDoneChunk,
	chatRequestBody,
	jsonScript,
	makeDeps,
	makeRepoEnv,
	rawScript,
	sseScript,
	startMockUpstream,
	type DepsEnv,
	type MockUpstream,
	type RepoEnv,
} from "./helpers.ts";

const CHAT_OK = {
	id: "chatcmpl-1",
	object: "chat.completion",
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "all good" },
			finish_reason: "stop",
		},
	],
	usage: { prompt_tokens: 3, completion_tokens: 2 },
};

type PoolFixture = {
	env: RepoEnv;
	mock: MockUpstream;
	depsEnv: DepsEnv;
	affinity: AffinityStore;
};

async function poolFixture(): Promise<PoolFixture> {
	const mock = await startMockUpstream();
	const env = makeRepoEnv();
	addProvider(env.repo, { id: "nvidia", baseUrl: mock.url });
	const connA = addConnection(env.repo, { id: "a", providerId: "nvidia" });
	const connB = addConnection(env.repo, { id: "b", providerId: "nvidia" });
	addCredential(env.repo, connA, "ka", "sec-A", { label: "key-a" });
	addCredential(env.repo, connB, "kb", "sec-B", { label: "key-b" });
	const depsEnv = makeDeps(env.repo);
	const affinity = createAffinityStore({
		ttlMs: AFFINITY_TTL_MS,
		maxEntries: 10_000,
		now: () => depsEnv.clock.now,
	});
	depsEnv.deps.affinity = affinity;
	return { env, mock, depsEnv, affinity };
}

async function cleanup(f: PoolFixture) {
	f.env.cleanup();
	await f.mock.close();
}

function resolveFor(
	f: PoolFixture,
	body: unknown,
	headers: Record<string, string> = {},
): ResolvedRoute {
	const sk = sessionKey(headers, body as ChatRequest);
	return resolveRoute(parseRoute("nvidia/m"), "openai-chat", f.env.repo, {
		sessionKey: sk,
		affinity: f.affinity,
	});
}

function runRoute(
	f: PoolFixture,
	route: ResolvedRoute,
	opts: { body?: unknown; stream?: boolean } = {},
) {
	const sink = createMemorySink();
	const body = opts.body ?? chatRequestBody("m", opts.stream ?? false);
	const p = executeRequest(
		{
			requestId: `req-${Math.random()}`,
			client: "test",
			route,
			body,
			stream: opts.stream ?? false,
			signal: new AbortController().signal,
			sink,
		},
		f.depsEnv.deps,
	);
	return { sink, p };
}

function convBody(firstUser: string, turn = 1): unknown {
	const messages: Record<string, unknown>[] = [{ role: "user", content: firstUser }];
	for (let i = 1; i < turn; i++) {
		messages.push({ role: "assistant", content: `answer ${i}` });
		messages.push({ role: "user", content: `follow up ${i}` });
	}
	return { model: "m", stream: false, messages };
}

test("pool: conversations spread across accounts and stick for 5 minutes", async () => {
	const f = await poolFixture();
	try {
		f.mock.setScript("sec-A", jsonScript(200, CHAT_OK));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));

		// Conversation one: first turn lands on account a (never-used tie -> id order).
		const r1 = runRoute(f, resolveFor(f, convBody("conv-one question")));
		await r1.p;
		assert.equal(r1.sink.status, 200);
		assert.equal(f.mock.hitCount("sec-A"), 1);
		assert.equal(f.mock.hitCount("sec-B"), 0);

		// Conversation two has a different fingerprint -> least-recently-used b.
		const r2 = runRoute(f, resolveFor(f, convBody("conv-two question")));
		await r2.p;
		assert.equal(r2.sink.status, 200);
		assert.equal(f.mock.hitCount("sec-A"), 1);
		assert.equal(f.mock.hitCount("sec-B"), 1);

		// Second turn of conversation one returns to account a via affinity.
		const r3 = runRoute(f, resolveFor(f, convBody("conv-one question", 2)));
		await r3.p;
		assert.equal(r3.sink.status, 200);
		assert.equal(f.mock.hitCount("sec-A"), 2);
		assert.equal(f.mock.hitCount("sec-B"), 1);
	} finally {
		await cleanup(f);
	}
});

test("pool: binding expires after the affinity ttl", async () => {
	const f = await poolFixture();
	try {
		f.mock.setScript("sec-A", jsonScript(200, CHAT_OK));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const headers = { "x-session-id": "conv" };

		const r1 = runRoute(f, resolveFor(f, convBody("hi"), headers));
		await r1.p;
		assert.equal(f.mock.hitCount("sec-A"), 1);

		// Past the 5 minute window the binding is gone; b is least-recently-used.
		f.depsEnv.clock.now += AFFINITY_TTL_MS + 1;
		const r2 = runRoute(f, resolveFor(f, convBody("hi again"), headers));
		await r2.p;
		assert.equal(r2.sink.status, 200);
		assert.equal(f.mock.hitCount("sec-B"), 1);
	} finally {
		await cleanup(f);
	}
});

test("pool: 429 on the bound account fails over and rebinds affinity", async () => {
	const f = await poolFixture();
	try {
		f.mock.setScript("sec-A", jsonScript(200, CHAT_OK));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const headers = { "x-session-id": "conv" };
		const body = convBody("hi");

		const r1 = runRoute(f, resolveFor(f, body, headers));
		await r1.p;
		assert.equal(f.mock.hitCount("sec-A"), 1);

		// Bound account now rate-limits before any byte is written.
		f.mock.setScript(
			"sec-A",
			jsonScript(429, { error: { message: "slow down" } }, { "retry-after": "30" }),
		);
		const r2 = runRoute(f, resolveFor(f, body, headers));
		await r2.p;
		assert.equal(r2.sink.status, 200);
		assert.equal(f.mock.hitCount("sec-A"), 2);
		assert.equal(f.mock.hitCount("sec-B"), 1);
		// The 429 key got its cooldown.
		const stateA = f.env.repo.getKeyState(credentialKey(connectionKey("nvidia", "a"), "ka"));
		assert.equal(stateA.cooldownUntil, f.depsEnv.clock.now + 30_000);

		// Affinity now points at b: the next turn does not touch a again.
		const r3 = runRoute(f, resolveFor(f, body, headers));
		await r3.p;
		assert.equal(r3.sink.status, 200);
		assert.equal(f.mock.hitCount("sec-A"), 2);
		assert.equal(f.mock.hitCount("sec-B"), 2);
	} finally {
		await cleanup(f);
	}
});

test("pool: failure after the first streamed byte never tries another account", async () => {
	const f = await poolFixture();
	try {
		f.mock.setScript(
			"sec-A",
			rawScript([`data: ${chatChunk("partial delta")}\n\n`], { destroyAfter: true }),
		);
		f.mock.setScript("sec-B", sseScript([chatChunk("B"), chatDoneChunk()]));
		const headers = { "x-session-id": "conv" };
		const body = chatRequestBody("m", true);
		const { sink, p } = runRoute(f, resolveFor(f, body, headers), {
			body,
			stream: true,
		});
		await p;
		assert.ok(sink.bodyText.includes("partial delta"));
		assert.equal(f.mock.hitCount("sec-B"), 0);
	} finally {
		await cleanup(f);
	}
});

test("pool: all accounts failing produces one provider-level error", async () => {
	const f = await poolFixture();
	try {
		f.mock.setScript("sec-A", jsonScript(500, { error: { message: "e1" } }));
		f.mock.setScript("sec-B", jsonScript(502, { error: { message: "e2" } }));
		const headers = { "x-session-id": "conv" };
		const { sink, p } = runRoute(f, resolveFor(f, convBody("hi"), headers));
		await p;
		assert.equal(sink.status, 502);
		assert.ok(sink.bodyText.includes("ALL_KEYS_FAILED"), sink.bodyText);
		assert.ok(sink.bodyText.includes("nvidia"), sink.bodyText);
		assert.ok(sink.bodyText.includes("accounts were tried"), sink.bodyText);
		assert.ok(sink.bodyText.includes("key-a"), sink.bodyText);
		assert.ok(sink.bodyText.includes("key-b"), sink.bodyText);
		const snap = f.depsEnv.logs.snapshot();
		const log = snap[snap.length - 1];
		assert.equal(log?.attempts, 2);
		assert.deepEqual(
			log?.attemptDetails.map((a) => a.connectionId),
			["a", "b"],
		);
	} finally {
		await cleanup(f);
	}
});

test("pool: explicit @connection never touches other accounts", async () => {
	const f = await poolFixture();
	try {
		f.mock.setScript(
			"sec-A",
			jsonScript(429, { error: { message: "limited" } }, { "retry-after": "30" }),
		);
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const route = resolveRoute(parseRoute("nvidia@a/m"), "openai-chat", f.env.repo);
		assert.deepEqual(
			route.pool.map((c) => c.id),
			["a"],
		);
		const { sink, p } = runRoute(f, route);
		await p;
		assert.equal(sink.status, 429);
		assert.ok(sink.bodyText.includes("ALL_KEYS_FAILED"), sink.bodyText);
		assert.equal(f.mock.hitCount("sec-A"), 1);
		assert.equal(f.mock.hitCount("sec-B"), 0);
	} finally {
		await cleanup(f);
	}
});

test("pool: an account whose sign-in renewal fails hands over to the next account", async () => {
	const f = await poolFixture();
	try {
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const orig = f.depsEnv.deps.adapters;
		f.depsEnv.deps.adapters = {
			...orig,
			forProvider: (p) => {
				const base = orig.forProvider(p);
				return {
					...base,
					prepareRequest: async (a) => {
						if (a.credential.connectionId === connectionKey("nvidia", "a")) {
							throw new DirectError(502, "UPSTREAM_ERROR", "a: token refresh failed (HTTP 401)", {
								upstreamStatus: 401,
							});
						}
						return base.prepareRequest(a);
					},
				};
			},
		};
		const r = runRoute(f, resolveFor(f, convBody("hi"), { "x-session-id": "s" }));
		await r.p;
		assert.equal(r.sink.status, 200);
		assert.equal(f.mock.hitCount("sec-B"), 1);
		const stateA = f.env.repo.getKeyState(credentialKey(connectionKey("nvidia", "a"), "ka"));
		assert.equal(stateA.consecutiveFailures, 1);
		assert.equal(stateA.status === "invalid", false);
	} finally {
		await cleanup(f);
	}
});

test("pool: a sign-in renewal server error does not count against the account", async () => {
	const f = await poolFixture();
	try {
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const orig = f.depsEnv.deps.adapters;
		f.depsEnv.deps.adapters = {
			...orig,
			forProvider: (p) => {
				const base = orig.forProvider(p);
				return {
					...base,
					prepareRequest: async (a) => {
						if (a.credential.connectionId === connectionKey("nvidia", "a")) {
							throw new DirectError(502, "UPSTREAM_ERROR", "a: token refresh failed (HTTP 503)", {
								upstreamStatus: 503,
							});
						}
						return base.prepareRequest(a);
					},
				};
			},
		};
		const r = runRoute(f, resolveFor(f, convBody("hi"), { "x-session-id": "s" }));
		await r.p;
		assert.equal(r.sink.status, 200);
		const lastLog = f.depsEnv.deps.logs.snapshot().at(-1)!;
		assert.equal(lastLog.attemptDetails[0]?.outcome, "server-error");
	} finally {
		await cleanup(f);
	}
});
