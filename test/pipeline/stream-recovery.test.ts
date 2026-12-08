import assert from "node:assert/strict";
import { test } from "node:test";
import { readCall } from "../../src/logs/rows.ts";
import { createPipeline } from "../../src/pipeline/pipeline.ts";
import { pumpStream } from "../../src/pipeline/stream.ts";
import { openaiChatTranslator } from "../../src/protocols/openai-chat/openai.ts";
import type { UpstreamResponse } from "../../src/providers/types.ts";
import {
	addAccount,
	chatBody,
	collectSink,
	input,
	makeHarness,
	openAIChunk,
	SSE_DONE,
	stubExecutor,
	sseUpstream,
} from "./helpers.ts";

function reasoningChunk(text: string): string {
	return `data: ${JSON.stringify({
		id: "chatcmpl-r",
		object: "chat.completion.chunk",
		created: 1,
		model: "kimi",
		choices: [{ index: 0, delta: { role: "assistant", reasoning_content: text }, finish_reason: null }],
	})}\n\n`;
}

// An upstream that sends `text` and then goes silent without closing.
function stallingUpstream(text: string, onCancel: () => void = () => {}): UpstreamResponse {
	const bytes = new TextEncoder().encode(text);
	return {
		status: 200,
		headers: new Headers({ "content-type": "text/event-stream" }),
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(bytes);
			},
			cancel() {
				onCancel();
			},
		}),
	};
}

function lastCall(db: import("node:sqlite").DatabaseSync) {
	const row = db.prepare("SELECT id FROM calls ORDER BY started_at DESC LIMIT 1").get() as
		| { id: string }
		| undefined;
	return row === undefined ? null : readCall(db, row.id);
}

test("pumpStream cuts a stalled upstream after the idle timeout and cancels it", async () => {
	let cancelled = false;
	const upstream = stallingUpstream(reasoningChunk("thinking"), () => {
		cancelled = true;
	});
	const started = Date.now();
	const result = await pumpStream({
		upstream: upstream.body!,
		translator: openaiChatTranslator.stream({ model: "m", stream: true }),
		sink: { committed: true, write: () => true, keepAlive() {} },
		signal: new AbortController().signal,
		keepAliveMs: 1_000,
		idleTimeoutMs: 50,
	});
	assert.ok(Date.now() - started < 900, "stall is detected before the next keep-alive tick");
	assert.equal(result.terminated, false);
	assert.match(String(result.readError), /stalled/);
	assert.equal(cancelled, true);
});

test("a frame too large for artifact capture still reaches the client", async () => {
	const upstream = sseUpstream(`${openAIChunk("x".repeat(4096))}${SSE_DONE}`);
	const sink = collectSink();
	const result = await pumpStream({
		upstream: upstream.body!,
		translator: openaiChatTranslator.stream({ model: "m", stream: true }),
		sink,
		signal: new AbortController().signal,
		artifactLimit: 256,
	});
	assert.equal(result.terminated, true);
	assert.equal(result.wroteClientEvent, true);
	assert.ok(sink.events.some((event) => event.data.includes("x".repeat(4096))));
	assert.equal(result.rawText, "");
	assert.deepEqual(result.clientEvents, []);
});

test("reasoning-only stall retries on the next account and the client gets a full answer", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => {
		if (account.id === "acct-a") return stallingUpstream(reasoningChunk("let me think"));
		return sseUpstream(`${openAIChunk("from b")}${SSE_DONE}`);
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const pipeline = createPipeline({ ...h.deps, streamIdleTimeoutMs: 50 });
	const sink = collectSink();

	const res = await pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 2);
	const data = sink.events.map((e) => e.data);
	assert.ok(data.some((d) => d.includes("let me think")));
	assert.ok(data.some((d) => d.includes("retrying")), "client sees a retry notice in reasoning");
	assert.ok(data.some((d) => d.includes("from b")));
	assert.equal(data.at(-1), "[DONE]");
	assert.ok(!data.some((d) => d.includes('"error"')));
	assert.equal(lastCall(h.db)?.state, "done");
});

