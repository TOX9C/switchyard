import { test } from "node:test";
import assert from "node:assert/strict";
import { Agent, Client, getGlobalDispatcher, setGlobalDispatcher } from "undici";
import { parseRoute } from "../../src/domain/route.ts";
import { DirectError } from "../../src/domain/errors.ts";
import {
	connectionKey,
	credentialKey,
	type KeyState,
} from "../../src/storage/repo.ts";
import {
	DEFAULT_KEY_POLICY,
	type KeyPolicy,
	type UsageDelta,
} from "../../src/domain/types.ts";
import { resolveRoute, type ResolvedRoute } from "../../src/pipeline/resolve.ts";
import { executeRequest, type PipelineDeps } from "../../src/pipeline/execute.ts";
import { createMemorySink } from "../../src/pipeline/sink.ts";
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
	hangScript,
	startMockUpstream,
	type DepsEnv,
	type MockScript,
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

const GEMINI_OK = {
	candidates: [
		{
			index: 0,
			content: { role: "model", parts: [{ text: "gemini says hi" }] },
			finishReason: "STOP",
		},
	],
	usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 3 },
};

type Fixture = {
	env: RepoEnv;
	mock: MockUpstream;
	depsEnv: DepsEnv;
	route: ResolvedRoute;
	connKey: string;
};

async function fixture(
	opts: {
		providerId?: string;
		baseUrl?: string;
		connectionId?: string;
		policy?: Partial<KeyPolicy>;
		creds?: { id: string; secret: string; priority?: number; label?: string }[];
		extraConnections?: { id: string }[];
	} = {},
): Promise<Fixture> {
	const mock = await startMockUpstream();
	const env = makeRepoEnv();
	const provider = addProvider(env.repo, {
		id: opts.providerId ?? "nvidia",
		baseUrl: opts.baseUrl ?? mock.url,
	});
	const conn = addConnection(env.repo, {
		id: opts.connectionId ?? "main",
		providerId: provider.id,
		keyPolicy: { ...DEFAULT_KEY_POLICY, ...opts.policy },
	});
	for (const c of opts.creds ?? []) {
		addCredential(env.repo, conn, c.id, c.secret, {
			priority: c.priority ?? 1,
			label: c.label,
		});
	}
	for (const extra of opts.extraConnections ?? []) {
		addConnection(env.repo, { id: extra.id, providerId: provider.id });
	}
	const depsEnv = makeDeps(env.repo);
	const route = resolveRoute(
		parseRoute(`${provider.id}@${conn.id}/m`),
		"openai-chat",
		env.repo,
	);
	return { env, mock, depsEnv, route, connKey: connectionKey(provider.id, conn.id) };
}

async function cleanup(f: Fixture) {
	f.env.cleanup();
	await f.mock.close();
}

function run(
	f: Fixture,
	opts: { stream?: boolean; body?: unknown; signal?: AbortSignal; client?: string } = {},
) {
	const sink = createMemorySink();
	const controller = new AbortController();
	const signal = opts.signal ?? controller.signal;
	const p = executeRequest(
		{
			requestId: "req-1",
			client: opts.client ?? "test",
			route: f.route,
			body: opts.body ?? chatRequestBody("m", opts.stream ?? false),
			stream: opts.stream ?? false,
			signal,
			sink,
		},
		f.depsEnv.deps,
	);
	return { sink, controller, p };
}

async function waitFor(cond: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!cond()) {
		if (Date.now() > deadline) throw new Error(`waitFor timed out: ${what}`);
		await new Promise((r) => setTimeout(r, 5));
	}
}

function lastLog(f: Fixture) {
	const snap = f.depsEnv.logs.snapshot();
	return snap[snap.length - 1];
}

