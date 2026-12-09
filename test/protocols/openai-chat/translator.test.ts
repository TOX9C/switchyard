import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { chatTranslators } from "../../../src/protocols/openai-chat/index.ts";
import { get } from "../../../src/protocols/openai-chat/json.ts";
import type { SseEvent } from "../../../src/protocols/sse.ts";
import type { Translator } from "../../../src/protocols/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "../../fixtures/protocols/openai-chat");
const load = (name: string) => JSON.parse(readFileSync(join(fixtures, name), "utf8"));
const loadText = (name: string) => readFileSync(join(fixtures, name), "utf8");

function translator(to: string): Translator {
	const t = chatTranslators.find((t) => t.from === "openai-chat" && t.to === to);
	assert.ok(t, `translator openai-chat -> ${to} exists`);
	return t!;
}

function sseEventsFromText(text: string): SseEvent[] {
	const events: SseEvent[] = [];
	for (const block of text.split(/\n\n+/)) {
		const trimmed = block.trim();
		if (trimmed === "") continue;
		const dataLines: string[] = [];
		let eventName: string | null = null;
		for (const line of trimmed.split("\n")) {
			if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
			else if (line.startsWith("event:")) eventName = line.slice(6).trim();
		}
		if (dataLines.length > 0) events.push({ event: eventName, data: dataLines.join("\n") });
	}
	return events;
}

const ctx = { model: "test-model", stream: true };
const ctxNonStream = { model: "test-model", stream: false };

// ---------- passthrough ----------

test("openai-chat passthrough request/response", () => {
	const t = translator("openai-chat");
	const body = { model: "gpt-4o", messages: [{ role: "user", content: "hi" }] };
	assert.deepEqual(t.request(body, ctx), body);
	const resp = t.response({ id: "x", choices: [], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } }, ctxNonStream);
	assert.deepEqual(resp.usage, { protocol: "openai-chat", usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } });
});

test("openai-chat passthrough stream detects [DONE] and usage", () => {
	const t = translator("openai-chat");
	const st = t.stream(ctx);
	const events: SseEvent[] = [
		{ event: null, data: JSON.stringify({ id: "c1", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] }) },
		{ event: null, data: JSON.stringify({ id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } }) },
		{ event: null, data: "[DONE]" },
	];
	for (const e of events) st.push(e);
	const end = st.finish();
	assert.equal(end.terminated, true);
	assert.deepEqual(end.usage, { protocol: "openai-chat", usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 } });
});

test("openai-chat passthrough stream truncation", () => {
	const t = translator("openai-chat");
	const st = t.stream(ctx);
	st.push({ event: null, data: JSON.stringify({ choices: [{ index: 0, delta: { content: "hi" } }] }) });
	const end = st.finish();
	assert.equal(end.terminated, false);
	assert.equal(end.usage, null);
});

test("openai-chat passthrough completes EOF after a fully streamed tool call", () => {
	const t = translator("openai-chat");
	const st = t.stream(ctx);
	const chunk = (toolCall: Record<string, unknown>) => JSON.stringify({
		id: "chatcmpl-1",
		object: "chat.completion.chunk",
		created: 1,
		model: "kimi",
		choices: [{ index: 0, delta: { tool_calls: [{ index: 0, ...toolCall }] }, finish_reason: null }],
	});
	st.push({ event: null, data: chunk({ id: "call-1", type: "function", function: { name: "bash", arguments: "{\"command\":\"cp a" } }) });
	st.push({ event: null, data: chunk({ function: { arguments: " b\",\"cwd\":\"/tmp\"}" } }) });
	const end = st.finish();
	assert.equal(end.terminated, true);
	assert.equal(end.events.length, 2);
	const terminal = JSON.parse(end.events[0]!.data) as Record<string, unknown>;
	assert.equal(terminal["id"], "chatcmpl-1");
	assert.deepEqual(terminal["choices"], [{ index: 0, delta: {}, finish_reason: "tool_calls" }]);
	assert.equal(end.events[1]!.data, "[DONE]");
});

test("openai-chat passthrough keeps an incomplete tool call truncated", () => {
	const t = translator("openai-chat");
	const st = t.stream(ctx);
	st.push({ event: null, data: JSON.stringify({
		id: "chatcmpl-1",
		choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "bash", arguments: "{\"command\":" } }] }, finish_reason: null }],
	}) });
	const end = st.finish();
	assert.equal(end.terminated, false);
	assert.deepEqual(end.events, []);
});