test("reasoning-only clean EOF retries on the next account", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => {
		if (account.id === "acct-a") return sseUpstream(reasoningChunk("hmm"));
		return sseUpstream(`${openAIChunk("from b")}${SSE_DONE}`);
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 2);
	assert.equal(lastCall(h.db)?.state, "done");
});

type ChatMessage = { role: string; content: unknown };
function sentMessages(call: { call: { body: unknown } }): ChatMessage[] {
	return (call.call.body as { messages: ChatMessage[] }).messages;
}

test("content then a dropped stream continues on the next account with the partial answer and a size note", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => {
		if (account.id === "acct-a") return stallingUpstream(openAIChunk("Building now."));
		return sseUpstream(`${openAIChunk(" Done.")}${SSE_DONE}`);
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const pipeline = createPipeline({ ...h.deps, streamIdleTimeoutMs: 50 });
	const sink = collectSink();

	const res = await pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 2);
	assert.deepEqual(sentMessages(executor.calls[0]!), [{ role: "user", content: "hi" }]);
	const retried = sentMessages(executor.calls[1]!);
	assert.equal(retried.length, 3);
	assert.deepEqual(retried[1], { role: "assistant", content: "Building now." });
	assert.equal(retried[2]!.role, "user");
	assert.match(String(retried[2]!.content), /8,000 characters/);
	const data = sink.events.map((e) => e.data);
	assert.ok(data.some((d) => d.includes("Building now.")));
	assert.ok(data.some((d) => d.includes(" Done.")));
	assert.equal(data.at(-1), "[DONE]");
	assert.ok(!data.some((d) => d.includes('"error"')));
	assert.equal(lastCall(h.db)?.state, "done");
});

test("continuations are capped and then fail with an error event", async (t) => {
	const executor = stubExecutor("nvidia", () => sseUpstream(openAIChunk("partial answer")));
	const h = makeHarness(t, [executor]);
	for (const id of ["acct-a", "acct-b", "acct-c"]) addAccount(h.db, h.secrets, { id, provider: "nvidia" });
	const sink = collectSink();

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 2, "first attempt plus one continuation");
	assert.ok(sink.events.at(-1)!.data.includes('"error"'));
	const call = lastCall(h.db);
	assert.equal(call?.failure, "stream_truncated");
});

test("a partial tool call the client already saw is not continued", async (t) => {
	const partialTool = `data: ${JSON.stringify({
		id: "chatcmpl-t",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "write", arguments: "{\"path\":" } }] },
				finish_reason: null,
			},
		],
	})}\n\n`;
	const executor = stubExecutor("nvidia", () => sseUpstream(partialTool));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const sink = collectSink();

	await h.pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true })), sink);
	assert.equal(executor.calls.length, 1);
	assert.ok(sink.events.at(-1)!.data.includes('"error"'));
});

test("a reasoning-only replay also carries the size note", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => {
		if (account.id === "acct-a") return sseUpstream(reasoningChunk("hmm"));
		return sseUpstream(`${openAIChunk("from b")}${SSE_DONE}`);
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });

	await h.pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true })), collectSink());
	assert.equal(executor.calls.length, 2);
	const retried = sentMessages(executor.calls[1]!);
	assert.equal(retried.length, 2, "no assistant turn: the client saw only reasoning");
	assert.match(String(retried[1]!.content), /8,000 characters/);
});

test("a stall right after a complete tool call ends the stream normally", async (t) => {
	const toolChunk = `data: ${JSON.stringify({
		id: "chatcmpl-t",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "bash", arguments: "{\"command\":\"ls\"}" } }] },
				finish_reason: null,
			},
		],
	})}\n\n`;
	const executor = stubExecutor("nvidia", () => stallingUpstream(toolChunk));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const pipeline = createPipeline({ ...h.deps, streamIdleTimeoutMs: 50 });
	const sink = collectSink();

	await pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true })), sink);
	assert.equal(executor.calls.length, 1);
	const data = sink.events.map((e) => e.data);
	assert.equal(data.at(-1), "[DONE]");
	assert.ok(data.some((d) => d.includes('"finish_reason":"tool_calls"')));
	assert.equal(lastCall(h.db)?.state, "done");
});

