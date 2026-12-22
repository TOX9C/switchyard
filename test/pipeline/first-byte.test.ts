import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import type { UpstreamResponse } from "../../src/providers/types.ts";
import { loadAccountState, upsertAccount } from "../../src/storage/accounts.ts";
import { modelId } from "../../src/domain/ids.ts";
import { readCall } from "../../src/logs/rows.ts";
import { credentialFor } from "../../src/credentials/store.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { directFetch } from "../../src/net/egress.ts";
import { firstByteTimeoutMs } from "../../src/pipeline/deps.ts";
import { providerId } from "../../src/domain/ids.ts";
import {
	addAccount,
	chatBody,
	chatCompletion,
	collectSink,
	input,
	jsonUpstream,
	makeHarness,
	openAIChunk,
	SSE_DONE,
	stubExecutor,
	sseUpstream,
} from "./helpers.ts";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

// An upstream that accepts the call but never answers until aborted, like
// the NVIDIA NIM connections that produced the live hang.
function hang(signal: AbortSignal): Promise<UpstreamResponse> {
	return new Promise<UpstreamResponse>((_resolve, reject) => {
		signal.addEventListener(
			"abort",
			() => reject(new Error("The operation was aborted")),
			{ once: true },
		);
	});
}

function lastCall(db: import("node:sqlite").DatabaseSync) {
	const row = db.prepare("SELECT id FROM calls ORDER BY started_at DESC LIMIT 1").get() as
		| { id: string }
		| undefined;
	return row === undefined ? null : readCall(db, row.id);
}

test("stream sends keep-alive comments while execute is pending", async (t) => {
	const executor = stubExecutor("nvidia", ({ signal }) => hang(signal));
	const h = makeHarness(t, [executor]);
	h.deps.keepAliveMs = 20;
	h.deps.firstByteTimeoutMs = 60_000;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const sink = collectSink();
	const controller = new AbortController();

	const pending = h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true }), {}, controller.signal),
		sink,
	);
	await sleep(90);
	assert.ok(sink.keepAlives >= 2, `expected keep-alives while execute pending, got ${sink.keepAlives}`);
	assert.equal(sink.committed, true);
	assert.equal(sink.events.length, 0, "keep-alives are comments, not client events");

	controller.abort();
	const res = await pending;
	assert.equal(res.kind, "done");
	const call = lastCall(h.db);
	assert.equal(call?.state, "cancelled");
});

test("first-byte timeout records the attempt, benches the model and retries the next account", async (t) => {
	const executor = stubExecutor("nvidia", ({ account, signal }) => {
		if (account.id === "acct-a") return hang(signal);
		return sseUpstream(`${openAIChunk("from b")}${SSE_DONE}`);
	});
	const h = makeHarness(t, [executor]);
	h.deps.firstByteTimeoutMs = 50;
	h.deps.keepAliveMs = 60_000;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 2);
	assert.equal(executor.calls[0]!.account.id, "acct-a");
	assert.equal(executor.calls[1]!.account.id, "acct-b");
	assert.ok(sink.events.some((e) => e.data.includes("from b")));

	const stateA = loadAccountState(h.db, "acct-a");
	const modelState = stateA.models.get(modelId("test-model"));
	assert.equal(modelState?.reason, "transient");
	assert.ok((modelState?.retryAfter ?? 0) > Date.now() - 1000);

	const call = lastCall(h.db);
	assert.equal(call?.state, "done");
	assert.equal(call?.attempts.length, 2);
	const failed = call?.attempts[0];
	assert.equal(failed?.accountId, "acct-a");
	assert.equal(failed?.failure, "network");
	assert.match(failed?.errorSummary ?? "", /no response within/);
});

test("all accounts timing out after keep-alive commit ends the stream with an error event", async (t) => {
	const executor = stubExecutor("nvidia", ({ signal }) => hang(signal));
	const h = makeHarness(t, [executor]);
	h.deps.keepAliveMs = 20;
	h.deps.firstByteTimeoutMs = 55;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 2);
	assert.ok(sink.keepAlives >= 1);
	const last = sink.events[sink.events.length - 1]!;
	assert.ok(last.data.includes('"error"'), `expected terminal error event, got ${last.data}`);
	const call = lastCall(h.db);
	assert.equal(call?.state, "failed");
	assert.equal(call?.failure, "network");
});