test("exact route only: provider b is never contacted", async () => {
	const mockA = await startMockUpstream();
	const mockB = await startMockUpstream();
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, { id: "a", baseUrl: mockA.url });
		addProvider(env.repo, { id: "b", baseUrl: mockB.url });
		const connA = addConnection(env.repo, { id: "main", providerId: "a" });
		addConnection(env.repo, { id: "main", providerId: "b" });
		addCredential(env.repo, connA, "k1", "sec-a");
		mockA.setScript("sec-a", jsonScript(500, { error: { message: "boom" } }));
		const depsEnv = makeDeps(env.repo);
		const route = resolveRoute(parseRoute("a/x"), "openai-chat", env.repo);
		const sink = createMemorySink();
		await executeRequest(
			{
				requestId: "r1",
				client: "test",
				route,
				body: chatRequestBody("x"),
				stream: false,
				signal: new AbortController().signal,
				sink,
			},
			depsEnv.deps,
		);
		assert.equal(sink.status, 502);
		assert.equal(mockB.requests.length, 0);
	} finally {
		env.cleanup();
		await mockA.close();
		await mockB.close();
	}
});

test("rotates to next key on 429 and cools the first", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1, label: "key-1" },
			{ id: "k2", secret: "sec-B", priority: 2, label: "key-2" },
		],
	});
	try {
		f.mock.setScript(
			"sec-A",
			jsonScript(429, { error: { message: "slow down" } }, { "retry-after": "30" }),
		);
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 200);
		assert.ok(sink.bodyText.includes("all good"));
		const stateA = f.env.repo.getKeyState(credentialKey(f.connKey, "k1"));
		assert.equal(stateA.cooldownUntil, f.depsEnv.clock.now + 30_000);
		const log = lastLog(f);
		assert.equal(log?.attempts, 2);
		assert.deepEqual(log?.credentialLabels, ["key-1", "key-2"]);
		assert.equal(log?.attemptDetails.length, 2);
		assert.equal(log?.status, "success");
	} finally {
		await cleanup(f);
	}
});

test("all keys cooling returns KEYS_UNAVAILABLE", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		const st = f.env.repo.getKeyState(credentialKey(f.connKey, "k1"));
		f.env.repo.putKeyState({ ...st, cooldownUntil: f.depsEnv.clock.now + 5000 });
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 503);
		assert.ok(sink.bodyText.includes("KEYS_UNAVAILABLE"));
		assert.equal(sink.headers["retry-after"], "5");
		assert.equal(f.mock.requests.length, 0);
	} finally {
		await cleanup(f);
	}
});

test("all keys fail returns ALL_KEYS_FAILED with labels", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1, label: "key-1" },
			{ id: "k2", secret: "sec-B", priority: 2, label: "key-2" },
		],
	});
	try {
		f.mock.setScript("sec-A", jsonScript(500, { error: { message: "e1" } }));
		f.mock.setScript("sec-B", jsonScript(502, { error: { message: "e2" } }));
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 502);
		assert.ok(sink.bodyText.includes("ALL_KEYS_FAILED"));
		assert.ok(sink.bodyText.includes("key-1"));
		assert.ok(sink.bodyText.includes("key-2"));
		const log = lastLog(f);
		assert.equal(log?.status, "error");
		assert.deepEqual(log?.credentialLabels, ["key-1", "key-2"]);
		assert.equal(log?.attempts, 2);
	} finally {
		await cleanup(f);
	}
});

test("400 is not retried", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		f.mock.setScript("sec-A", jsonScript(400, { error: { message: "bad request" } }));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 400);
		assert.equal(f.mock.hitCount("sec-B"), 0);
	} finally {
		await cleanup(f);
	}
});

