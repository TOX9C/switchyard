import { createPipeline } from "../../src/pipeline/pipeline.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { getCallDetail } from "../../src/logs/query.ts";
import { createCodexExecutor } from "../../src/providers/codex.ts";
import { createApiKeyExecutor } from "../../src/providers/apiKey.ts";
import { providerId } from "../../src/domain/ids.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { addAccount, chatBody, collectSink, input, jsonUpstream, makeHarness, openAIChunk, SSE_DONE, sseUpstream, stubExecutor } from "./helpers.ts";

for (const type of ["response.completed", "response.done", "response.incomplete"]) {
	test(`Codex records ${type} on delivery before EOF even with an immediate disconnect`, { timeout: 3000 }, async (t) => {
		const ctrl = new AbortController();
		const frame = { type, response: { output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } };
		let cancelled = false;
		const ex = createCodexExecutor({ fetch: async () => new Response(new ReadableStream({
			start(c) { c.enqueue(Buffer.from(`event: ${type}\ndata: ${JSON.stringify(frame)}\n\n`)); },
			cancel() { cancelled = true; },
		})) });
		const h = makeHarness(t, [ex]);
		addAccount(h.db, h.secrets, { provider: "codex", id: "a" });
		const sink = collectSink();
		const write = sink.write;
		sink.write = (event) => {
			const accepted = write(event);
			ctrl.abort();
			return accepted;
		};
		await h.pipeline.handleStream(input("openai-responses", { model: "codex/m", input: "hi", stream: true }, {}, ctrl.signal), sink);
		assert.equal(sink.events.length, 1);
		const expected = type === "response.done" ? "response.completed" : type;
		assert.equal(sink.events[0].event, expected);
		assert.equal(JSON.parse(sink.events[0].data).type, expected);
		assert.equal(h.db.prepare("SELECT tokens_total FROM calls WHERE state = 'done'").get()?.tokens_total, 15);
		assert.equal(h.db.prepare("SELECT requests FROM daily_usage").get()?.requests, 1);
		assert.equal(cancelled, true);
	});
}

test("a refused terminal write is still a cancellation", async (t) => {
	const ex = stubExecutor("codex", () => sseUpstream('data: {"type":"response.completed"}\n\n'), { protocol: "openai-responses" });
	const h = makeHarness(t, [ex]);
	addAccount(h.db, h.secrets, { provider: "codex", id: "a" });
	await h.pipeline.handleStream(input("openai-responses", { model: "codex/m", input: "hi", stream: true }),
		{ ...collectSink(), write: async () => false });
	assert.equal(h.db.prepare("SELECT state FROM calls").get()?.state, "cancelled");
});

test("a failed progress write does not replay text or drop the later usage trailer", async (t) => {
	const trailer = 'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n';
	const ex = stubExecutor("nvidia", () => sseUpstream(openAIChunk("hello") + trailer + SSE_DONE));
	const h = makeHarness(t, [ex]);
	for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { provider: "nvidia", id });
	h.recorder.update = () => { throw new Error("recording failed"); };
	const sink = collectSink();
	await h.pipeline.handleStream(input("openai-chat", chatBody("nvidia/m", { stream: true })), sink);
	assert.equal(ex.calls.length, 1);
	assert.equal(sink.events.filter(e => e.data.includes("hello")).length, 1);
	assert.equal(h.db.prepare("SELECT tokens_total FROM calls WHERE state='done' AND first_byte_at IS NOT NULL").get()?.tokens_total, 7);
	assert.equal(h.db.prepare("SELECT * FROM account_model_state").get(), undefined);
});

test("a local delivery exception after a tool event never replays or benches", async (t) => {
	const ex = stubExecutor("codex", () => sseUpstream('data: {"type":"response.output_item.done","item":{"type":"function_call"}}\n\ndata: {"type":"response.completed"}\n\n'), { protocol: "openai-responses" });
	const h = makeHarness(t, [ex]);
	for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { provider: "codex", id });
	const sink = collectSink();
	const write = sink.write;
	sink.write = event => {
		if (event.data.includes("response.completed")) throw new Error("local error");
		return write(event);
	};
	await h.pipeline.handleStream(input("openai-responses", { model: "codex/m", input: "hi", stream: true }), sink);
	assert.equal(ex.calls.length, 1);
	assert.equal(h.db.prepare("SELECT failure FROM calls").get()?.failure, "internal");
	assert.equal(h.db.prepare("SELECT * FROM account_model_state").get(), undefined);
});

