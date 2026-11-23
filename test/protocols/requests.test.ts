import { test } from "node:test";
import assert from "node:assert/strict";
import { DirectError } from "../../src/domain/errors.ts";
import { codecs, translateRequest, type ChatRequest } from "../../src/protocols/index.ts";
import { fixtureJson } from "./helpers.ts";

type Rec = Record<string, unknown>;

function asRec(v: unknown): Rec {
	return v as Rec;
}

test("anthropic request round trip preserves mapped fields", () => {
	const body = fixtureJson("anthropic-request.json");
	const chat = codecs.anthropic.requestToChat(body);

	const chatMessages = chat.messages as Rec[];
	assert.equal(chatMessages[0].role, "system");
	assert.equal(chatMessages[0].content, "You are helpful.");
	const assistant = chatMessages.find((m) => m.role === "assistant") as Rec;
	const toolCall = (assistant.tool_calls as Rec[])[0];
	assert.equal(toolCall.id, "toolu_1");
	assert.equal((toolCall.function as Rec).name, "get_weather");
	assert.equal((toolCall.function as Rec).arguments, "{\"city\":\"Paris\"}");
	const toolMsg = chatMessages.find((m) => m.role === "tool") as Rec;
	assert.equal(toolMsg.tool_call_id, "toolu_1");
	assert.equal(toolMsg.content, "sunny");
	assert.equal(chat.max_tokens, 1024);
	assert.equal(chat.temperature, 0.5);
	assert.equal(chat.stream, true);
	assert.deepEqual(chat.stop, ["END"]);
	assert.equal((chat.tool_choice as Rec).type, "function");

	const back = asRec(codecs.anthropic.requestFromChat(chat, "claude-new"));
	assert.equal(back.model, "claude-new");
	assert.equal(back.system, "You are helpful.");
	assert.equal(back.max_tokens, 1024);
	assert.equal(back.temperature, 0.5);
	assert.equal(back.stream, true);
	assert.deepEqual(back.stop_sequences, ["END"]);

	const tools = back.tools as Rec[];
	assert.equal(tools[0].name, "get_weather");
	assert.deepEqual(asRec(tools[0].input_schema).properties, { city: { type: "string" } });

	const toolChoice = back.tool_choice as Rec;
	assert.equal(toolChoice.type, "tool");
	assert.equal(toolChoice.name, "get_weather");
	assert.equal(toolChoice.disable_parallel_tool_use, true);

	const messages = back.messages as Rec[];
	const backAssistant = messages.find((m) => m.role === "assistant") as Rec;
	const blocks = backAssistant.content as Rec[];
	assert.ok(blocks.some((b) => b.type === "text" && b.text === "Hi there"));
	const toolUse = blocks.find((b) => b.type === "tool_use") as Rec;
	assert.equal(toolUse.id, "toolu_1");
	assert.equal(toolUse.name, "get_weather");
	assert.deepEqual(toolUse.input, { city: "Paris" });

	const resultMsg = messages.find(
		(m) => m.role === "user" && (m.content as Rec[]).some((b) => b.type === "tool_result"),
	) as Rec;
	const resultBlocks = resultMsg.content as Rec[];
	const toolResult = resultBlocks.find((b) => b.type === "tool_result") as Rec;
	assert.equal(toolResult.tool_use_id, "toolu_1");
	assert.equal(toolResult.content, "sunny");
	assert.ok(resultBlocks.some((b) => b.type === "text" && b.text === "thanks"));
});