test("openai-chat passthrough offers a replay notice only while output is reasoning", () => {
	const t = translator("openai-chat");
	const chunk = (delta: Record<string, unknown>) => ({
		event: null,
		data: JSON.stringify({ id: "chatcmpl-1", created: 7, model: "kimi", choices: [{ index: 0, delta, finish_reason: null }] }),
	});

	const reasoning = t.stream(ctx);
	reasoning.push(chunk({ role: "assistant", reasoning_content: "thinking" }));
	const notice = reasoning.replayNotice?.("upstream stalled");
	assert.ok(notice && notice.length === 1);
	const parsed = JSON.parse(notice![0]!.data) as Record<string, unknown>;
	assert.equal(parsed["id"], "chatcmpl-1");
	assert.equal(parsed["object"], "chat.completion.chunk");
	const delta = (parsed["choices"] as Record<string, unknown>[])[0]!["delta"] as Record<string, unknown>;
	assert.match(String(delta["reasoning_content"]), /upstream stalled.*retrying/);

	const answered = t.stream(ctx);
	answered.push(chunk({ reasoning_content: "thinking" }));
	answered.push(chunk({ content: "hi" }));
	assert.equal(answered.replayNotice?.("x"), null);

	const toolCalled = t.stream(ctx);
	toolCalled.push(chunk({ tool_calls: [{ index: 0, id: "c1", function: { name: "bash", arguments: "{" } }] }));
	assert.equal(toolCalled.replayNotice?.("x"), null);
});

// ---------- claude request ----------

test("openai-chat -> anthropic request translation", () => {
	const t = translator("anthropic");
	const body = load("request-basic.json");
	const out = t.request(body, { model: "claude-sonnet-4-5-20250929", stream: true, clientRequest: body }) as Record<string, unknown>;
	assert.equal(out["model"], "claude-sonnet-4-5-20250929");
	assert.equal(out["stream"], true);
	assert.equal(out["max_tokens"], 1024);
	assert.deepEqual(out["stop_sequences"], ["\n\n"]);
	// system + developer become system blocks
	const system = out["system"] as Record<string, unknown>[];
	assert.equal(system.length, 2); // system + developer messages
	assert.equal(system[0]["text"], "You are a helpful assistant.");
	assert.equal(system[1]["text"], "Be terse.");
	// reasoning_effort high on non-adaptive model -> budget thinking
	const thinking = out["thinking"] as Record<string, unknown>;
	assert.equal(thinking["type"], "enabled");
	assert.equal(thinking["budget_tokens"], 24576);
	// messages: user content image -> image part; tool result -> tool_result
	const messages = out["messages"] as Record<string, unknown>[];
	const roles = messages.map((m) => m["role"]);
	assert.deepEqual(roles.filter((r) => r === "user" || r === "assistant" || r === "tool").slice(0, 4), ["user", "assistant", "user"]);
	const toolMsg = messages.find((m) => Array.isArray(m["content"]) && (m["content"] as Record<string, unknown>[])[0]?.["type"] === "tool_result");
	assert.ok(toolMsg, "tool_result message present");
	// assistant tool_calls -> tool_use
	const assistantMsg = messages.find((m) => m["role"] === "assistant");
	const aContent = assistantMsg!["content"] as Record<string, unknown>[];
	const toolUse = aContent.find((p) => p["type"] === "tool_use");
	assert.ok(toolUse);
	assert.equal(toolUse!["name"], "get_weather");
	assert.deepEqual(toolUse!["input"], { city: "Paris" });
	// tools mapped
	const tools = out["tools"] as Record<string, unknown>[];
	assert.equal(tools[0]["name"], "get_weather");
	assert.deepEqual((tools[0]["input_schema"] as Record<string, unknown>)["type"], "object");
	// parallel_tool_calls false -> disable_parallel_tool_use
	const tc = out["tool_choice"] as Record<string, unknown>;
	assert.equal(tc["disable_parallel_tool_use"], true);
});

// ---------- claude response ----------

test("anthropic non-stream response -> chat.completion", () => {
	const t = translator("anthropic");
	const resp = t.response(load("claude-messages-response.json"), { ...ctxNonStream, clientRequest: { model: "m", messages: [] } });
	const body = resp.body as Record<string, unknown>;
	assert.equal(body["object"], "chat.completion");
	const choices = body["choices"] as Record<string, unknown>[];
	const message = choices[0]["message"] as Record<string, unknown>;
	assert.equal(message["role"], "assistant");
	assert.equal(message["content"], "Hello there!");
	assert.equal(message["reasoning_content"], "Let me think.");
	const toolCalls = message["tool_calls"] as Record<string, unknown>[];
	assert.equal(toolCalls.length, 1);
	assert.equal((toolCalls[0]["function"] as Record<string, unknown>)["name"], "get_weather");
	assert.equal(choices[0]["finish_reason"], "tool_calls");
	const usage = body["usage"] as Record<string, unknown>;
	assert.equal(usage["prompt_tokens"], 18); // 10 + 5 cache creation + 3 cache read
	assert.equal(usage["completion_tokens"], 25);
	assert.equal(usage["total_tokens"], 43);
	assert.deepEqual(resp.usage, { protocol: "anthropic", usage: load("claude-messages-response.json")["usage"] });
});