test("retry delay waits between attempts", async () => {
	const f = await fixture({
		policy: { retryDelayMs: 2000 },
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		f.mock.setScript("sec-A", jsonScript(500, { error: { message: "e" } }));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const { sink, p } = run(f);
		await waitFor(() => f.depsEnv.clock.sleepCalls.length === 1, "sleep call");
		f.depsEnv.clock.releaseSleep();
		await p;
		assert.deepEqual(f.depsEnv.clock.sleepCalls, [2000]);
		assert.equal(sink.status, 200);
	} finally {
		await cleanup(f);
	}
});

test("abort during retry delay stops attempts", async () => {
	const f = await fixture({
		policy: { retryDelayMs: 2000 },
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		f.mock.setScript("sec-A", jsonScript(500, { error: { message: "e" } }));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const sink = createMemorySink();
		const controller = new AbortController();
		const p = executeRequest(
			{
				requestId: "r1",
				client: "test",
				route: f.route,
				body: chatRequestBody("m"),
				stream: false,
				signal: controller.signal,
				sink,
			},
			f.depsEnv.deps,
		);
		await waitFor(() => f.depsEnv.clock.sleepCalls.length === 1, "sleep call");
		controller.abort();
		await p;
		assert.equal(f.mock.hitCount("sec-B"), 0);
		assert.equal(lastLog(f)?.status, "cancelled");
		assert.equal(sink.committed, false);
	} finally {
		await cleanup(f);
	}
});

test("error before first byte retries next key", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		f.mock.setScript(
			"sec-A",
			sseScript([JSON.stringify({ error: { message: "upstream boom", type: "server_error" } })]),
		);
		f.mock.setScript("sec-B", sseScript([chatChunk("B says hi"), chatDoneChunk()]));
		const { sink, p } = run(f, { stream: true });
		await p;
		assert.equal(sink.status, 200);
		assert.ok(sink.bodyText.includes("B says hi"));
		assert.ok(!sink.bodyText.includes("upstream boom"));
	} finally {
		await cleanup(f);
	}
});

test("no retry after first byte", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		f.mock.setScript("sec-A", rawScript([`data: ${chatChunk("partial delta")}\n\n`], { destroyAfter: true }));
		f.mock.setScript("sec-B", sseScript([chatChunk("B"), chatDoneChunk()]));
		const { sink, p } = run(f, { stream: true });
		await p;
		assert.ok(sink.bodyText.includes("partial delta"));
		assert.ok(sink.bodyText.includes("UPSTREAM_STREAM_ERROR") || sink.bodyText.includes("error"));
		assert.equal(f.mock.hitCount("sec-B"), 0);
		assert.equal(lastLog(f)?.status, "error");
	} finally {
		await cleanup(f);
	}
});

test("upstream that drops after only a content-free role chunk retries next key", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		const roleOnly =
			'{"id":"chatcmpl-x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}';
		f.mock.setScript("sec-A", rawScript([`data: ${roleOnly}\n\n`], { destroyAfter: true }));
		f.mock.setScript("sec-B", sseScript([chatChunk("B recovered"), chatDoneChunk(), "[DONE]"]));
		const { sink, p } = run(f, { stream: true });
		await p;
		assert.equal(sink.status, 200);
		assert.ok(sink.bodyText.includes("B recovered"));
		assert.ok(!sink.bodyText.includes("error"));
		assert.equal(f.mock.hitCount("sec-B"), 1);
		assert.equal(lastLog(f)?.status, "success");
	} finally {
		await cleanup(f);
	}
});

test("mid-stream socket drop reports that the upstream closed the connection", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A", priority: 1 }] });
	try {
		f.mock.setScript("sec-A", rawScript([`data: ${chatChunk("partial")}\n\n`], { destroyAfter: true }));
		const { sink, p } = run(f, { stream: true });
		await p;
		assert.ok(sink.bodyText.includes("partial"));
		assert.match(sink.bodyText, /upstream closed the connection mid-stream/);
		assert.match(lastLog(f)?.error?.message ?? "", /upstream closed the connection mid-stream/);
	} finally {
		await cleanup(f);
	}
});

