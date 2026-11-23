import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSse, type SseEvent } from "../../src/protocols/sse.ts";
import { codecs, type ChatChunk } from "../../src/protocols/index.ts";
import {
	chatChunksFrom,
	chunkData,
	collectSse,
	fixture,
	neverAbort,
	sseEventsFromChunks,
	streamFrom,
} from "./helpers.ts";

async function upstreamChunks(
	codec: "openai-chat" | "anthropic" | "openai-responses",
	text: string,
): Promise<ChatChunk[]> {
	const transform = codecs[codec].streamToChat();
	const chunks: ChatChunk[] = [];
	for await (const event of parseSse(streamFrom(text), neverAbort)) {
		chunks.push(...transform.push(event));
	}
	chunks.push(...transform.end());
	return chunks;
}

test("anthropic stream to chat keeps tool call deltas in order", async () => {
	const chunks = await upstreamChunks("anthropic", fixture("anthropic-tool-stream.sse"));
	const toolDeltas = chunks.flatMap((chunk) => {
		const choices = chunk.choices as Record<string, unknown>[] | undefined;
		const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
		return (delta?.tool_calls as Record<string, unknown>[] | undefined) ?? [];
	});
	assert.ok(toolDeltas.length >= 2);
	const start = toolDeltas[0];
	assert.equal(start.id, "toolu_1");
	assert.equal((start.function as Record<string, unknown>).name, "get_weather");
	const args = toolDeltas
		.map((t) => ((t.function as Record<string, unknown>).arguments as string) ?? "")
		.join("");
	assert.equal(args, "{\"city\":\"Paris\"}");

	const last = chunks[chunks.length - 1];
	const finish = (last.choices as Record<string, unknown>[])[0].finish_reason;
	assert.equal(finish, "tool_calls");
});

test("responses stream to chat keeps reasoning deltas", async () => {
	const chunks = await upstreamChunks("openai-responses", fixture("responses-reasoning-stream.sse"));
	const deltas = chunks.map((chunk) => {
		const choices = chunk.choices as Record<string, unknown>[] | undefined;
		return (choices?.[0]?.delta ?? {}) as Record<string, unknown>;
	});
	const reasoning = deltas.map((d) => (d.reasoning_content as string) ?? "").join("");
	assert.equal(reasoning, "thinking hard");
	const content = deltas.map((d) => (d.content as string) ?? "").join("");
	assert.equal(content, "Hello");

	const last = chunks[chunks.length - 1];
	const choice = (last.choices as Record<string, unknown>[])[0];
	assert.equal(choice.finish_reason, "stop");
	const usage = last.usage as Record<string, unknown>;
	assert.equal(usage.prompt_tokens, 10);
	assert.equal(usage.completion_tokens, 5);
	assert.equal((usage.prompt_tokens_details as Record<string, unknown>).cached_tokens, 3);
	assert.equal((usage.completion_tokens_details as Record<string, unknown>).reasoning_tokens, 2);
});

test("chat stream to anthropic emits message_start, content_block_* and message_stop", async () => {
	const chunks = await chatChunksFrom(fixture("chat-stream.sse"));
	const events = await sseEventsFromChunks(chunks, "anthropic");
	const types = events.map((event) => chunkData(event).type);
	assert.deepEqual(types, [
		"message_start",
		"content_block_start",
		"content_block_delta",
		"content_block_delta",
		"content_block_stop",
		"message_delta",
		"message_stop",
	]);
	const text = events
		.filter((event) => chunkData(event).type === "content_block_delta")
		.map((event) => (chunkData(event).delta as Record<string, unknown>).text as string)
		.join("");
	assert.equal(text, "Hi there");
	const delta = chunkData(events[events.length - 2]);
	assert.equal((delta.delta as Record<string, unknown>).stop_reason, "end_turn");
	const usage = delta.usage as Record<string, unknown>;
	assert.equal(usage.input_tokens, 2);
	assert.equal(usage.output_tokens, 2);
	assert.equal(usage.cache_read_input_tokens, 1);
});

test("events after DONE are dropped", async () => {
	const chunks = await chatChunksFrom(fixture("chat-stream.sse"));
	assert.equal(chunks.length, 3);
	const contents = chunks
		.map((chunk) => {
			const choices = chunk.choices as Record<string, unknown>[] | undefined;
			const delta = choices?.[0]?.delta as Record<string, unknown> | undefined;
			return (delta?.content as string) ?? "";
		})
		.join("");
	assert.equal(contents, "Hi there");
});

test("usage extracted from final event", async () => {
	const anthropicEvents = await collectSse(fixture("anthropic-tool-stream.sse"));
	const messageDelta = anthropicEvents.find((e) => chunkData(e).type === "message_delta") as SseEvent;
	const anthropicUsage = codecs.anthropic.extractUsage(messageDelta);
	assert.equal(anthropicUsage?.outputTokens, 30);
	assert.equal(anthropicUsage?.inputTokens, null);

	const chatUsageEvent: SseEvent = {
		event: null,
		data: JSON.stringify({
			usage: {
				prompt_tokens: 3,
				completion_tokens: 2,
				prompt_tokens_details: { cached_tokens: 1 },
				completion_tokens_details: { reasoning_tokens: 1 },
			},
		}),
	};
	assert.deepEqual(codecs["openai-chat"].extractUsage(chatUsageEvent), {
		inputTokens: 3,
		outputTokens: 2,
		cachedInputTokens: 1,
		reasoningTokens: 1,
	});

	const responseEvents = await collectSse(fixture("responses-reasoning-stream.sse"));
	const completed = responseEvents.find(
		(e) => chunkData(e).type === "response.completed",
	) as SseEvent;
	assert.deepEqual(codecs["openai-responses"].extractUsage(completed), {
		inputTokens: 10,
		outputTokens: 5,
		cachedInputTokens: 3,
		reasoningTokens: 2,
	});
});

test("missing usage stays null", async () => {
	assert.equal(codecs["openai-chat"].extractUsage({ event: null, data: "{}" }), null);
	assert.equal(
		codecs.anthropic.extractUsage({ event: null, data: "{\"type\":\"message_stop\"}" }),
		null,
	);
	assert.equal(
		codecs["openai-responses"].extractUsage({
			event: null,
			data: "{\"type\":\"response.output_text.delta\",\"delta\":\"x\"}",
		}),
		null,
	);
	const partial = codecs["openai-chat"].extractUsage({
		event: null,
		data: JSON.stringify({ usage: { prompt_tokens: 5 } }),
	});
	assert.deepEqual(partial, {
		inputTokens: 5,
		outputTokens: null,
		cachedInputTokens: null,
		reasoningTokens: null,
	});
});
