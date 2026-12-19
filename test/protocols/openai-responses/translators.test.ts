import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { SseEvent } from "../../../src/protocols/sse.ts";
import { arr, rec, type Rec } from "../../../src/protocols/openai-responses/util.ts";
import { responsesTranslators } from "../../../src/protocols/openai-responses/index.ts";

const fixture = (name: string): unknown =>
	JSON.parse(readFileSync(new URL(`../../fixtures/protocols/openai-responses/${name}`, import.meta.url), "utf8"));

const sseLines = (name: string): SseEvent[] =>
	readFileSync(new URL(`../../fixtures/protocols/openai-responses/${name}`, import.meta.url), "utf8")
		.split(/\r?\n\r?\n/)
		.map((block) => block.trim())
		.filter((block) => block !== "")
		.map((block) => {
			const lines = block.split(/\r?\n/);
			const event = lines.find((line) => line.startsWith("event: "))?.slice(7) ?? null;
			const data = lines
				.filter((line) => line.startsWith("data: "))
				.map((line) => line.slice(6))
				.join("\n");
			return { event, data };
		});

const byTarget = new Map(responsesTranslators.map((translator) => [translator.to, translator]));
const request = fixture("request.json");
const ctx = { model: "upstream-model", stream: true, clientRequest: request };
const types = (events: SseEvent[]): string[] =>
	events.map((event) => {
		try {
			return String((JSON.parse(event.data) as Rec).type ?? event.event ?? "");
		} catch {
			return event.data;
		}
	});

test("exports four Responses translators", () => {
	assert.equal(responsesTranslators.length, 4);
	assert.deepEqual(
		responsesTranslators.map((translator) => `${translator.from}->${translator.to}`),
		["openai-responses->openai-responses", "openai-responses->openai-chat", "openai-responses->anthropic", "openai-responses->gemini"],
	);
});

test("passthrough detects terminal events and usage", () => {
	const translator = byTarget.get("openai-responses");
	assert.ok(translator);
	const stream = translator.stream(ctx);
	const terminal = {
		event: "response.completed",
		data: JSON.stringify({ type: "response.completed", response: { usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } } }),
	};
	assert.equal(stream.push(terminal).length, 1);
	const end = stream.finish();
	assert.equal(end.terminated, true);
	assert.deepEqual(end.usage, { protocol: "openai-responses", usage: { input_tokens: 3, output_tokens: 4, total_tokens: 7 } });
});

test("passthrough reports truncation without terminal event", () => {
	const translator = byTarget.get("openai-responses");
	assert.ok(translator);
	const stream = translator.stream(ctx);
	stream.push({ event: "response.output_text.delta", data: JSON.stringify({ type: "response.output_text.delta", delta: "hi" }) });
	const end = stream.finish();
	assert.equal(end.terminated, false);
	assert.equal(end.usage, null);
});

test("stateless Responses adapters reject tool allowlists and continuation without widening or dropping them", () => {
	const tools = ["lookup", "format"].map((name) => ({ type: "function", name }));
	const tool_choice = { type: "allowed_tools", mode: "required", tools: [tools[0]] };
	for (const target of ["openai-chat", "anthropic", "gemini"] as const) {
		const translator = byTarget.get(target)!;
		assert.throws(() => translator.request({ input: "hi", tools, tool_choice }, ctx), /allowed_tools/, target);
		assert.throws(() => translator.request({ input: "hi", previous_response_id: "resp_1" }, ctx), /previous_response_id/, target);
	}
	const native = byTarget.get("openai-responses")!.request({ input: "hi", tools, tool_choice, previous_response_id: "resp_1" }, ctx) as Rec;
	assert.equal(native.previous_response_id, "resp_1");
	assert.deepEqual(native.tool_choice, tool_choice);
});

test("Responses serial tool use is enforced or rejected", () => {
	const body = { input: "hi", tools: [{ type: "function", name: "lookup" }], parallel_tool_calls: false };
	const chat = byTarget.get("openai-chat")!.request(body, ctx) as Rec;
	assert.equal(chat.parallel_tool_calls, false);
	const anthropic = byTarget.get("anthropic")!.request(body, ctx) as Rec;
	assert.deepEqual(anthropic.tool_choice, { type: "auto", disable_parallel_tool_use: true });
	assert.throws(() => byTarget.get("gemini")!.request(body, ctx), /parallel_tool_calls/);
});

