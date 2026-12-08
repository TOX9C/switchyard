import { test } from "node:test";
import assert from "node:assert/strict";
import { translatorFor } from "../../../src/protocols/registry.ts";
import type { SseEvent } from "../../../src/protocols/sse.ts";

type Rec = Record<string, unknown>;

const translator = translatorFor("anthropic", "openai-responses");
const LONG_TOOL = `mcp__${"very_long_server_name_".repeat(4)}__lookup_customer_record_by_identifier`;
const SHORT_TOOL = "mcp__lookup_customer_record_by_identifier";

const sse = (payload: Rec): SseEvent => ({ event: null, data: JSON.stringify(payload) });

function request(body: Rec): Rec {
	return translator.request(body, { model: "gpt-5.5", stream: true, clientRequest: body }) as Rec;
}

test("translatorFor resolves anthropic -> openai-responses", () => {
	assert.equal(translator.from, "anthropic");
	assert.equal(translator.to, "openai-responses");
});

test("anthropic request maps system and messages into Responses input", () => {
	const out = request({
		model: "codex/gpt-5.5",
		max_tokens: 1024,
		system: [{ type: "text", text: "be terse" }],
		messages: [
			{ role: "user", content: "hello" },
			{ role: "assistant", content: [{ type: "text", text: "hi" }] },
		],
	});
	assert.equal(out.model, "gpt-5.5");
	assert.equal(out.stream, true);
	assert.equal(out.store, false);
	assert.equal(out.instructions, "");
	assert.equal(out.max_output_tokens, 1024);
	assert.deepEqual(out.reasoning, { effort: "medium" });
	assert.deepEqual(out.input, [
		{ type: "message", role: "developer", content: [{ type: "input_text", text: "be terse" }] },
		{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
		{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi" }] },
	]);
});

test("anthropic thinking maps to reasoning.effort", () => {
	const effort = (extra: Rec): unknown => (request({ messages: [], ...extra }).reasoning as Rec).effort;
	assert.equal(effort({ thinking: { type: "enabled", budget_tokens: 20000 } }), "high");
	assert.equal(effort({ thinking: { type: "enabled", budget_tokens: 1024 } }), "low");
	assert.equal(effort({ thinking: { type: "adaptive" } }), "xhigh");
	assert.equal(effort({ thinking: { type: "adaptive" }, output_config: { effort: "low" } }), "low");
	assert.equal(effort({ thinking: { type: "disabled" } }), "none");
});

test("anthropic tools and a tool round-trip become function_call items with shortened names", () => {
	const out = request({
		tools: [{ name: LONG_TOOL, description: "d", input_schema: { type: "object", $schema: "x" } }],
		tool_choice: { type: "tool", name: LONG_TOOL },
		messages: [
			{ role: "user", content: "look up 7" },
			{ role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: LONG_TOOL, input: { id: 7 } }] },
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "found" }] },
		],
	});
	assert.deepEqual(out.tools, [
		{ type: "function", name: SHORT_TOOL, description: "d", parameters: { type: "object", properties: {} }, strict: false },
	]);
	assert.deepEqual(out.tool_choice, { type: "function", name: SHORT_TOOL });
	assert.equal(out.parallel_tool_calls, true);
	assert.deepEqual((out.input as Rec[]).slice(1), [
		{ type: "function_call", call_id: "toolu_1", name: SHORT_TOOL, arguments: '{"id":7}' },
		{ type: "function_call_output", call_id: "toolu_1", output: "found" },
	]);
});

test("anthropic non-stream response maps thinking, text, tool_use and usage", () => {
	const clientRequest = { messages: [], tools: [{ name: LONG_TOOL, input_schema: {} }] };
	const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 4 }, output_tokens: 6, total_tokens: 16 };
	const { body, usage: raw } = translator.response(
		{
			id: "resp_1",
			model: "gpt-5.5",
			status: "completed",
			output: [
				{ type: "reasoning", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "enc" },
				{ type: "message", content: [{ type: "output_text", text: "answer" }] },
				{ type: "function_call", call_id: "call_9", name: SHORT_TOOL, arguments: '{"id":7}' },
			],
			usage,
		},
		{ model: "gpt-5.5", stream: false, clientRequest },
	);
	assert.deepEqual(raw, { protocol: "openai-responses", usage });
	assert.deepEqual(body, {
		id: "resp_1",
		type: "message",
		role: "assistant",
		model: "gpt-5.5",
		content: [
			{ type: "thinking", thinking: "plan", signature: "enc" },
			{ type: "text", text: "answer" },
			{ type: "tool_use", id: "call_9", name: LONG_TOOL, input: { id: 7 } },
		],
		stop_reason: "tool_use",
		stop_sequence: null,
		usage: { input_tokens: 6, output_tokens: 6, cache_read_input_tokens: 4 },
	});
});

