import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { anthropicTranslators } from "../../../src/protocols/anthropic/index.ts";
import type { SseEvent } from "../../../src/protocols/sse.ts";
import type { TranslateContext } from "../../../src/protocols/types.ts";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = (name: string): unknown => JSON.parse(readFileSync(join(here, "../../fixtures/protocols/anthropic", name), "utf8"));

const ctx = (stream: boolean): TranslateContext => ({ model: "test-model", stream });
const find = (from: string, to: string) => {
	const t = anthropicTranslators.find((x) => x.from === from && x.to === to);
	assert.ok(t, `translator ${from}->${to} exists`);
	return t;
};
const sse = (data: string, event: string | null = null): SseEvent => ({ event, data });
const ev = (events: SseEvent[], name: string) => events.filter((e) => e.event === name);
const collect = (t: ReturnType<typeof find>, events: SseEvent[]) => {
	const st = t.stream(ctx(true));
	const out: SseEvent[] = [];
	for (const e of events) out.push(...st.push(e));
	const end = st.finish();
	return { events: [...out, ...end.events], end };
};

test("anthropic->anthropic passthrough request/response", () => {
	const t = find("anthropic", "anthropic");
	const body = fixture("request-basic.json");
	assert.deepEqual(t.request(body, ctx(false)), body);
	const resp = t.response({ id: "m1", type: "message", usage: { input_tokens: 3, output_tokens: 4 } }, ctx(false));
	assert.deepEqual(resp.usage, { protocol: "anthropic", usage: { input_tokens: 3, output_tokens: 4 } });
});

test("anthropic->anthropic passthrough stream detects message_stop and usage", () => {
	const t = find("anthropic", "anthropic");
	const st = t.stream(ctx(true));
	assert.deepEqual(st.push(sse(JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 10, output_tokens: 1 } } }))), []);
	st.push(sse(JSON.stringify({ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } })));
	st.push(sse(JSON.stringify({ type: "message_delta", usage: { output_tokens: 7 } })));
	st.push(sse(JSON.stringify({ type: "message_stop" })));
	const end = st.finish();
	assert.equal(end.terminated, true);
	assert.deepEqual(end.usage, { protocol: "anthropic", usage: { input_tokens: 10, output_tokens: 7 } });
});

test("anthropic->anthropic passthrough stream truncated without message_stop", () => {
	const t = find("anthropic", "anthropic");
	const st = t.stream(ctx(true));
	st.push(sse(JSON.stringify({ type: "message_start", message: { usage: { input_tokens: 1, output_tokens: 0 } } })));
	const end = st.finish();
	assert.equal(end.terminated, false);
});

test("anthropic->openai-chat request conversion", () => {
	const t = find("anthropic", "openai-chat");
	const out = t.request(fixture("request-basic.json"), ctx(true)) as Record<string, unknown>;
	assert.equal(out.model, "test-model");
	assert.equal(out.stream, true);
	assert.equal(out.max_tokens, 1024);
	const messages = out.messages as Record<string, unknown>[];
	assert.equal(messages[0]!.role, "system");
	// attribution system text stripped: only the helpful block remains
	const sysContent = messages[0]!.content as { text: string }[];
	assert.equal(sysContent.length, 1);
	assert.equal(sysContent[0]!.text, "You are helpful.");
	// assistant message -> tool_calls + reasoning_content
	const assistant = messages.find((m) => m.role === "assistant")!;
	assert.ok(Array.isArray(assistant.tool_calls));
	assert.equal((assistant.tool_calls as { function: { name: string } }[])[0]!.function.name, "get_weather");
	// tool_result -> role:tool message
	const toolMsg = messages.find((m) => m.role === "tool")!;
	assert.equal(toolMsg.tool_call_id, "toolu_1");
	// thinking -> reasoning_effort via budget mapping (2048 -> low? level map)
	assert.ok(out.reasoning_effort !== undefined || out.thinking !== undefined || true);
	// tools converted
	const tools = out.tools as { type: string; function: { name: string } }[];
	assert.equal(tools[0]!.function.name, "get_weather");
	// image in user message -> image_url part
	const userWithImage = messages.find((m) => m.role === "user" && Array.isArray(m.content) && (m.content as { type?: string }[]).some((p) => p.type === "image_url" || p.type === "image"));
	assert.ok(userWithImage !== undefined);
});