test("openai-chat request maps instructions, input, tools, choice and reasoning", () => {
	const translator = byTarget.get("openai-chat");
	assert.ok(translator);
	const body = translator.request(request, ctx) as Rec;
	assert.equal(body.model, "upstream-model");
	assert.equal(body.stream, true);
	assert.equal(body.max_tokens, 1024);
	assert.equal(body.reasoning_effort, "medium");
	const messages = body.messages as Rec[];
	assert.deepEqual(messages[0], { role: "system", content: "You are Codex." });
	assert.equal(messages[1].role, "user");
	assert.equal(messages[2].role, "assistant");
	assert.equal(messages[3].role, "tool");
	assert.equal((body.tools as Rec[]).length, 1);
	assert.equal(body.tool_choice, "auto");
});

test("openai-chat response and stream translate terminal usage", () => {
	const translator = byTarget.get("openai-chat");
	assert.ok(translator);
	const nonStream = translator.response(fixture("chat-response.json"), { ...ctx, stream: false });
	const response = nonStream.body as Rec;
	assert.equal(response.status, "completed");
	assert.equal((response.output as Rec[]).length, 3);
	assert.equal(nonStream.usage?.protocol, "openai-chat");

	const stream = translator.stream(ctx);
	const emitted: SseEvent[] = [];
	for (const event of sseLines("chat-stream.txt")) emitted.push(...stream.push(event));
	const streamTypes = types(emitted);
	assert.ok(streamTypes.includes("response.created"));
	assert.ok(streamTypes.includes("response.output_item.added"));
	assert.ok(streamTypes.includes("response.output_text.delta"));
	assert.ok(streamTypes.includes("response.function_call_arguments.delta"));
	assert.equal(streamTypes.at(-1), "response.completed");
	const end = stream.finish();
	assert.equal(end.terminated, true);
	assert.equal(end.usage?.protocol, "openai-chat");
});

test("Chat finish reasons determine Responses incomplete status in JSON, DONE and EOF", () => {
	const translator = byTarget.get("openai-chat")!;
	for (const [finish_reason, reason] of [["length", "max_output_tokens"], ["max_tokens", "max_output_tokens"], ["content_filter", "content_filter"]]) {
		const json = translator.response({ choices: [{ message: { content: "partial" }, finish_reason }] }, ctx).body as Rec;
		assert.equal(json.status, "incomplete");
		assert.deepEqual(json.incomplete_details, { reason });
		for (const done of [true, false]) {
			const stream = translator.stream(ctx);
			stream.push({ event: null, data: '{"choices":[{"delta":{"content":"partial"}}]}' });
			stream.push({ event: null, data: JSON.stringify({ choices: [{ delta: {}, finish_reason }] }) });
			const terminal = (done ? stream.push({ event: null, data: "[DONE]" }) : stream.finish().events).at(-1)!;
			assert.equal(terminal.event, "response.incomplete");
			const { response } = JSON.parse(terminal.data);
			assert.equal(response.status, "incomplete");
			assert.deepEqual(response.incomplete_details, { reason });
			assert.equal(stream.finish().terminated, true);
		}
	}
});

test("openai-chat stream reports truncation without finish or DONE", () => {
	const translator = byTarget.get("openai-chat");
	assert.ok(translator);
	const stream = translator.stream(ctx);
	stream.push({ event: null, data: JSON.stringify({ choices: [{ delta: { content: "partial" } }] }) });
	const end = stream.finish();
	assert.equal(end.terminated, false);
});

test("anthropic request maps system, messages, tools and thinking", () => {
	const translator = byTarget.get("anthropic");
	assert.ok(translator);
	const body = translator.request(request, ctx) as Rec;
	assert.equal(body.model, "upstream-model");
	assert.equal(body.stream, true);
	assert.equal(body.max_tokens, 1024);
	assert.deepEqual(body.system, [{ type: "text", text: "You are Codex." }]);
	const messages = body.messages as Rec[];
	assert.equal(messages[0].role, "user");
	assert.equal(messages[1].role, "assistant");
	assert.equal(messages[2].role, "user");
	assert.equal((messages[1].content as Rec[])[0].type, "thinking");
	assert.equal((messages[1].content as Rec[])[1].type, "tool_use");
	assert.equal((messages[2].content as Rec[])[0].type, "tool_result");
	assert.equal((body.tools as Rec[]).length, 1);
	assert.deepEqual(body.thinking, { type: "adaptive" });
	assert.deepEqual(body.output_config, { effort: "medium" });
});