test("stream that ends without a terminal marker retries before commit", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		// 200 SSE stream that ends with zero events: no commit, retryable.
		f.mock.setScript("sec-A", sseScript([], { end: true }));
		f.mock.setScript("sec-B", sseScript([chatChunk("B full"), chatDoneChunk()]));
		const { sink, p } = run(f, { stream: true });
		await p;
		assert.equal(sink.status, 200);
		assert.ok(sink.bodyText.includes("B full"));
		assert.equal(f.mock.hitCount("sec-A"), 1);
		assert.equal(f.mock.hitCount("sec-B"), 1);
	} finally {
		await cleanup(f);
	}
});

test("concurrent selections see each other", async () => {
	const f = await fixture({
		policy: { strategy: "round-robin", stickyLimit: 1 },
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		f.mock.setScript("sec-A", jsonScript(200, CHAT_OK));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const r1 = run(f);
		const r2 = run(f);
		await Promise.all([r1.p, r2.p]);
		assert.equal(r1.sink.status, 200);
		assert.equal(r2.sink.status, 200);
		const secrets = f.mock.requests.slice(0, 2).map((r) => r.secret);
		assert.notEqual(secrets[0], secrets[1]);
		assert.deepEqual(new Set(secrets), new Set(["sec-A", "sec-B"]));
	} finally {
		await cleanup(f);
	}
});

test("client abort closes upstream", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		f.mock.setScript("sec-A", hangScript([`data: ${chatChunk("partial")}\n\n`]));
		const sink = createMemorySink();
		const controller = new AbortController();
		const before = f.mock.closedSocketCount();
		const p = executeRequest(
			{
				requestId: "r1",
				client: "test",
				route: f.route,
				body: chatRequestBody("m", true),
				stream: true,
				signal: controller.signal,
				sink,
			},
			f.depsEnv.deps,
		);
		await waitFor(() => sink.committed, "stream commit");
		controller.abort();
		await p;
		await waitFor(
			() => f.mock.closedSocketCount() > before,
			"upstream socket close",
			1000,
		);
		assert.equal(lastLog(f)?.status, "cancelled");
	} finally {
		await cleanup(f);
	}
});

test("multiple connections resolve to a pool before any upstream call", async () => {
	const f = await fixture({
		extraConnections: [{ id: "second" }],
		creds: [{ id: "k1", secret: "sec-A" }],
	});
	try {
		const r = resolveRoute(parseRoute("nvidia/m"), "openai-chat", f.env.repo);
		assert.deepEqual(
			r.pool.map((c) => c.id),
			["main", "second"],
		);
		assert.equal(f.mock.requests.length, 0);
	} finally {
		await cleanup(f);
	}
});

test("unknown model passes through with provider default protocol", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		f.mock.setScript("sec-A", jsonScript(200, CHAT_OK));
		const sink = createMemorySink();
		const route = resolveRoute(parseRoute("nvidia/never-heard-of-this"), "openai-chat", f.env.repo);
		await executeRequest(
			{
				requestId: "r1",
				client: "test",
				route,
				body: chatRequestBody("never-heard-of-this"),
				stream: false,
				signal: new AbortController().signal,
				sink,
			},
			f.depsEnv.deps,
		);
		assert.equal(sink.status, 200);
		assert.equal(f.mock.requests[0]?.url, "/chat/completions");
		assert.ok(f.mock.requests[0]?.body.includes("never-heard-of-this"));
	} finally {
		await cleanup(f);
	}
});