test("anthropic stream emits thinking, text and tool_use blocks, then message_stop", () => {
	const clientRequest = { messages: [], tools: [{ name: LONG_TOOL, input_schema: {} }] };
	const stream = translator.stream({ model: "gpt-5.5", stream: true, clientRequest });
	const usage = { input_tokens: 3, output_tokens: 5, total_tokens: 8 };
	const upstream: Rec[] = [
		{ type: "response.created", response: { id: "resp_s", model: "gpt-5.5" } },
		{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1" } },
		{ type: "response.reasoning_summary_part.added", output_index: 0 },
		{ type: "response.reasoning_summary_text.delta", output_index: 0, delta: "plan" },
		{ type: "response.output_item.done", output_index: 0, item: { type: "reasoning", id: "rs_1", encrypted_content: "enc" } },
		{ type: "response.output_item.added", output_index: 1, item: { type: "message", id: "msg_1" } },
		{ type: "response.content_part.added", output_index: 1, part: { type: "output_text" } },
		{ type: "response.output_text.delta", output_index: 1, delta: "Hel" },
		{ type: "response.output_text.delta", output_index: 1, delta: "lo" },
		{ type: "response.content_part.done", output_index: 1, part: { type: "output_text" } },
		{ type: "response.output_item.done", output_index: 1, item: { type: "message", id: "msg_1" } },
		{ type: "response.output_item.added", output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "call_7", name: SHORT_TOOL } },
		{ type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: '{"id"' },
		{ type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: ":7}" },
		{ type: "response.output_item.done", output_index: 2, item: { type: "function_call", id: "fc_1", call_id: "call_7", name: SHORT_TOOL, arguments: '{"id":7}' } },
		{ type: "response.completed", response: { id: "resp_s", status: "completed", usage } },
	];
	const out = upstream.flatMap((event) => stream.push(sse(event)));
	const end = stream.finish();
	const events: Rec[] = out.map((e) => ({ event: e.event, ...(JSON.parse(e.data) as Rec) }));
	assert.deepEqual(
		events.map(({ event, index, delta, content_block }) => ({ event, index, delta, content_block })),
		[
			{ event: "message_start", index: undefined, delta: undefined, content_block: undefined },
			{ event: "content_block_start", index: 0, delta: undefined, content_block: { type: "thinking", thinking: "" } },
			{ event: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" }, content_block: undefined },
			{ event: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "enc" }, content_block: undefined },
			{ event: "content_block_stop", index: 0, delta: undefined, content_block: undefined },
			{ event: "content_block_start", index: 1, delta: undefined, content_block: { type: "text", text: "" } },
			{ event: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Hel" }, content_block: undefined },
			{ event: "content_block_delta", index: 1, delta: { type: "text_delta", text: "lo" }, content_block: undefined },
			{ event: "content_block_stop", index: 1, delta: undefined, content_block: undefined },
			{
				event: "content_block_start",
				index: 2,
				delta: undefined,
				content_block: { type: "tool_use", id: "call_7", name: LONG_TOOL, input: {} },
			},
			{ event: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "" }, content_block: undefined },
			{ event: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"id"' }, content_block: undefined },
			{ event: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: ":7}" }, content_block: undefined },
			{ event: "content_block_stop", index: 2, delta: undefined, content_block: undefined },
			{ event: "message_delta", index: undefined, delta: { stop_reason: "tool_use", stop_sequence: null }, content_block: undefined },
			{ event: "message_stop", index: undefined, delta: undefined, content_block: undefined },
		],
	);
	assert.deepEqual(events.at(-2)!.usage, { input_tokens: 3, output_tokens: 5 });
	assert.equal(end.terminated, true);
	assert.deepEqual(end.usage, { protocol: "openai-responses", usage });
});

test("anthropic stream without response.completed is not terminated", () => {
	const stream = translator.stream({ model: "gpt-5.5", stream: true, clientRequest: {} });
	stream.push(sse({ type: "response.output_text.delta", delta: "partial" }));
	assert.equal(stream.finish().terminated, false);
});