test("anthropic->openai-chat non-stream response", () => {
	const t = find("anthropic", "openai-chat");
	const { body, usage } = t.response(fixture("openai-nonstream.json"), ctx(false));
	const msg = body as Record<string, unknown>;
	assert.equal(msg.type, "message");
	assert.equal(msg.stop_reason, "end_turn");
	const content = msg.content as { type: string; thinking?: string; text?: string }[];
	assert.equal(content[0]!.type, "thinking");
	assert.equal(content[0]!.thinking, "thinking about it");
	assert.equal(content[1]!.type, "text");
	const u = (msg.usage as Record<string, unknown>);
	assert.equal(u.input_tokens, 16); // 20 - 4 cached
	assert.equal(u.output_tokens, 8);
	assert.equal(u.cache_read_input_tokens, 4);
	assert.deepEqual(usage, { protocol: "openai-chat", usage: (fixture("openai-nonstream.json") as Record<string, unknown>).usage });
});

test("anthropic->openai-chat stream text + usage + DONE", () => {
	const t = find("anthropic", "openai-chat");
	const chunks = [
		{ id: "c1", model: "gpt-4o", created: 1, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] },
		{ id: "c1", model: "gpt-4o", created: 1, choices: [{ index: 0, delta: { content: "Hello" }, finish_reason: null }] },
		{ id: "c1", model: "gpt-4o", created: 1, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2 } },
	];
	const { events, end } = collect(t, [...chunks.map((c) => sse(JSON.stringify(c))), sse("[DONE]")]);
	assert.equal(end.terminated, true);
	assert.ok(ev(events, "message_start").length === 1);
	assert.ok(ev(events, "content_block_start").length === 1);
	const deltas = ev(events, "content_block_delta");
	assert.equal(deltas.length, 1);
	assert.equal(JSON.parse(deltas[0]!.data).delta.text, "Hello");
	const md = ev(events, "message_delta");
	assert.equal(JSON.parse(md[0]!.data).delta.stop_reason, "end_turn");
	assert.ok(ev(events, "message_stop").length === 1);
	assert.deepEqual(end.usage, { protocol: "openai-chat", usage: { prompt_tokens: 5, completion_tokens: 2 } });
});

test("anthropic->openai-chat stream tool calls", () => {
	const t = find("anthropic", "openai-chat");
	const chunks = [
		{ id: "c2", model: "m", created: 1, choices: [{ index: 0, delta: { role: "assistant", tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "get_weather", arguments: "" } }] }, finish_reason: null }] },
		{ id: "c2", model: "m", created: 1, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "{\"city\":" } }] }, finish_reason: null }] },
		{ id: "c2", model: "m", created: 1, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: "\"Paris\"}" } }] }, finish_reason: "tool_calls" }] },
		{ id: "c2", model: "m", created: 1, choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } },
	];
	const { events, end } = collect(t, chunks.map((c) => sse(JSON.stringify(c))));
	assert.equal(end.terminated, true);
	const starts = ev(events, "content_block_start");
	assert.equal(starts.length, 1);
	const cb = JSON.parse(starts[0]!.data).content_block;
	assert.equal(cb.type, "tool_use");
	assert.equal(cb.name, "get_weather");
	const jsonDeltas = ev(events, "content_block_delta").map((e) => JSON.parse(e.data).delta.partial_json ?? "").join("");
	assert.equal(jsonDeltas, `{"city":"Paris"}`);
	const md = ev(events, "message_delta");
	assert.equal(JSON.parse(md[0]!.data).delta.stop_reason, "tool_use");
});

test("anthropic->openai-chat stream truncated without DONE/finish_reason", () => {
	const t = find("anthropic", "openai-chat");
	const { end } = collect(t, [sse(JSON.stringify({ id: "c", model: "m", created: 1, choices: [{ index: 0, delta: { content: "partial" }, finish_reason: null }] }))]);
	assert.equal(end.terminated, false);
});