test("model record overrides protocol and base URL", async () => {
	const mock2 = await startMockUpstream();
	const env = makeRepoEnv();
	try {
		addProvider(env.repo, { id: "opencode", baseUrl: "http://127.0.0.1:1" });
		const conn = addConnection(env.repo, { id: "main", providerId: "opencode" });
		addCredential(env.repo, conn, "k1", "sec-G");
		env.repo.upsertModel({
			providerId: "opencode",
			connectionId: connectionKey("opencode", "main"),
			model: "gemini-4-argon",
			upstreamProtocol: "gemini",
			upstreamBaseUrl: mock2.url,
			source: "manual",
			enabled: true,
		});
		mock2.setScript("sec-G", jsonScript(200, GEMINI_OK));
		const depsEnv = makeDeps(env.repo);
		const route = resolveRoute(parseRoute("opencode/gemini-4-argon"), "openai-chat", env.repo);
		assert.equal(route.upstreamProtocol, "gemini");
		assert.equal(route.upstreamBaseUrl, mock2.url);
		const sink = createMemorySink();
		await executeRequest(
			{
				requestId: "r1",
				client: "test",
				route,
				body: chatRequestBody("gemini-4-argon"),
				stream: false,
				signal: new AbortController().signal,
				sink,
			},
			depsEnv.deps,
		);
		assert.equal(sink.status, 200);
		assert.ok(sink.bodyText.includes("gemini says hi"));
		assert.equal(mock2.requests.length, 1);
		assert.ok(mock2.requests[0]?.url.includes("/models/gemini-4-argon:generateContent"));
		assert.ok(mock2.requests[0]?.body.includes('"contents"'));
	} finally {
		env.cleanup();
		await mock2.close();
	}
});

test("error messages are sanitized", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		f.mock.setScript(
			"sec-A",
			jsonScript(400, { error: { message: "auth failed Bearer sk-live-xyz123456" } }),
		);
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 400);
		assert.ok(!sink.bodyText.includes("sk-live-xyz123456"));
		assert.ok(!sink.bodyText.includes("Bearer sk-live"));
		const logText = JSON.stringify(lastLog(f));
		assert.ok(!logText.includes("sk-live-xyz123456"));
		assert.ok(sink.bodyText.includes("[redacted]"));
	} finally {
		await cleanup(f);
	}
});

// ---------------------------------------------------------------------------
// Fix round 1 regressions (review findings 1-5).
// ---------------------------------------------------------------------------

// A credential shape that matches none of the prefix regexes in sanitize.ts.
const ODD_SECRET = "custom-secret-9f8e7d6c5b4a";

test("unrecognized credential shape is redacted from upstream error bodies", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: ODD_SECRET }] });
	try {
		f.mock.setScript(
			ODD_SECRET,
			jsonScript(400, { error: { message: `key ${ODD_SECRET} was rejected` } }),
		);
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 400);
		assert.ok(!sink.bodyText.includes(ODD_SECRET), "client body must not echo the credential");
		const logText = JSON.stringify(lastLog(f));
		assert.ok(!logText.includes(ODD_SECRET), "log must not echo the credential");
	} finally {
		await cleanup(f);
	}
});

test("unrecognized credential shape is redacted from stream error events", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: ODD_SECRET }] });
	try {
		f.mock.setScript(
			ODD_SECRET,
			sseScript([
				chatChunk("partial"),
				JSON.stringify({ error: { message: `denied: ${ODD_SECRET}` } }),
			]),
		);
		const { sink, p } = run(f, { stream: true });
		await p;
		assert.ok(sink.bodyText.includes("partial"));
		assert.ok(!sink.bodyText.includes(ODD_SECRET), "client stream must not echo the credential");
		const logText = JSON.stringify(lastLog(f));
		assert.ok(!logText.includes(ODD_SECRET), "log must not echo the credential");
		assert.equal(lastLog(f)?.status, "error");
	} finally {
		await cleanup(f);
	}
});

// Sends `partial` then closes the connection before the declared
// content-length is satisfied, so the client-side body read fails.
function truncatedBodyScript(status: number, partial: string): MockScript {
	return (_req, res) => {
		res.writeHead(status, {
			"content-type": "application/json",
			"content-length": String(Buffer.byteLength(partial) + 512),
		});
		res.write(partial, () => {
			res.socket?.end();
		});
	};
}