test("anthropic stream -> chat.completion.chunk events", () => {
	const t = translator("anthropic");
	const st = t.stream({ ...ctx, clientRequest: { model: "m", messages: [], tools: [{ type: "function", function: { name: "get_weather" } }] } });
	const events = sseEventsFromText(loadText("claude-sse-stream.txt"));
	const emitted: Record<string, unknown>[] = [];
	for (const e of events) {
		for (const out of st.push(e)) {
			emitted.push(JSON.parse(out.data));
		}
	}
	const end = st.finish();
	assert.equal(end.terminated, true);
	// content deltas
	const textChunk = emitted.find((c) => (c["choices"] as Record<string, unknown>[])[0]?.["delta"] && ((c["choices"] as Record<string, unknown>[])[0]["delta"] as Record<string, unknown>)["content"] === "Hello");
	assert.ok(textChunk, "text delta emitted");
	// tool call assembled at content_block_stop
	const toolChunk = emitted.find((c) => {
		const d = ((c["choices"] as Record<string, unknown>[])[0]?.["delta"] ?? {}) as Record<string, unknown>;
		return Array.isArray(d["tool_calls"]);
	});
	assert.ok(toolChunk, "tool_calls chunk emitted");
	const tc = (((toolChunk!["choices"] as Record<string, unknown>[])[0]["delta"] as Record<string, unknown>)["tool_calls"] as Record<string, unknown>[])[0];
	assert.equal((tc["function"] as Record<string, unknown>)["name"], "get_weather");
	assert.equal((tc["function"] as Record<string, unknown>)["arguments"], "{\"city\":\"Paris\"}");
	// finish reason tool_calls on message_delta
	const finishChunk = emitted.find((c) => ((c["choices"] as Record<string, unknown>[])[0]?.["finish_reason"]) === "tool_calls");
	assert.ok(finishChunk);
	// trailing usage chunk with empty choices
	const usageChunk = emitted.find((c) => Array.isArray(c["choices"]) && (c["choices"] as unknown[]).length === 0);
	assert.ok(usageChunk, "trailing usage chunk");
	assert.ok(end.events.some((e) => e.data === "[DONE]"));
	assert.equal(end.usage !== null && (end.usage as { protocol: string }).protocol, "anthropic");
});

test("anthropic stream truncation without message_stop", () => {
	const t = translator("anthropic");
	const st = t.stream({ ...ctx, clientRequest: { model: "m", messages: [] } });
	st.push({ event: "message_start", data: JSON.stringify({ type: "message_start", message: { id: "m1", model: "claude-x", usage: { input_tokens: 1, output_tokens: 1 } } }) });
	const end = st.finish();
	assert.equal(end.terminated, false);
	assert.equal(end.events.length, 0);
});

test("Claude thinking usage appears in JSON and streaming Chat completions only when reported", () => {
	const t = translator("anthropic");
	for (const thinking of [undefined, 0, 3]) {
		const usage = { input_tokens: 5, output_tokens: 7, ...(thinking === undefined ? {} : { output_tokens_details: { thinking_tokens: thinking } }) };
		const expected = thinking === undefined ? undefined : { reasoning_tokens: thinking };
		const message = { type: "message", id: "msg_1", model: "claude-test", content: [{ type: "text", text: "Hi" }], stop_reason: "end_turn", usage };
		const json = t.response(message, ctxNonStream).body as { usage: Record<string, unknown> };
		assert.deepEqual(json.usage.completion_tokens_details, expected);
		assert.equal(json.usage.completion_tokens, 7);
		const stream = t.stream(ctx);
		stream.push({ event: "message_start", data: JSON.stringify({ type: "message_start", message }) });
		stream.push({ event: "message_delta", data: JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }) });
		const tail = stream.push({ event: "message_stop", data: '{"type":"message_stop"}' });
		const trailing = JSON.parse(tail[0]!.data).usage;
		assert.deepEqual(trailing.completion_tokens_details, expected);
		assert.equal(trailing.completion_tokens, 7);
	}
});

// ---------- gemini request ----------

