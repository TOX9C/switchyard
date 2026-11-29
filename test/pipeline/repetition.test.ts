import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutRepeatedAssistantText } from "../../src/pipeline/repetition.ts";
import { addAccount, chatBody, collectSink, input, makeHarness, openAIChunk, SSE_DONE, sseUpstream, stubExecutor } from "./helpers.ts";

const NOTE = "Sync should be manual and report errors inline.";

function toolTurn(content: unknown, id: string): Record<string, unknown> {
	return {
		role: "assistant",
		content,
		reasoning_content: `thinking ${id}`,
		tool_calls: [{ id, type: "function", function: { name: "read", arguments: "{}" } }],
	};
}

function toolResult(id: string): Record<string, unknown> {
	return { role: "tool", tool_call_id: id, content: "ok" };
}

test("later tool-call turns that repeat earlier assistant text are sent without it", () => {
	const messages = [
		{ role: "user", content: "go" },
		toolTurn(NOTE, "c1"),
		toolResult("c1"),
		toolTurn(`  ${NOTE}\n`, "c2"),
		toolResult("c2"),
		toolTurn([{ type: "text", text: NOTE }], "c3"),
		toolResult("c3"),
	];
	const body = { model: "m", messages };

	const out = withoutRepeatedAssistantText(body) as { messages: Record<string, unknown>[] };

	assert.equal(out.messages[1]!.content, NOTE, "the first copy is kept");
	assert.equal(out.messages[3]!.content, null);
	assert.equal(out.messages[5]!.content, null);
	assert.equal(out.messages[3]!.reasoning_content, "thinking c2", "thinking is kept");
	assert.deepEqual(out.messages[5]!.tool_calls, messages[5]!.tool_calls, "tool calls are kept");
	assert.equal(messages[3]!.content, `  ${NOTE}\n`, "the input is not mutated");
});

test("repeated text in a turn without a tool call is kept", () => {
	const body = {
		messages: [
			{ role: "user", content: "a" },
			{ role: "assistant", content: "Done." },
			{ role: "user", content: "b" },
			{ role: "assistant", content: "Done." },
		],
	};
	assert.equal(withoutRepeatedAssistantText(body), body);
});

test("distinct text, empty text, and user repeats are left alone", () => {
	const body = {
		messages: [
			{ role: "user", content: "same" },
			toolTurn("first", "c1"),
			toolResult("c1"),
			toolTurn("", "c2"),
			toolResult("c2"),
			toolTurn("", "c3"),
			toolResult("c3"),
			{ role: "user", content: "same" },
			toolTurn("second", "c4"),
		],
	};
	assert.equal(withoutRepeatedAssistantText(body), body);
});

test("non-chat bodies pass through", () => {
	assert.equal(withoutRepeatedAssistantText(null), null);
	const body = { input: "x" };
	assert.equal(withoutRepeatedAssistantText(body), body);
});

test("the upstream request carries the deduped history", async (t) => {
	const executor = stubExecutor("nvidia", () => sseUpstream(`${openAIChunk("next")}${SSE_DONE}`));
	const h = makeHarness(t, [executor]);
	addAccount(h.db, h.secrets, { id: "acct-a", provider: "nvidia" });
	const messages = [
		{ role: "user", content: "go" },
		toolTurn(NOTE, "c1"),
		toolResult("c1"),
		toolTurn(NOTE, "c2"),
		toolResult("c2"),
	];

	const res = await h.pipeline.handleStream(
		input("openai-chat", chatBody("nvidia/test-model", { stream: true, messages })),
		collectSink(),
	);

	assert.equal(res.kind, "done");
	const sent = (executor.calls[0]!.call.body as { messages: Record<string, unknown>[] }).messages;
	assert.equal(sent[1]!.content, NOTE);
	assert.equal(sent[3]!.content, null);
	assert.equal(sent.length, messages.length);
});
