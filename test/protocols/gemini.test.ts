import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSse, type SseEvent } from "../../src/protocols/sse.ts";
import {
	upstreamCodecs,
	type ChatChunk,
	type ChatRequest,
} from "../../src/protocols/index.ts";
import { fixture, fixtureJson, neverAbort, streamFrom } from "./helpers.ts";

type Rec = Record<string, unknown>;

function asRec(v: unknown): Rec {
	return v as Rec;
}

async function upstreamChunks(text: string): Promise<ChatChunk[]> {
	const transform = upstreamCodecs.gemini.streamToChat();
	const chunks: ChatChunk[] = [];
	for await (const event of parseSse(streamFrom(text), neverAbort)) {
		chunks.push(...transform.push(event));
	}
	chunks.push(...transform.end());
	return chunks;
}

function deltaOf(chunk: ChatChunk): Rec {
	const choices = chunk.choices as Rec[] | undefined;
	return asRec(choices?.[0]?.delta);
}

test("chat to gemini maps system, tools, and tool results", () => {
	const chat: ChatRequest = {
		model: "old",
		messages: [
			{ role: "system", content: "Be terse." },
			{ role: "user", content: "Weather in Paris?" },
			{
				role: "assistant",
				content: "Checking.",
				reasoning_content: "hmm",
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "get_weather", arguments: '{"city":"Paris"}' },
					},
				],
			},
			{ role: "tool", tool_call_id: "call_1", content: "sunny" },
			{ role: "user", content: "Thanks" },
		],
		max_tokens: 256,
		temperature: 0.3,
		top_p: 0.9,
		stop: ["END"],
		stream: true,
		tools: [
			{
				type: "function",
				function: {
					name: "get_weather",
					description: "Get weather",
					parameters: { type: "object", properties: { city: { type: "string" } } },
				},
			},
		],
		tool_choice: "auto",
	};
	const body = asRec(upstreamCodecs.gemini.requestFromChat(chat, "gemini-3-flash"));

	assert.deepEqual(body.systemInstruction, {
		role: "user",
		parts: [{ text: "Be terse." }],
	});

	const contents = body.contents as Rec[];
	assert.deepEqual(contents[0], { role: "user", parts: [{ text: "Weather in Paris?" }] });

	const modelContent = contents[1];
	assert.equal(modelContent.role, "model");
	const parts = modelContent.parts as Rec[];
	assert.deepEqual(parts[0], { text: "hmm", thought: true });
	assert.deepEqual(parts[1], { text: "Checking." });
	const fc = asRec(parts[2].functionCall);
	assert.equal(fc.name, "get_weather");
	assert.deepEqual(fc.args, { city: "Paris" });
	assert.equal(fc.id, "call_1");

	const toolContent = contents[2];
	assert.equal(toolContent.role, "user");
	const toolParts = toolContent.parts as Rec[];
	const fr = asRec(toolParts[0].functionResponse);
	assert.equal(fr.name, "get_weather");
	assert.deepEqual(fr.response, { result: "sunny" });
	assert.equal(fr.id, "call_1");

	assert.deepEqual(contents[3], { role: "user", parts: [{ text: "Thanks" }] });

	const gc = asRec(body.generationConfig);
	assert.equal(gc.maxOutputTokens, 256);
	assert.equal(gc.temperature, 0.3);
	assert.equal(gc.topP, 0.9);
	assert.deepEqual(gc.stopSequences, ["END"]);

	const tools = body.tools as Rec[];
	const decl = asRec((tools[0].functionDeclarations as Rec[])[0]);
	assert.equal(decl.name, "get_weather");
	assert.equal(decl.description, "Get weather");
	assert.deepEqual(decl.parametersJsonSchema, {
		type: "object",
		properties: { city: { type: "string" } },
	});

	assert.deepEqual(body.toolConfig, { functionCallingConfig: { mode: "AUTO" } });
	assert.equal(body.model, "gemini-3-flash");
	assert.ok(Array.isArray(body.safetySettings));
});