test("responses request round trip preserves mapped fields", () => {
	const body = fixtureJson("responses-request.json");
	const chat = codecs["openai-responses"].requestToChat(body);

	const chatMessages = chat.messages as Rec[];
	assert.equal(chatMessages[0].role, "system");
	assert.equal(chatMessages[0].content, "Be brief.");
	assert.equal(chat.max_tokens, 512);
	assert.equal(chat.temperature, 0.7);
	assert.equal(chat.stream, true);
	assert.equal(chat.tool_choice, "auto");
	const chatTools = chat.tools as Rec[];
	assert.equal((chatTools[0].function as Rec).name, "get_weather");
	const assistant = chatMessages.find((m) => m.role === "assistant" && m.tool_calls) as Rec;
	assert.equal(((assistant.tool_calls as Rec[])[0].function as Rec).name, "get_weather");
	const toolMsg = chatMessages.find((m) => m.role === "tool") as Rec;
	assert.equal(toolMsg.tool_call_id, "call_1");
	assert.equal(toolMsg.content, "sunny");

	const back = asRec(codecs["openai-responses"].requestFromChat(chat, "gpt-new"));
	assert.equal(back.model, "gpt-new");
	assert.equal(back.instructions, "Be brief.");
	assert.equal(back.max_output_tokens, 512);
	assert.equal(back.temperature, 0.7);
	assert.equal(back.stream, true);
	assert.equal(back.tool_choice, "auto");

	const tools = back.tools as Rec[];
	assert.equal(tools[0].type, "function");
	assert.equal(tools[0].name, "get_weather");
	assert.deepEqual(tools[0].parameters, { type: "object", properties: { city: { type: "string" } } });

	const input = back.input as Rec[];
	const fnCall = input.find((i) => i.type === "function_call") as Rec;
	assert.equal(fnCall.call_id, "call_1");
	assert.equal(fnCall.name, "get_weather");
	assert.equal(fnCall.arguments, "{\"city\":\"Paris\"}");
	const fnOut = input.find((i) => i.type === "function_call_output") as Rec;
	assert.equal(fnOut.call_id, "call_1");
	assert.equal(fnOut.output, "sunny");
	const assistantMsg = input.find(
		(i) => i.type === "message" && i.role === "assistant",
	) as Rec;
	const parts = assistantMsg.content as Rec[];
	assert.equal(parts[0].type, "output_text");
	assert.equal(parts[0].text, "It is sunny");
	const userMsg = input.find((i) => i.type === "message" && i.role === "user") as Rec;
	assert.equal((userMsg.content as Rec[])[0].type, "input_text");
	assert.equal((userMsg.content as Rec[])[0].text, "Hello");
});

test("chat request translates to anthropic and responses bodies", () => {
	const chat: ChatRequest = {
		model: "old",
		messages: [
			{ role: "system", content: "Sys" },
			{ role: "user", content: "Hi" },
		],
		max_tokens: 64,
		temperature: 0.2,
		stream: false,
	};
	const anthropic = translateRequest("openai-chat", "anthropic", chat, "claude-x") as Rec;
	assert.equal(anthropic.model, "claude-x");
	assert.equal(anthropic.system, "Sys");
	assert.equal(anthropic.max_tokens, 64);
	assert.equal(anthropic.stream, false);
	assert.equal((anthropic.messages as Rec[]).length, 1);

	const responses = translateRequest("openai-chat", "openai-responses", chat, "gpt-x") as Rec;
	assert.equal(responses.model, "gpt-x");
	assert.equal(responses.instructions, "Sys");
	assert.equal(responses.max_output_tokens, 64);
});

test("identity passthrough", () => {
	const body = {
		model: "old",
		messages: [{ role: "user", content: "hi" }],
		custom_field: { nested: [1, 2] },
	};
	const out = translateRequest("anthropic", "anthropic", body, "m") as Rec;
	assert.deepEqual(out, { ...body, model: "m" });
	assert.notEqual(out, body);
});

test("errorBody shapes", () => {
	const err = new DirectError(400, "INVALID_REQUEST", "bad route");
	assert.deepEqual(codecs["openai-chat"].errorBody(err), {
		error: { message: "bad route", type: "invalid_request_error", code: "INVALID_REQUEST" },
	});
	assert.deepEqual(codecs.anthropic.errorBody(err), {
		type: "error",
		error: { type: "invalid_request_error", message: "bad route" },
	});
	assert.deepEqual(codecs["openai-responses"].errorBody(err), {
		error: { message: "bad route", code: "INVALID_REQUEST" },
	});
	for (const codec of Object.values(codecs)) {
		const serialized = JSON.stringify(codec.errorBody(err));
		assert.equal(serialized.includes("DirectError"), false);
		assert.equal(serialized.includes("\n    at"), false);
	}
});