test("anthropic response and stream translate terminal usage", () => {
	const translator = byTarget.get("anthropic");
	assert.ok(translator);
	const nonStream = translator.response(fixture("anthropic-response.json"), { ...ctx, stream: false });
	const response = nonStream.body as Rec;
	assert.equal(response.status, "completed");
	assert.equal((response.output as Rec[]).length, 3);
	assert.equal(nonStream.usage?.protocol, "anthropic");

	const stream = translator.stream(ctx);
	const emitted: SseEvent[] = [];
	for (const event of sseLines("anthropic-stream.txt")) emitted.push(...stream.push(event));
	const streamTypes = types(emitted);
	assert.equal(streamTypes[0], "response.created");
	assert.equal(streamTypes[1], "response.in_progress");
	assert.ok(streamTypes.includes("response.reasoning_summary_text.delta"));
	assert.ok(streamTypes.includes("response.output_text.delta"));
	assert.ok(streamTypes.includes("response.function_call_arguments.delta"));
	assert.equal(streamTypes.at(-1), "response.completed");
	const end = stream.finish();
	assert.equal(end.terminated, true);
	assert.equal(end.usage?.protocol, "anthropic");
});

test("anthropic stream reports truncation without message_stop", () => {
	const translator = byTarget.get("anthropic");
	assert.ok(translator);
	const stream = translator.stream(ctx);
	stream.push({ event: "message_start", data: JSON.stringify({ type: "message_start", message: { id: "msg", usage: { input_tokens: 1 } } }) });
	const end = stream.finish();
	assert.equal(end.terminated, false);
});

test("anthropic stream replays upstream tool_search_disabled stream fixture", () => {
	const translator = byTarget.get("anthropic");
	assert.ok(translator);
	const upstream = fixture("anthropic-upstream-cases.json") as { stream: string[] };
	const stream = translator.stream(ctx);
	const emitted: SseEvent[] = [];
	for (const line of upstream.stream) {
		const data = line.startsWith("data: ") ? line.slice(6) : line;
		emitted.push(...stream.push({ event: null, data }));
	}
	const streamTypes = types(emitted);
	assert.equal(streamTypes.at(-1), "response.completed");
	const completed = emitted.at(-1);
	assert.ok(completed);
	const response = (JSON.parse(completed.data) as Rec).response as Rec;
	assert.equal((response.output as Rec[]).length, 3);
	const end = stream.finish();
	assert.equal(end.terminated, true);
	assert.equal(end.usage?.protocol, "anthropic");
});

test("gemini request maps contents, system instruction, tools and thinking", () => {
	const translator = byTarget.get("gemini");
	assert.ok(translator);
	const body = translator.request(request, ctx) as Rec;
	const contents = body.contents as Rec[];
	assert.equal(contents[0].role, "user");
	assert.equal(contents[1].role, "model");
	assert.equal(contents[2].role, "user");
	assert.deepEqual(body.systemInstruction, { parts: [{ text: "You are Codex." }] });
	assert.equal((body.tools as Rec[]).length, 1);
	assert.deepEqual((body.toolConfig as Rec).functionCallingConfig, { mode: "AUTO" });
	assert.equal((body.generationConfig as Rec).maxOutputTokens, 1024);
	assert.deepEqual((body.generationConfig as Rec).thinkingConfig, { thinkingLevel: "medium" });
});

test("gemini response and stream translate terminal usage", () => {
	const translator = byTarget.get("gemini");
	assert.ok(translator);
	const nonStream = translator.response(fixture("gemini-response.json"), { ...ctx, stream: false });
	const response = nonStream.body as Rec;
	assert.equal(response.status, "completed");
	assert.equal((response.output as Rec[]).length, 3);
	assert.equal(nonStream.usage?.protocol, "gemini");

	const stream = translator.stream(ctx);
	const emitted: SseEvent[] = [];
	for (const event of sseLines("gemini-stream.txt")) emitted.push(...stream.push(event));
	const streamTypes = types(emitted);
	assert.equal(streamTypes[0], "response.created");
	assert.ok(streamTypes.includes("response.reasoning_summary_text.delta"));
	assert.ok(streamTypes.includes("response.output_text.delta"));
	assert.ok(streamTypes.includes("response.function_call_arguments.delta"));
	assert.equal(streamTypes.at(-1), "response.completed");
	const end = stream.finish();
	assert.equal(end.terminated, true);
	assert.equal(end.usage?.protocol, "gemini");
});

test("gemini stream reports truncation without finishReason", () => {
	const translator = byTarget.get("gemini");
	assert.ok(translator);
	const stream = translator.stream(ctx);
	stream.push({ event: null, data: JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] }) });
	const end = stream.finish();
	assert.equal(end.terminated, false);
});