test("gemini stream to chat keeps functionCall and thought parts", async () => {
	const chunks = await upstreamChunks(fixture("gemini-stream.sse"));
	assert.ok(chunks.length >= 3);

	const first = deltaOf(chunks[0]);
	assert.equal(first.content, "Let me ");
	assert.equal(first.reasoning_content, "ponder");

	const toolChunk = chunks.find((c) => deltaOf(c).tool_calls !== undefined);
	assert.ok(toolChunk);
	const toolCalls = deltaOf(toolChunk).tool_calls as Rec[];
	assert.equal(toolCalls[0].id, "call_9");
	const fn = asRec(toolCalls[0].function);
	assert.equal(fn.name, "get_weather");
	assert.equal(fn.arguments, '{"city":"Paris"}');

	const last = chunks[chunks.length - 1];
	const choice = asRec((last.choices as Rec[])[0]);
	assert.equal(choice.finish_reason, "stop");
	const usage = asRec(last.usage);
	assert.equal(usage.prompt_tokens, 12);
	assert.equal(usage.completion_tokens, 7);
	assert.equal(asRec(usage.prompt_tokens_details).cached_tokens, 4);
	assert.equal(asRec(usage.completion_tokens_details).reasoning_tokens, 3);
});

test("gemini usageMetadata maps to Usage", () => {
	const events = [
		{ event: null, data: fixture("gemini-stream.sse").split("\n\n")[2] },
	];
	for (const event of events) {
		const usage = upstreamCodecs.gemini.extractUsage(event as SseEvent);
		assert.deepEqual(usage, {
			inputTokens: 12,
			outputTokens: 7,
			cachedInputTokens: 4,
			reasoningTokens: 3,
		});
	}

	const { usage } = upstreamCodecs.gemini.responseToChat(fixtureJson("gemini-response.json"));
	assert.deepEqual(usage, {
		inputTokens: 12,
		outputTokens: 7,
		cachedInputTokens: 4,
		reasoningTokens: 3,
	});

	const partial = upstreamCodecs.gemini.extractUsage({
		event: null,
		data: JSON.stringify({ usageMetadata: { promptTokenCount: 5 } }),
	});
	assert.deepEqual(partial, {
		inputTokens: 5,
		outputTokens: null,
		cachedInputTokens: null,
		reasoningTokens: null,
	});

	assert.equal(
		upstreamCodecs.gemini.extractUsage({ event: null, data: "{}" }),
		null,
	);
});

test("gemini stream error becomes a chat error chunk", async () => {
	const transform = upstreamCodecs.gemini.streamToChat();
	const chunks = transform.push({
		event: null,
		data: JSON.stringify({
			error: { code: 400, message: "bad request", status: "INVALID_ARGUMENT" },
		}),
	});
	assert.equal(chunks.length, 1);
	const error = asRec(chunks[0].error);
	assert.equal(error.message, "bad request");
	assert.equal(error.code, "INVALID_ARGUMENT");
});

test("gemini responseToChat maps candidates to a chat completion", () => {
	const { chat } = upstreamCodecs.gemini.responseToChat(
		fixtureJson("gemini-response.json"),
	);
	const body = asRec(chat);
	assert.equal(body.object, "chat.completion");
	assert.equal(body.model, "gemini-3-flash");
	const choice = asRec((body.choices as Rec[])[0]);
	const message = asRec(choice.message);
	assert.equal(message.role, "assistant");
	assert.equal(message.content, "Checking now.");
	const toolCalls = message.tool_calls as Rec[];
	assert.equal(toolCalls[0].id, "call_9");
	assert.equal(asRec(toolCalls[0].function).name, "get_weather");
	assert.equal(asRec(toolCalls[0].function).arguments, '{"city":"Paris"}');
	assert.equal(choice.finish_reason, "tool_calls");
});