test("reasoning-only replays are capped", async (t) => {
	const executor = stubExecutor("nvidia", () => sseUpstream(reasoningChunk("again")));
	const h = makeHarness(t, [executor]);
	for (const id of ["acct-a", "acct-b", "acct-c", "acct-d", "acct-e"]) {
		addAccount(h.db, h.secrets, { id, provider: "nvidia" });
	}
	const sink = collectSink();

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true })),
		sink,
	);
	assert.equal(res.kind, "done");
	assert.equal(executor.calls.length, 2, "first attempt plus one replay");
	assert.ok(sink.events.at(-1)!.data.includes('"error"'));
	assert.equal(lastCall(h.db)?.failure, "stream_truncated");
});

const UPSTREAM_503 = `data: ${JSON.stringify({
	error: { message: "Service temporarily unavailable", type: "service_unavailable", code: 503 },
})}\n\n`;

test("an upstream error event after answer text is continued, not forwarded as a successful stream", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => {
		if (account.id === "acct-a") return sseUpstream(`${openAIChunk("Building")}${UPSTREAM_503}${SSE_DONE}`);
		return sseUpstream(`${openAIChunk(" finished")}${SSE_DONE}`);
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const sink = collectSink();

	await h.pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true })), sink);

	assert.equal(executor.calls.length, 2);
	const data = sink.events.map((event) => event.data);
	assert.ok(data.some((chunk) => chunk.includes("Building")));
	assert.ok(data.some((chunk) => chunk.includes(" finished")));
	assert.ok(!data.some((chunk) => chunk.includes("Service temporarily unavailable")));
	assert.equal(data.at(-1), "[DONE]");
	assert.equal(lastCall(h.db)?.state, "done");
});

test("an upstream error event before any output retries another account", async (t) => {
	const executor = stubExecutor("nvidia", ({ account }) => {
		if (account.id === "acct-a") return sseUpstream(`${UPSTREAM_503}${SSE_DONE}`);
		return sseUpstream(`${openAIChunk("from b")}${SSE_DONE}`);
	});
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	addAccount(h.db, h.secrets, { id: "acct-b", provider: "nvidia" });
	const sink = collectSink();

	await h.pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true })), sink);

	assert.equal(executor.calls.length, 2);
	assert.ok(!sink.events.some((event) => event.data.includes("Service temporarily unavailable")));
	assert.equal(sink.events.at(-1)?.data, "[DONE]");
});

test("an upstream error after a complete tool call preserves the tool call", async (t) => {
	const toolChunk = `data: ${JSON.stringify({
		id: "chatcmpl-t",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "bash", arguments: "{\"command\":\"ls\"}" } }] },
				finish_reason: null,
			},
		],
	})}\n\n`;
	const executor = stubExecutor("nvidia", () => sseUpstream(`${toolChunk}${UPSTREAM_503}${SSE_DONE}`));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const sink = collectSink();

	await h.pipeline.handleStream(input("openai-chat", chatBody("nvidia/test-model", { stream: true })), sink);

	const data = sink.events.map((event) => event.data);
	assert.ok(data.some((chunk) => chunk.includes('"finish_reason":"tool_calls"')));
	assert.ok(!data.some((chunk) => chunk.includes("Service temporarily unavailable")));
	assert.equal(data.at(-1), "[DONE]");
	assert.equal(lastCall(h.db)?.state, "done");
});

test("default idle timeout stays above NVIDIA's ~300s silence cut", async () => {
	// NVIDIA sends a whole tool call in one chunk after minutes of silence
	// (measured: 207 s then a 14 k-char write). A shorter guard kills it.
	const { DEFAULT_STREAM_IDLE_TIMEOUT_MS } = await import("../../src/pipeline/deps.ts");
	assert.ok(DEFAULT_STREAM_IDLE_TIMEOUT_MS > 330_000);
});