test("truncated retryable error body still retries the next key", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1 },
			{ id: "k2", secret: "sec-B", priority: 2 },
		],
	});
	try {
		f.mock.setScript("sec-A", truncatedBodyScript(500, '{"error":{"message":"cut-off'));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 200);
		assert.ok(sink.bodyText.includes("all good"));
		assert.equal(f.mock.hitCount("sec-A"), 1);
		assert.equal(f.mock.hitCount("sec-B"), 1);
		assert.equal(lastLog(f)?.status, "success");
	} finally {
		await cleanup(f);
	}
});

test("truncated non-retryable error body returns a generic client error", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		f.mock.setScript("sec-A", truncatedBodyScript(400, '{"error":{"message":"partial-marker-123'));
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 400);
		assert.ok(!sink.bodyText.includes("partial-marker-123"));
		assert.equal(lastLog(f)?.status, "error");
	} finally {
		await cleanup(f);
	}
});

test("abort during a stalled error-body read stays a cancellation", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		// 500 headers + partial body, then the socket is held open so the
		// error-body read never completes on its own.
		f.mock.setScript("sec-A", (_req, res) => {
			res.writeHead(500, { "content-type": "application/json" });
			res.write('{"error":');
		});
		const sink = createMemorySink();
		const controller = new AbortController();
		const p = executeRequest(
			{
				requestId: "r1",
				client: "test",
				route: f.route,
				body: chatRequestBody("m"),
				stream: false,
				signal: controller.signal,
				sink,
			},
			f.depsEnv.deps,
		);
		await waitFor(() => f.mock.requests.length === 1, "upstream hit");
		controller.abort();
		await p;
		assert.equal(lastLog(f)?.status, "cancelled");
		assert.equal(sink.committed, false);
	} finally {
		await cleanup(f);
	}
});

test("direct upstream requests do not use the global dispatcher", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	const original = getGlobalDispatcher();
	// A global dispatcher that cannot reach the upstream: any request that
	// falls back to it fails, so a 200 proves the direct dispatcher is used.
	const poisoned = new Agent({
		factory: () => new Client("http://127.0.0.1:9"),
	});
	setGlobalDispatcher(poisoned);
	try {
		f.mock.setScript("sec-A", jsonScript(200, CHAT_OK));
		const { sink, p } = run(f);
		await p;
		assert.equal(sink.status, 200);
		assert.ok(sink.bodyText.includes("all good"));
	} finally {
		setGlobalDispatcher(original);
		await poisoned.close();
		await cleanup(f);
	}
});

test("stream stops reading upstream after [DONE] even if the socket stays open", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		f.mock.setScript(
			"sec-A",
			hangScript([
				`data: ${chatChunk("hi there")}\n\n`,
				`data: ${chatDoneChunk()}\n\n`,
				"data: [DONE]\n\n",
			]),
		);
		const before = f.mock.closedSocketCount();
		const { sink, p } = run(f, { stream: true });
		await Promise.race([
			p,
			new Promise((_, reject) =>
				setTimeout(() => reject(new Error("pipeline hung after [DONE]")), 2000),
			),
		]);
		assert.equal(sink.status, 200);
		assert.ok(sink.bodyText.includes("hi there"));
		assert.ok(sink.bodyText.includes("[DONE]"));
		assert.equal(lastLog(f)?.status, "success");
		await waitFor(
			() => f.mock.closedSocketCount() > before,
			"upstream socket close",
			1000,
		);
	} finally {
		await cleanup(f);
	}
});