test("client abort during the upstream wait aborts the attempt signal", async (t) => {
	let upstreamSignal: AbortSignal | null = null;
	const executor = stubExecutor("nvidia", (args) => {
		upstreamSignal = args.signal;
		return hang(args.signal);
	});
	const h = makeHarness(t, [executor]);
	h.deps.firstByteTimeoutMs = 60_000;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const controller = new AbortController();
	const sink = collectSink();

	const pending = h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true }), {}, controller.signal),
		sink,
	);
	await sleep(30);
	controller.abort();
	const res = await pending;
	assert.equal(res.kind, "done");
	assert.equal((upstreamSignal as AbortSignal | null)?.aborted, true);
	const call = lastCall(h.db);
	assert.equal(call?.state, "cancelled");
});

test("non-stream first-byte timeout retries the next account", async (t) => {
	const executor = stubExecutor("nvidia", ({ account, signal }) => {
		if (account.id === "acct-a") return hang(signal);
		return jsonUpstream(chatCompletion("from b"));
	});
	const h = makeHarness(t, [executor]);
	h.deps.firstByteTimeoutMs = 50;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(executor.calls.length, 2);
	assert.equal(executor.calls[1]!.account.id, "acct-b");

	const call = lastCall(h.db);
	assert.equal(call?.state, "done");
	assert.equal(call?.attempts[0]?.errorSummary !== null, true);
	assert.match(call?.attempts[0]?.errorSummary ?? "", /no response within/);
});

test("a first-byte deadline during shared refresh leaves the model eligible and releases its slot", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const executor = stubExecutor("claude-code", () => jsonUpstream(chatCompletion()));
	executor.execute = async (_call, ctx) => {
		await ctx.credential();
		return jsonUpstream(chatCompletion());
	};
	const h = makeHarness(t, [executor]);
	h.deps.firstByteTimeoutMs = 50;
	putSetting(h.db, "routing.maxConcurrent.claude-code", 1);
	const account = addAccount(h.db, h.secrets, { id: "acct-a", provider: "claude-code" });
	upsertAccount(h.db, { ...account, secret: h.secrets.seal(JSON.stringify({
		kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: 1, meta: {},
	})) });
	const refresh = Promise.withResolvers<Response>();
	h.deps.oauthFetch = () => refresh.promise;
	const survivingWait = credentialFor({ db: h.db, secrets: h.secrets, fetch: h.deps.oauthFetch }, account)();
	const requestInput = input("openai-chat", chatBody("claude-code/test-model"));
	try {
		const pending = h.pipeline.handleJson(requestInput);
		t.mock.timers.tick(50);
		const result = await pending;
		assert.equal(result.kind, "json");
		assert.match(lastCall(h.db)?.attempts[0]?.errorSummary ?? "", /no response within/);
		assert.equal(lastCall(h.db)?.attempts[0]?.benched, null);
		assert.equal(loadAccountState(h.db, account.id).models.has(modelId("test-model")), false);
	} finally {
		refresh.resolve(Response.json({ access_token: "new", expires_in: 3600 }));
		await survivingWait;
	}
	const next = await h.pipeline.handleJson(requestInput);
	assert.equal(next.kind === "json" && next.status, 200);
});

test("an expired shared refresh does not bench the inference model", async (t) => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const executor = stubExecutor("claude-code", () => jsonUpstream(chatCompletion()));
	executor.execute = async (_call, ctx) => {
		await ctx.credential();
		return jsonUpstream(chatCompletion());
	};
	const h = makeHarness(t, [executor]);
	h.deps.firstByteTimeoutMs = 60_000;
	const account = addAccount(h.db, h.secrets, { id: "acct-a", provider: "claude-code" });
	upsertAccount(h.db, { ...account, secret: h.secrets.seal(JSON.stringify({
		kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: 1, meta: {},
	})) });
	h.deps.oauthFetch = () => new Promise<Response>(() => {});
	const pending = h.pipeline.handleJson(input("openai-chat", chatBody("claude-code/test-model")));
	t.mock.timers.tick(30_000);
	const result = await pending;
	assert.equal(result.kind === "json" && result.status, 502);
	assert.match(lastCall(h.db)?.attempts[0]?.errorSummary ?? "", /credential update timed out/i);
	assert.equal(lastCall(h.db)?.attempts[0]?.benched, null);
});