for (const stream of [true, false]) for (const enabled of [true, false]) {
	test(`error echoes stay out of client, state, events and disk (stream=${stream}, artifacts=${enabled})`, async (t) => {
		const ex = createApiKeyExecutor({
			provider: providerId("custom"), providerBaseUrl: "https://example.invalid", defaultProtocol: "openai-responses",
			fetchFn: async (_, init) => {
				const error = { message: "Rejected " + init.headers.authorization + " " + init.headers.authorization.slice(7) + " x-api-key: dummy_marker" };
				const res = stream ? sseUpstream('data: {"type":"response.created"}\n\ndata: ' + JSON.stringify({ type: "response.failed", response: { error } }) + "\n\n")
					: jsonUpstream({ error }, { status: 503 });
				return { ...res, text: async () => "" };
			},
		});
		const h = makeHarness(t, [ex]);
		addAccount(h.db, h.secrets, { provider: "custom", id: "unique_test_key" });
		if (!enabled) putSetting(h.db, "logs.retentionBytes", 0);
		const events: unknown[] = [];
		h.recorder.subscribe(e => events.push(e));
		const sink = collectSink();
		const req = input("openai-responses", { model: "custom/m", input: "hi", stream });
		const response = stream ? await h.pipeline.handleStream(req, sink) : await h.pipeline.handleJson(req);
		await h.recorder.flush();
		const id = String(h.db.prepare("SELECT id FROM calls").get()?.id);
		const detail = getCallDetail(h.db, h.dataDir, id);
		assert.equal(detail?.artifactState, enabled ? "ready" : "none");
		assert.equal(detail?.call.state, "failed");
		const state = h.db.prepare("SELECT * FROM account_model_state").all();
		assert.doesNotMatch(JSON.stringify({ detail, events, state, response, output: sink.events }), /sk-unique_test_key|dummy_marker/);
	});
}

for (const stream of [true, false]) {
	test(`Codex releases the upstream without waiting for EOF (stream=${stream})`, { timeout: 2000 }, async t => {
		let cancelled = false;
		const ex = createCodexExecutor({ fetch: async () => new Response(new ReadableStream({
			start(c) { c.enqueue(Buffer.from('data: {"type":"response.done","response":{"status":"completed","output":[]}}\n\n')); },
			cancel() { cancelled = true; },
		})) });
		const h = makeHarness(t, [ex]);
		addAccount(h.db, h.secrets, { provider: "codex", id: "a" });
		const request = input("openai-responses", { model: "codex/m", input: "hi", stream });
		if (stream) {
			const sink = collectSink();
			const write = sink.write;
			sink.write = async event => write(event);
			await h.pipeline.handleStream(request, sink);
		} else await h.pipeline.handleJson(request);
		assert.equal(h.db.prepare("SELECT state FROM calls").get()?.state, "done");
		assert.equal(cancelled, true);
	});
}

test("Codex OAuth preserves live-only models during a transient outage and drops them on denial", async t => {
	let now = 1_800_000_000_000;
	let status = 200;
	const ex = createCodexExecutor({ fetch: async () => status === 200
		? Response.json({ models: [{ slug: "live-only" }] }) : new Response("failure", { status }) });
	const h = makeHarness(t, [ex]);
	addAccount(h.db, h.secrets, { provider: "codex", id: "a" });
	h.db.prepare("UPDATE accounts SET secret_sealed = ?").run(h.secrets.seal(JSON.stringify({
		kind: "oauth", accessToken: "test-token", refreshToken: null, expiresAt: null, meta: {},
	})));
	const pipeline = createPipeline({ ...h.deps, now: () => now });
	const ids = async () => (await pipeline.listModels()).map(entry => entry.id);
	assert.deepEqual(await ids(), ["codex/live-only"]);
	now += 11 * 60_000;
	status = 503;
	assert.deepEqual(await ids(), ["codex/live-only"]);
	status = 401;
	assert.deepEqual(await ids(), []);
	status = 503;
	assert.deepEqual(await ids(), []);
});

test("a recorder failure after a tool event delivers the call exactly once", async t => {
	const ex = stubExecutor("codex", () => sseUpstream(
		'data: {"type":"response.output_item.done","item":{"type":"function_call","id":"one"}}\n\n' +
		'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
	), { protocol: "openai-responses" });
	const h = makeHarness(t, [ex]);
	for (const id of ["a", "b"]) addAccount(h.db, h.secrets, { provider: "codex", id });
	h.recorder.update = () => { throw new Error("progress unavailable"); };
	const sink = collectSink();
	await h.pipeline.handleStream(input("openai-responses", { model: "codex/m", input: "hi", stream: true }), sink);
	assert.equal(ex.calls.length, 1);
	assert.equal(sink.events.filter(e => e.data.includes("function_call")).length, 1);
	assert.equal(h.db.prepare("SELECT state FROM calls").get()?.state, "done");
	assert.equal(h.db.prepare("SELECT * FROM account_model_state").get(), undefined);
});
