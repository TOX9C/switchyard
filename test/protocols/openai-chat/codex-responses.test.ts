import { test } from "node:test";
import assert from "node:assert/strict";
import { translatorFor } from "../../../src/protocols/registry.ts";
import type { SseEvent } from "../../../src/protocols/sse.ts";
import type { TranslateContext } from "../../../src/protocols/types.ts";

type Rec = Record<string, unknown>;

const translator = translatorFor("openai-chat", "openai-responses");
const LONG_TOOL = `mcp__${"very_long_server_name_".repeat(4)}__lookup_customer_record_by_identifier`;

const sse = (payload: Rec): SseEvent => ({ event: null, data: JSON.stringify(payload) });
const chunks = (events: SseEvent[]): Rec[] =>
	events.filter((e) => e.data !== "[DONE]").map((e) => JSON.parse(e.data) as Rec);
const delta = (chunk: Rec): Rec => ((chunk.choices as Rec[])[0]!.delta ?? {}) as Rec;

function request(body: Rec, stream = false): Rec {
	return translator.request(body, { model: "gpt-5.5", stream, clientRequest: body }) as Rec;
}

test("translatorFor resolves openai-chat -> openai-responses", () => {
	assert.equal(translator.from, "openai-chat");
	assert.equal(translator.to, "openai-responses");
});