test("openai-chat -> gemini request translation", () => {
	const t = translator("gemini");
	const body = { ...load("request-basic.json"), parallel_tool_calls: true };
	const out = t.request(body, { model: "gemini-2.5-flash", stream: true, clientRequest: body }) as Record<string, unknown>;
	assert.equal(out["model"], "gemini-2.5-flash");
	const contents = out["contents"] as Record<string, unknown>[];
	assert.ok(contents.length >= 2);
	// first content: user with text + inlineData image
	const first = contents[0];
	assert.equal(first["role"], "user");
	const parts = first["parts"] as Record<string, unknown>[];
	const inline = parts.find((p) => p["inlineData"] !== undefined);
	assert.ok(inline, "inlineData part present");
	assert.equal((inline!["inlineData"] as Record<string, unknown>)["mime_type"], "image/png");
	// system instruction from leading system messages
	const sys = out["systemInstruction"] as Record<string, unknown> | undefined;
	// system+developer were first messages before user -> systemInstruction
	assert.ok(sys, "systemInstruction present");
	// assistant tool_calls -> model content functionCall; tool result -> functionResponse user content
	const modelContent = contents.find((c) => c["role"] === "model");
	assert.ok(modelContent, "model content present");
	const fc = (modelContent!["parts"] as Record<string, unknown>[]).find((p) => p["functionCall"] !== undefined);
	assert.ok(fc, "functionCall part");
	assert.equal(((fc!["functionCall"] as Record<string, unknown>)["name"]), "get_weather");
	const fr = contents.flatMap((c) => (c["parts"] as Record<string, unknown>[])).find((p) => p["functionResponse"] !== undefined);
	assert.ok(fr, "functionResponse part");
	// tool declarations + toolConfig
	const tools = out["tools"] as Record<string, unknown>[];
	const fnTool = tools.find((t) => t["functionDeclarations"] !== undefined);
	assert.ok(fnTool);
	const decl = (fnTool!["functionDeclarations"] as Record<string, unknown>[])[0];
	assert.equal(decl["name"], "get_weather");
	assert.ok(decl["parametersJsonSchema"], "parameters renamed to parametersJsonSchema");
	const fcc = ((out["toolConfig"] as Record<string, unknown>)["functionCallingConfig"] ?? {}) as Record<string, unknown>;
	assert.equal(fcc["mode"], "AUTO");
	// safety settings attached
	assert.ok(Array.isArray(out["safetySettings"]));
});

test("Gemini rejects serial Chat tool use rather than disabling tools", () => {
	const t = translator("gemini");
	const body = load("request-basic.json");
	assert.throws(() => t.request(body, ctx), /parallel_tool_calls/);
	assert.throws(() => t.request({ ...body, tool_choice: "required" }, ctx), /parallel_tool_calls/);
	const disabled = t.request({ ...body, tool_choice: "none" }, ctx) as { toolConfig: { functionCallingConfig: { mode: string } } };
	assert.equal(disabled.toolConfig.functionCallingConfig.mode, "NONE");
	const noTools = t.request({ ...body, tools: [], tool_choice: undefined }, ctx) as { toolConfig?: unknown };
	assert.equal(noTools.toolConfig, undefined);
});

// ---------- gemini response ----------

test("gemini non-stream response -> chat.completion", () => {
	const t = translator("gemini");
	const resp = t.response(load("gemini-response.json"), { ...ctxNonStream, clientRequest: { model: "m", messages: [] } });
	const body = resp.body as Record<string, unknown>;
	assert.equal(body["object"], "chat.completion");
	assert.equal(body["model"], "gemini-2.5-flash");
	const choices = body["choices"] as Record<string, unknown>[];
	const message = choices[0]["message"] as Record<string, unknown>;
	assert.equal(message["content"], "Hello ");
	const toolCalls = message["tool_calls"] as Record<string, unknown>[];
	assert.equal(toolCalls.length, 1);
	assert.equal((toolCalls[0]["function"] as Record<string, unknown>)["name"], "get_weather");
	assert.equal(choices[0]["finish_reason"], "tool_calls");
	const usage = body["usage"] as Record<string, unknown>;
	assert.equal(usage["prompt_tokens"], 10);
	assert.equal(usage["completion_tokens"], 25); // 20 + 5 thoughts
	assert.equal(usage["total_tokens"], 35);
	assert.deepEqual((usage["completion_tokens_details"] as Record<string, unknown>)["reasoning_tokens"], 5);
	assert.deepEqual(resp.usage, { protocol: "gemini", usage: load("gemini-response.json")["usageMetadata"] });
});

