import assert from "node:assert/strict";
import { test } from "node:test";
import {
	ARTIFACT_OMITTED,
	buildConversation,
	payloadSections,
	type Turn,
} from "../../ui/conversation.ts";

const roles = (turns: Turn[]) => turns.map((t) => t.role);

test("openai chat request becomes ordered turns", () => {
	const conv = buildConversation(
		{
			model: "gpt-5",
			messages: [
				{ role: "system", content: "be brief" },
				{ role: "user", content: "hi" },
				{ role: "assistant", content: "hello", tool_calls: [{ id: "c1", type: "function", function: { name: "lookup", arguments: "{\"q\":1}" } }] },
				{ role: "tool", tool_call_id: "c1", name: "lookup", content: "result" },
				{ role: "user", content: [{ type: "text", text: "thanks" }, { type: "image_url", image_url: { url: "x" } }] },
			],
		},
		{ choices: [{ message: { role: "assistant", content: "you're welcome" } }] },
	);
	assert.deepEqual(roles(conv.request), ["system", "user", "assistant", "tool", "user"]);
	assert.equal(conv.request[2]!.toolCalls?.[0]?.name, "lookup");
	assert.equal(conv.request[3]!.toolCallId, "c1");
	assert.equal(conv.request[4]!.images, 1);
	assert.deepEqual(roles(conv.reply), ["assistant"]);
	assert.equal(conv.reply[0]!.text, "you're welcome");
});

test("anthropic system + tool_use/tool_result blocks", () => {
	const conv = buildConversation(
		{
			system: [{ type: "text", text: "sys prompt" }],
			messages: [
				{ role: "user", content: [{ type: "text", text: "q" }] },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "hmm" },
						{ type: "text", text: "calling tool" },
						{ type: "tool_use", id: "tu1", name: "search", input: { q: "x" } },
					],
				},
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "found" }] },
			],
		},
		{ content: [{ type: "text", text: "answer" }] },
	);
	assert.equal(conv.request[0]!.role, "system");
	assert.equal(conv.request[0]!.text, "sys prompt");
	const assistant = conv.request[2]!;
	assert.equal(assistant.reasoning, "hmm");
	assert.equal(assistant.toolCalls?.[0]?.name, "search");
	assert.equal(conv.request[3]!.role, "tool");
	assert.equal(conv.request[3]!.toolCallId, "tu1");
	assert.equal(conv.reply[0]!.text, "answer");
});

test("responses api input/output items", () => {
	const conv = buildConversation(
		{
			input: [
				{ type: "message", role: "user", content: [{ type: "input_text", text: "hello" }] },
				{ type: "function_call_output", call_id: "fc1", output: "tool out" },
			],
		},
		{ output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "hi there" }] }] },
	);
	assert.deepEqual(roles(conv.request), ["user", "tool"]);
	assert.equal(conv.request[1]!.toolCallId, "fc1");
	assert.equal(conv.reply[0]!.text, "hi there");
});

test("error response surfaces as a system turn", () => {
	const conv = buildConversation({ messages: [{ role: "user", content: "x" }] }, { error: { message: "rate limited" } });
	assert.equal(conv.reply.length, 1);
	assert.equal(conv.reply[0]!.role, "system");
	assert.match(conv.reply[0]!.text, /rate limited/);
});

test("omitted artifact sections are marked, not blank", () => {
	const sections = payloadSections({
		clientRequest: ARTIFACT_OMITTED,
		attempts: [{ upstreamRequest: { a: 1 }, upstreamResponse: ARTIFACT_OMITTED }],
		clientResponse: { ok: true },
	});
	assert.equal(sections[0]!.omitted, true);
	assert.equal(sections[0]!.json, null);
	assert.equal(sections[1]!.omitted, false);
	assert.equal(sections[2]!.omitted, true);
	assert.equal(sections[3]!.omitted, false);
	assert.equal(sections[3]!.json?.(), '{\n  "ok": true\n}');
});

test("payload json is deferred until requested", () => {
	let serializations = 0;
	const sections = payloadSections({
		clientRequest: {
			toJSON() {
				serializations++;
				return { ok: true };
			},
		},
		attempts: [],
		clientResponse: null,
	});
	assert.equal(serializations, 0);
	assert.equal(sections[0]!.json?.(), '{\n  "ok": true\n}');
	assert.equal(sections[0]!.json?.(), '{\n  "ok": true\n}');
	assert.equal(serializations, 1);
});

test("non-object request still yields a turn", () => {
	const conv = buildConversation("raw text", null);
	assert.equal(conv.request.length, 1);
	assert.equal(conv.request[0]!.text, "raw text");
});