test("chat request maps system and messages into Responses input", () => {
	const out = request(
		{
			model: "codex/gpt-5.5",
			messages: [
				{ role: "system", content: "be terse" },
				{ role: "user", content: "hello" },
				{ role: "assistant", content: "hi there" },
			],
			max_tokens: 200,
		},
		true,
	);
	assert.equal(out.model, "gpt-5.5");
	assert.equal(out.stream, true);
	assert.equal(out.store, false);
	assert.equal(out.instructions, "");
	assert.equal(out.max_output_tokens, 200);
	assert.deepEqual(out.include, ["reasoning.encrypted_content"]);
	assert.deepEqual(out.input, [
		{ type: "message", role: "developer", content: [{ type: "input_text", text: "be terse" }] },
		{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi there" }] },
	]);
});

test("chat reasoning_effort maps to reasoning.effort, defaulting to medium", () => {
	assert.deepEqual(request({ messages: [], reasoning_effort: "high" }).reasoning, { effort: "high" });
	assert.deepEqual(request({ messages: [] }).reasoning, { effort: "medium" });
});

test("chat tools and a tool round-trip become function_call items with shortened names", () => {
	const out = request({
		messages: [
			{ role: "user", content: "look up 7" },
			{
				role: "assistant",
				content: null,
				tool_calls: [{ id: "call_1", type: "function", function: { name: LONG_TOOL, arguments: '{"id":7}' } }],
			},
			{ role: "tool", tool_call_id: "call_1", content: "found" },
		],
		tools: [{ type: "function", function: { name: LONG_TOOL, description: "d", parameters: { type: "object" } } }],
		tool_choice: { type: "function", function: { name: LONG_TOOL } },
	});
	const tools = out.tools as Rec[];
	const short = tools[0]!.name as string;
	assert.ok(short.length <= 64);
	assert.equal(short, "mcp__lookup_customer_record_by_identifier");
	assert.deepEqual(tools[0], {
		type: "function",
		name: short,
		description: "d",
		parameters: { type: "object" },
		strict: false,
	});
	assert.deepEqual(out.tool_choice, { type: "function", name: short });
	const input = out.input as Rec[];
	assert.deepEqual(input.slice(1), [
		{ type: "function_call", call_id: "call_1", name: short, arguments: '{"id":7}' },
		{ type: "function_call_output", call_id: "call_1", output: "found" },
	]);
});

test("chat non-stream response maps text, reasoning, tool calls, usage and restores names", () => {
	const clientRequest = {
		messages: [{ role: "user", content: "x" }],
		tools: [{ type: "function", function: { name: LONG_TOOL } }],
	};
	const ctx: TranslateContext = { model: "gpt-5.5", stream: false, clientRequest };
	const usage = {
		input_tokens: 10,
		input_tokens_details: { cached_tokens: 4 },
		output_tokens: 6,
		output_tokens_details: { reasoning_tokens: 2 },
		total_tokens: 16,
	};
	const { body, usage: raw } = translator.response(
		{
			id: "resp_1",
			created_at: 1700000000,
			model: "gpt-5.5",
			status: "completed",
			output: [
				{ type: "reasoning", summary: [{ type: "summary_text", text: "thinking" }] },
				{ type: "message", content: [{ type: "output_text", text: "answer" }] },
				{ type: "function_call", call_id: "call_9", name: "mcp__lookup_customer_record_by_identifier", arguments: "{}" },
			],
			usage,
		},
		ctx,
	);
	assert.deepEqual(raw, { protocol: "openai-responses", usage });
	const out = body as Rec;
	const choice = (out.choices as Rec[])[0]!;
	assert.equal(choice.finish_reason, "tool_calls");
	assert.deepEqual(choice.message, {
		role: "assistant",
		content: "answer",
		reasoning_content: "thinking",
		tool_calls: [{ id: "call_9", type: "function", function: { name: LONG_TOOL, arguments: "{}" } }],
	});
	assert.deepEqual(out.usage, {
		completion_tokens: 6,
		total_tokens: 16,
		prompt_tokens: 10,
		prompt_tokens_details: { cached_tokens: 4 },
		completion_tokens_details: { reasoning_tokens: 2 },
	});
	assert.equal(out.id, "resp_1");
	assert.equal(out.created, 1700000000);
});

test("chat stream emits reasoning, text and a tool call, then [DONE] on response.completed", () => {
	const clientRequest = { messages: [], tools: [{ type: "function", function: { name: LONG_TOOL } }] };
	const stream = translator.stream({ model: "gpt-5.5", stream: true, clientRequest });
	const usage = { input_tokens: 3, output_tokens: 5, total_tokens: 8 };
	const upstream: Rec[] = [
		{ type: "response.created", response: { id: "resp_s", created_at: 1, model: "gpt-5.5" } },
		{ type: "response.reasoning_summary_text.delta", delta: "plan" },
		{ type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1" } },
		{ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, delta: "Hel" },
		{ type: "response.output_text.delta", item_id: "msg_1", output_index: 1, delta: "lo" },
		{ type: "response.output_item.done", output_index: 1, item: { type: "message", id: "msg_1", content: [{ type: "output_text", text: "Hello" }] } },
		{
			type: "response.output_item.added",
			output_index: 2,
			item: { type: "function_call", id: "fc_1", call_id: "call_7", name: "mcp__lookup_customer_record_by_identifier" },
		},
		{ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 2, delta: '{"id"' },
		{ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 2, delta: ":7}" },
		{ type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 2, arguments: '{"id":7}' },
		{ type: "response.output_item.done", output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "call_7", arguments: '{"id":7}' } },
		{ type: "response.completed", response: { id: "resp_s", status: "completed", usage } },
	];
	const out = upstream.flatMap((event) => stream.push(sse(event)));
	const end = stream.finish();
	const parsed = chunks(out);
	assert.deepEqual(parsed.map(delta), [
		{ role: "assistant", reasoning_content: "plan" },
		{ role: "assistant", content: "Hel" },
		{ role: "assistant", content: "lo" },
		{ role: "assistant", tool_calls: [{ index: 0, id: "call_7", type: "function", function: { name: LONG_TOOL, arguments: "" } }] },
		{ tool_calls: [{ index: 0, function: { arguments: '{"id"' } }] },
		{ tool_calls: [{ index: 0, function: { arguments: ":7}" } }] },
		{},
	]);
	const last = parsed.at(-1)!;
	assert.equal((last.choices as Rec[])[0]!.finish_reason, "tool_calls");
	assert.deepEqual(last.usage, { completion_tokens: 5, total_tokens: 8, prompt_tokens: 3 });
	assert.equal(parsed[0]!.id, "resp_s");
	assert.equal(end.terminated, true);
	assert.deepEqual(end.usage, { protocol: "openai-responses", usage });
	assert.deepEqual(end.events, [{ event: null, data: "[DONE]" }]);
});

test("chat stream ends on response.failed with the upstream error only", () => {
	const stream = translator.stream({ model: "gpt-5.5", stream: true, clientRequest: {} });
	stream.push(sse({ type: "response.output_text.delta", delta: "partial" }));
	const out = stream.push(sse({ type: "response.failed", response: { error: { message: "boom", code: "server_error" } } }));
	assert.deepEqual(JSON.parse(String(out.at(-1)!.data)), { error: { message: "boom", type: "server_error", code: "server_error" } });
	assert.equal(stream.finish().terminated, true);
});

test("chat stream without response.completed is not terminated", () => {
	const stream = translator.stream({ model: "gpt-5.5", stream: true, clientRequest: {} });
	stream.push(sse({ type: "response.output_text.delta", delta: "partial" }));
	const end = stream.finish();
	assert.equal(end.terminated, false);
	assert.deepEqual(end.events, []);
});

test("chat input_audio translates to Responses audio_url with canonical MIME in user and tool turns", () => {
	const out = request({
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "Listen" },
					{ type: "input_audio", input_audio: { data: "UklGRg==", format: "wav" } },
					{ type: "input_audio", input_audio: { data: "SUQzAw==", format: "mp3" } },
					{ type: "input_audio", input_audio: { data: "AAAAIGZ0eXA=", format: "m4a" } },
					{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==", detail: "high" } },
				],
			},
			{
				role: "assistant",
				content: null,
				tool_calls: [{ id: "call_media", type: "function", function: { name: "read_clip", arguments: "{}" } }],
			},
			{
				role: "tool",
				tool_call_id: "call_media",
				content: JSON.stringify([
					{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw==" } },
					{ type: "input_audio", input_audio: { data: "T2dnUw==", format: "ogg" } },
				]),
			},
		],
		tools: [{ type: "function", function: { name: "read_clip", parameters: { type: "object" } } }],
	});
	const input = out.input as Rec[];
	assert.deepEqual(input[0], {
		type: "message",
		role: "user",
		content: [
			{ type: "input_text", text: "Listen" },
			{ type: "input_audio", audio_url: "data:audio/wav;base64,UklGRg==" },
			{ type: "input_audio", audio_url: "data:audio/mpeg;base64,SUQzAw==" },
			{ type: "input_audio", audio_url: "data:audio/mp4;base64,AAAAIGZ0eXA=" },
			{ type: "input_image", image_url: "data:image/png;base64,iVBORw==", detail: "high" },
		],
	});
	assert.deepEqual(input[2], {
		type: "function_call_output",
		call_id: "call_media",
		output: [
			{ type: "input_image", image_url: "data:image/png;base64,iVBORw==" },
			{ type: "input_audio", audio_url: "data:audio/ogg;base64,T2dnUw==" },
		],
	});
});