test("usage is reported through the deps.usage callback", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		f.mock.setScript("sec-A", jsonScript(200, CHAT_OK));
		const calls: { d: UsageDelta; failed: boolean }[] = [];
		const deps = Object.assign({}, f.depsEnv.deps, {
			usage: (d: UsageDelta, failed: boolean) => {
				calls.push({ d, failed });
			},
		});
		const sink = createMemorySink();
		await executeRequest(
			{
				requestId: "r1",
				client: "test",
				route: f.route,
				body: chatRequestBody("m"),
				stream: false,
				signal: new AbortController().signal,
				sink,
			},
			deps,
		);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.failed, false);
		assert.equal(calls[0]?.d.model, "m");
		assert.equal(calls[0]?.d.inputTokens, 3);
		assert.equal(calls[0]?.d.outputTokens, 2);

		// A failed request reports failed=true with null token counts.
		const st = f.env.repo.getKeyState(credentialKey(f.connKey, "k1"));
		f.env.repo.putKeyState({ ...st, cooldownUntil: f.depsEnv.clock.now + 60_000 });
		const sink2 = createMemorySink();
		await executeRequest(
			{
				requestId: "r2",
				client: "test",
				route: f.route,
				body: chatRequestBody("m"),
				stream: false,
				signal: new AbortController().signal,
				sink: sink2,
			},
			deps,
		);
		assert.equal(sink2.status, 503);
		assert.equal(calls.length, 2);
		assert.equal(calls[1]?.failed, true);
		assert.equal(calls[1]?.d.inputTokens, null);
	} finally {
		await cleanup(f);
	}
});

test("403 on the only key keeps it usable and reports the provider reason", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A", priority: 1, label: "only" }] });
	try {
		f.mock.setScript("sec-A", jsonScript(403, { error: { message: "model beam-free needs a paid plan" } }));
		for (let i = 0; i < 3; i++) {
			const { sink, p } = run(f);
			await p;
			assert.equal(sink.status, 502);
			assert.ok(sink.bodyText.includes("needs a paid plan"), sink.bodyText);
		}
		assert.equal(f.mock.hitCount("sec-A"), 3);
		const logs = f.depsEnv.logs.snapshot();
		assert.equal(logs.length, 3);
		assert.ok(logs.every((l) => l.attemptDetails[0]?.outcome === "forbidden"));
		assert.equal(f.env.repo.getKeyState(credentialKey(f.connKey, "k1")).status, "active");
	} finally {
		await cleanup(f);
	}
});

const USAGE_ONLY = `{"id":"chatcmpl-x","object":"chat.completion.chunk","choices":[],"usage":{"prompt_tokens":7,"completion_tokens":11}}`;

test("streamed chat requests ask the upstream for usage; the usage-only chunk is hidden unless the client asked", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A", priority: 1 }] });
	try {
		const events = [chatChunk("Hi"), `{"id":"chatcmpl-x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`, USAGE_ONLY, "[DONE]"];
		f.mock.setScript("sec-A", sseScript(events));
		const plain = run(f, { stream: true });
		await plain.p;
		const sent = JSON.parse(f.mock.requests[0]!.body) as { stream_options?: { include_usage?: boolean } };
		assert.equal(sent.stream_options?.include_usage, true);
		assert.ok(plain.sink.bodyText.includes("Hi"));
		assert.ok(!plain.sink.bodyText.includes('"choices":[]'), "usage-only chunk hidden");

		const asked = run(f, {
			stream: true,
			body: { model: "m", stream: true, stream_options: { include_usage: true }, messages: [{ role: "user", content: "x" }] },
		});
		await asked.p;
		assert.ok(asked.sink.bodyText.includes('"choices":[]'), "usage-only chunk kept when requested");
	} finally {
		await cleanup(f);
	}
});

test("usage from the usage-only chunk is recorded", async () => {
	const deltas: UsageDelta[] = [];
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A", priority: 1 }] });
	try {
		f.depsEnv.deps.usage = (d) => deltas.push(d);
		f.mock.setScript("sec-A", sseScript([chatChunk("Hi"), `{"id":"chatcmpl-x","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}`, USAGE_ONLY, "[DONE]"]));
		const r = run(f, { stream: true });
		await r.p;
		assert.equal(deltas[0]?.inputTokens, 7);
		assert.equal(deltas[0]?.outputTokens, 11);
	} finally {
		await cleanup(f);
	}
});