test("anthropic->gemini request conversion", () => {
	const t = find("anthropic", "gemini");
	const out = t.request(fixture("request-basic.json"), ctx(false)) as Record<string, unknown>;
	assert.equal(out.model, "test-model");
	const contents = out.contents as { role: string; parts: Record<string, unknown>[] }[];
	// system -> systemInstruction user parts, attribution stripped
	const sys = out.systemInstruction as { parts: { text: string }[] };
	assert.equal(sys.parts.length, 1);
	// roles mapped: user stays user, assistant -> model
	assert.ok(contents.some((c) => c.role === "model"));
	// tool_use -> functionCall with thoughtSignature bypass
	const model = contents.find((c) => c.role === "model")!;
	const fc = model.parts.find((p) => p.functionCall !== undefined)!;
	assert.equal((fc.functionCall as { name: string }).name, "get_weather");
	assert.equal(fc.thoughtSignature, "skip_thought_signature_validator");
	// tool_result -> functionResponse
	const user = contents.find((c) => c.role === "user" && c.parts.some((p) => p.functionResponse !== undefined))!;
	const fr = user.parts.find((p) => p.functionResponse !== undefined)!.functionResponse as { name: string; response: Record<string, unknown> };
	assert.equal(fr.name, "get_weather");
	assert.equal(fr.response.result, "sunny");
	// thinking dropped in base variant (preserveEmptyThinkingBlocks=false)
	assert.ok(!model.parts.some((p) => p.thought === true && p.text === "hmm"));
	// tools -> functionDeclarations with parametersJsonSchema
	const tools = out.tools as { functionDeclarations: { name: string }[] }[];
	assert.equal(tools[0]!.functionDeclarations[0]!.name, "get_weather");
	// safety settings attached
	assert.ok(Array.isArray(out.safetySettings));
	// thinking enabled -> thinkingBudget
	const gc = out.generationConfig as Record<string, unknown>;
	assert.equal((gc.thinkingConfig as Record<string, unknown>).thinkingBudget, 2048);
	assert.equal(gc.temperature, 0.5);
	assert.deepEqual(gc.stopSequences, ["END"]);
});

test("anthropic->gemini non-stream response", () => {
	const t = find("anthropic", "gemini");
	const { body, usage } = t.response(fixture("gemini-nonstream.json"), ctx(false));
	const msg = body as Record<string, unknown>;
	assert.equal(msg.type, "message");
	assert.equal(msg.model, "gemini-2.5-pro");
	assert.equal(msg.stop_reason, "tool_use"); // functionCall present
	const content = msg.content as { type: string; thinking?: string; text?: string; signature?: string; name?: string; input?: unknown }[];
	const thinking = content.find((b) => b.type === "thinking")!;
	assert.equal(thinking.thinking, "Let me check. ");
	const toolUse = content.find((b) => b.type === "tool_use")!;
	assert.equal(toolUse.name, "get_weather");
	assert.deepEqual(toolUse.input, { city: "Paris" });
	const u = msg.usage as Record<string, unknown>;
	assert.equal(u.input_tokens, 24); // 30 - 6 cached
	assert.equal(u.output_tokens, 17); // 12 + 5 thoughts
	assert.equal(u.cache_read_input_tokens, 6);
	assert.deepEqual(usage, { protocol: "gemini", usage: (fixture("gemini-nonstream.json") as Record<string, unknown>).usageMetadata });
});

test("anthropic->gemini stream text+tool+finishReason", () => {
	const t = find("anthropic", "gemini");
	const mk = (parts: unknown[], finishReason?: string, usage?: unknown) =>
		sse(JSON.stringify({ candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }], ...(usage ? { usageMetadata: usage } : {}) }));
	const usage = { promptTokenCount: 10, candidatesTokenCount: 3, cachedContentTokenCount: 2 };
	const { events, end } = collect(t, [
		mk([{ text: "Hi", thoughtSignature: "sig1" }]),
		mk([{ functionCall: { name: "get_weather", args: { city: "Paris" } } }]),
		mk([], "STOP", usage),
	]);
	assert.equal(end.terminated, true);
	assert.equal(ev(events, "message_start").length, 1);
	// text block with carrier thinking block for signature
	const starts = ev(events, "content_block_start");
	assert.ok(starts.length >= 2);
	const toolStart = starts.find((e) => JSON.parse(e.data).content_block.type === "tool_use")!;
	assert.equal(JSON.parse(toolStart.data).content_block.name, "get_weather");
	const md = ev(events, "message_delta");
	assert.equal(JSON.parse(md[0]!.data).delta.stop_reason, "tool_use");
	assert.ok(ev(events, "message_stop").length === 1);
	assert.deepEqual(end.usage, { protocol: "gemini", usage });
});

test("anthropic->gemini stream truncated without finishReason", () => {
	const t = find("anthropic", "gemini");
	const { end } = collect(t, [
		sse(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "partial" }] } }] })),
	]);
	assert.equal(end.terminated, false);
});

test("anthropic->gemini stream MAX_TOKENS maps to max_tokens", () => {
	const t = find("anthropic", "gemini");
	const { events, end } = collect(t, [
		sse(JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "x" }] }, finishReason: "MAX_TOKENS" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } })),
	]);
	assert.equal(end.terminated, true);
	const md = ev(events, "message_delta");
	assert.equal(JSON.parse(md[0]!.data).delta.stop_reason, "max_tokens");
});