for (const [target, fixturePrefix] of [["openai-chat", "chat"], ["anthropic", "anthropic"], ["gemini", "gemini"]] as const) {
	test(`${target} Responses echoes metadata across fresh contexts`, () => {
		const translator = byTarget.get(target);
		assert.ok(translator);
		const metadata = { trace: "client-request" };
		const clientRequest = { model: ctx.model, input: "hello", metadata };
		const nonStreamCtx = { model: ctx.model, stream: false, clientRequest };
		translator.request(clientRequest, nonStreamCtx);
		const { body } = translator.response(fixture(`${fixturePrefix}-response.json`), { ...nonStreamCtx });
		const streamCtx = { ...nonStreamCtx, stream: true };
		translator.request(clientRequest, streamCtx);
		const stream = translator.stream({ ...streamCtx });
		const emitted = sseLines(`${fixturePrefix}-stream.txt`).flatMap((event) => stream.push(event));
		const responseEvents = emitted.filter(({ event }) => event === "response.created" || event === "response.completed");
		assert.deepEqual(responseEvents.map(({ event }) => event), ["response.created", "response.completed"]);
		assert.deepEqual(
			[rec(body).metadata, ...responseEvents.map(({ data }) => rec(rec(JSON.parse(data)).response).metadata)],
			[metadata, metadata, metadata],
		);
	});
}

test("Gemini Responses restores sanitized tool names across fresh contexts", () => {
	const translator = byTarget.get("gemini");
	assert.ok(translator);
	const clientRequest = { model: ctx.model, input: "hello", tools: [{ type: "function", name: "calendar/create event" }] };
	const nonStreamCtx = { model: ctx.model, stream: false, clientRequest };
	translator.request(clientRequest, nonStreamCtx);
	const { body } = translator.response(fixture("gemini-response.json"), { ...nonStreamCtx });
	const streamCtx = { ...nonStreamCtx, stream: true };
	translator.request(clientRequest, streamCtx);
	const stream = translator.stream({ ...streamCtx });
	const emitted = sseLines("gemini-stream.txt").flatMap((event) => stream.push(event));
	const completed = emitted.find(({ event }) => event === "response.completed");
	assert.ok(completed);
	const toolName = (response: unknown) => arr(rec(response).output).map(rec).find(({ type }) => type === "function_call")?.name;
	assert.deepEqual(
		[toolName(body), toolName(rec(JSON.parse(completed.data)).response)],
		["calendar/create event", "calendar/create event"],
	);
});

test("Gemini Responses restores namespaced function calls for replay", () => {
	const translator = byTarget.get("gemini");
	assert.ok(translator);
	const tools = [{ type: "namespace", name: "calendar__", tools: [{ type: "function", name: "create_event" }] }];
	const clientRequest = { input: "Book a meeting", tools };
	const { body } = translator.response({ candidates: [{ content: { parts: [
		{ functionCall: { id: "call-1", name: "calendar__create_event", args: { day: "Monday" } } },
	] }, finishReason: "STOP" }] }, { ...ctx, stream: false, clientRequest });
	const call = rec(arr(rec(body).output)[0]);
	assert.equal(call.name, "create_event");
	assert.equal(call.namespace, "calendar__");
	const replay = rec(translator.request({ tools, input: [call, { type: "function_call_output", call_id: "call-1", output: "booked" }] }, ctx));
	const calls = arr(replay.contents).flatMap((content) => arr(rec(content).parts));
	assert.deepEqual(calls.map((part) => rec(rec(part).functionCall ?? rec(part).functionResponse).name), ["calendar__create_event", "calendar__create_event"]);
});

test("openai-chat and gemini Responses translators handle Responses audio_url parts", () => {
	const audioReq = {
		model: ctx.model,
		input: [{
			type: "message",
			role: "user",
			content: [
				{ type: "input_text", text: "Transcribe" },
				{ type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQzAw==" },
				{ type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
			],
		}],
	};
	const chat = rec(byTarget.get("openai-chat")!.request(audioReq, ctx));
	assert.deepEqual(arr(chat.messages)[0], {
		role: "user",
		content: [
			{ type: "text", text: "Transcribe" },
			{ type: "input_audio", input_audio: { data: "SUQzAw==", format: "mp3" } },
			{ type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
		],
	});
	const gemini = rec(byTarget.get("gemini")!.request(audioReq, ctx));
	assert.deepEqual(arr(gemini.contents)[0], {
		role: "user",
		parts: [
			{ text: "Transcribe" },
			{ inlineData: { mimeType: "audio/mpeg", data: "SUQzAw==" } },
			{ inlineData: { mimeType: "audio/wav", data: "UklGRg==" } },
		],
	});
});