test("gemini stream -> chat.completion.chunk with partialArgs tool call", () => {
	const t = translator("gemini");
	const st = t.stream({ ...ctx, clientRequest: { model: "m", messages: [] } });
	const events = sseEventsFromText(loadText("gemini-sse-stream.txt"));
	const emitted: Record<string, unknown>[] = [];
	for (const e of events) {
		for (const out of st.push(e)) {
			emitted.push(JSON.parse(out.data));
		}
	}
	const end = st.finish();
	assert.equal(end.terminated, true);
	// text deltas
	const contents = emitted.map((c) => (((c["choices"] as Record<string, unknown>[])[0]?.["delta"] ?? {}) as Record<string, unknown>)["content"]).filter(Boolean);
	assert.deepEqual(contents, ["Hel", "lo"]);
	// tool call chunks carry partial arguments
	const toolChunks = emitted.filter((c) => {
		const d = ((c["choices"] as Record<string, unknown>[])[0]?.["delta"] ?? {}) as Record<string, unknown>;
		return Array.isArray(d["tool_calls"]) && (d["tool_calls"] as unknown[]).length > 0;
	});
	assert.ok(toolChunks.length >= 1, "tool call deltas emitted");
	const firstTool = ((toolChunks[0]["choices"] as Record<string, unknown>[])[0]["delta"] as Record<string, unknown>)["tool_calls"] as Record<string, unknown>[];
	assert.equal((firstTool[0]["function"] as Record<string, unknown>)["name"], "get_weather");
	// terminal chunk with finish_reason stop and usage
	const terminal = emitted.find((c) => {
		const ch = (c["choices"] as Record<string, unknown>[])[0];
		return ch !== undefined && ch["finish_reason"] !== null && ch["finish_reason"] !== undefined;
	});
	assert.ok(terminal, "terminal finish chunk");
	assert.equal(((terminal!["choices"] as Record<string, unknown>[])[0])["finish_reason"], "tool_calls");
	assert.ok(terminal!["usage"], "usage on terminal chunk");
	assert.ok(end.events.some((e) => e.data === "[DONE]"));
	assert.equal((end.usage as { protocol: string }).protocol, "gemini");
});

test("gemini stream truncation: finishReason without usage stays unterminated", () => {
	const t = translator("gemini");
	const st = t.stream({ ...ctx, clientRequest: { model: "m", messages: [] } });
	// candidate with finishReason but no usageMetadata -> not terminal
	st.push({ event: null, data: JSON.stringify({ candidates: [{ index: 0, finishReason: "STOP" }] }) });
	const end = st.finish();
	assert.equal(end.terminated, false);
});

function toolRequest(name: string) {
	return { model: ctx.model, messages: [{ role: "user", content: "Check the weather" }], tools: [{ type: "function", function: { name } }] };
}

for (const [target, jsonFixture, streamFixture] of [
	["anthropic", "claude-messages-response.json", "claude-sse-stream.txt"],
	["gemini", "gemini-response.json", "gemini-sse-stream.txt"],
]) {
	test(`${target} JSON restores names for interleaved Chat requests`, () => {
		const t = translator(target);
		// Both distinct names map to get_weather upstream.
		const a = toolRequest("get/weather");
		const b = toolRequest("get weather");
		t.request(a, { ...ctxNonStream, clientRequest: a });
		t.request(b, { ...ctxNonStream, clientRequest: b });
		const names = [a, b].map((clientRequest) => {
			const { body } = t.response(load(jsonFixture), { ...ctxNonStream, clientRequest });
			return get(body, "choices.0.message.tool_calls.0.function.name");
		});
		assert.deepEqual(names, ["get/weather", "get weather"]);
	});

	test(`${target} Chat streams restore names across interleaving and retry`, () => {
		const t = translator(target);
		const a = toolRequest("get/weather");
		const b = toolRequest("get weather");
		t.request(a, { ...ctx, clientRequest: a });
		t.request(b, { ...ctx, clientRequest: b });
		const firstAttempt = t.stream({ ...ctx, clientRequest: a });
		assert.equal(firstAttempt.finish().terminated, false);

		// The pipeline translates the request once, then creates a stream per attempt.
		const other = t.stream({ ...ctx, clientRequest: b });
		const retry = t.stream({ ...ctx, clientRequest: a });
		const events = sseEventsFromText(loadText(streamFixture));
		const names = [retry, other].map((stream) => {
			const names = new Set<string>();
			for (const event of events) {
				for (const { data } of stream.push(event)) {
					const name = get(JSON.parse(data), "choices.0.delta.tool_calls.0.function.name");
					if (typeof name === "string") names.add(name);
				}
			}
			return [...names];
		});
		assert.deepEqual(names, [["get/weather"], ["get weather"]]);
	});
}