test("a current invalid_grant still benches the OAuth account", async (t) => {
	const executor = stubExecutor("claude-code", () => jsonUpstream(chatCompletion()));
	executor.execute = async (_call, ctx) => {
		await ctx.credential();
		return jsonUpstream(chatCompletion());
	};
	const h = makeHarness(t, [executor]);
	const account = addAccount(h.db, h.secrets, { id: "acct-a", provider: "claude-code" });
	upsertAccount(h.db, { ...account, secret: h.secrets.seal(JSON.stringify({
		kind: "oauth", accessToken: "old", refreshToken: "ref", expiresAt: 1, meta: {},
	})) });
	h.deps.oauthFetch = async () => Response.json({ error: "invalid_grant" }, { status: 400 });
	await h.pipeline.handleJson(input("openai-chat", chatBody("claude-code/test-model")));
	assert.equal(loadAccountState(h.db, account.id).accountReason, "unauthorized");
});

test("non-stream generation with progress outlives both the first-byte and idle budgets", async (t) => {
	const executor = stubExecutor("nvidia", async () => {
		const text = JSON.stringify(chatCompletion("slow but fine"));
		const body = new ReadableStream<Uint8Array>({
			async start(controller) {
				// Exercise actual timer refresh across multiple body reads.
				for (const piece of [text.slice(0, 10), text.slice(10, 25), text.slice(25)]) {
					await sleep(65);
					controller.enqueue(Buffer.from(piece));
				}
				controller.close();
			},
		});
		return { status: 200, headers: new Headers({ "content-type": "application/json" }), body };
	});
	const h = makeHarness(t, [executor]);
	h.deps.firstByteTimeoutMs = 50;
	h.deps.streamIdleTimeoutMs = 150;
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });

	const res = await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model")));
	assert.equal(res.kind, "json");
	if (res.kind !== "json") return;
	assert.equal(res.status, 200);
	assert.equal(executor.calls.length, 1);
});

for (const media of [false, true]) {
	test(`post-header ${media ? "media" : "JSON"} body stall cancels the request and retries`, { timeout: 4_000 }, async (t) => {
		const firstClosed = Promise.withResolvers<void>();
		const audio = Buffer.from([0, 255, 128, 65]);
		const contentType = media ? "audio/L16" : "application/json";
		const upstream = createServer((req, res) => {
			res.writeHead(200, { "content-type": contentType });
			if (req.url === "/acct-a") {
				res.once("close", () => firstClosed.resolve());
				res.write(media ? audio.subarray(0, 2) : '{"choices":');
			} else res.end(media ? audio : JSON.stringify(chatCompletion("recovered")));
		});
		upstream.listen(0, "127.0.0.1");
		await once(upstream, "listening");
		t.after(() => { upstream.closeAllConnections(); upstream.close(); });
		const address = upstream.address();
		assert.ok(address && typeof address !== "string");
		const executor = stubExecutor("nvidia", ({ account, signal }) => directFetch(
			`http://127.0.0.1:${address.port}/${account.id}`, { method: "GET", headers: {}, signal },
		));
		const h = makeHarness(t, [executor]);
		h.deps.streamIdleTimeoutMs = 100;
		addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
		addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
		const signal = AbortSignal.timeout(1_500);
		const result = media
			? await h.pipeline.handleMedia({
				...input("openai-chat", { model: "nvidia/nvidia/magpie-tts-multilingual", text: "hello" }, {}, signal),
				operation: "text-to-speech",
			})
			: await h.pipeline.handleJson(input("openai-chat", chatBody("nvidia/test-model"), {}, signal));
		assert.equal(result.kind, media ? "media" : "json");
		if (result.kind === "media") assert.deepEqual(Buffer.from(result.body), audio);
		if (result.kind === "json") {
			assert.equal(result.status, 200);
			assert.match(JSON.stringify(result.body), /recovered/);
		}
		await firstClosed.promise;
		const call = lastCall(h.db);
		assert.equal(call?.accountId, "acct-b");
		assert.match(call?.attempts[0]?.errorSummary ?? "", /stalled/);
	});
}

test("NVIDIA streams default to a shorter first-byte limit that the setting overrides", (t) => {
	const { db } = makeHarness(t, []);
	assert.equal(firstByteTimeoutMs(db, providerId("nvidia")), 180_000);
	assert.equal(firstByteTimeoutMs(db, providerId("codex")), 300_000);
	assert.equal(firstByteTimeoutMs(db), 300_000);
	putSetting(db, "routing.firstByteTimeoutMs", 240_000);
	assert.equal(firstByteTimeoutMs(db, providerId("nvidia")), 240_000);
});
