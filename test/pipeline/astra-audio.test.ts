import assert from "node:assert/strict";
import { test } from "node:test";
import { readArtifactFile } from "../../src/logs/artifact.ts";
import {
	addAccount,
	collectSink,
	input,
	jsonUpstream,
	makeHarness,
	sseUpstream,
	stubExecutor,
} from "./helpers.ts";

const tooLarge = { error: { message: "The combined audio input is too large." } };
const oldAudio = {
	type: "custom_tool_call_output",
	call_id: "call_old",
	output: [{ type: "input_audio", input_audio: { data: "old", format: "wav" } }],
};
const assistant = {
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text: "keep this history" }],
};
const latestAudio = {
	type: "custom_tool_call_output",
	call_id: "call_latest",
	output: [{ type: "input_audio", input_audio: { data: "latest", format: "wav" } }],
};

function astraBody(extra: Record<string, unknown> = {}) {
	return {
		model: "codex/gpt-6.3-astra",
		input: [oldAudio, assistant, latestAudio],
		...extra,
	};
}

function completedSse(): string {
	return `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "r", status: "completed", output: [] } })}\n\n`;
}

function sentInput(call: { call: { body: unknown } }): unknown {
	return (call.call.body as { input: unknown }).input;
}

test("guarded JSON recovery retries the same account and preserves current history", async (t) => {
	const original = astraBody();
	const executor = stubExecutor("codex", () => executor.calls.length === 1
		? jsonUpstream(tooLarge, { status: 400 })
		: jsonUpstream({ id: "r", status: "completed", output: [] }), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	h.deps.astraAudioGuard = true;
	addAccount(h.db, h.secrets, { id: "astra", provider: "codex" });
	const result = await h.pipeline.handleJson(input("openai-responses", original));

	assert.equal(result.kind, "json");
	assert.equal(result.kind === "json" && result.status, 200);
	assert.equal(executor.calls.length, 2);
	assert.deepEqual(original.input, [oldAudio, assistant, latestAudio]);
	assert.deepEqual(sentInput(executor.calls[0]!), [oldAudio, assistant, latestAudio]);
	assert.deepEqual(sentInput(executor.calls[1]!), [assistant, latestAudio]);
	assert.equal(executor.calls[0]?.account.id, executor.calls[1]?.account.id);
	await h.recorder.flush();
	const row = h.db.prepare("SELECT artifact_path FROM calls LIMIT 1").get() as { artifact_path: string | null };
	assert.ok(row.artifact_path);
	const artifact = readArtifactFile(h.dataDir, row.artifact_path);
	assert.equal(artifact.state, "ready");
	if (artifact.state === "ready") {
		assert.deepEqual(artifact.artifact.attempts.map((attempt) => sentInput({ call: { body: attempt.upstreamRequest } })), [
			[oldAudio, assistant, latestAudio],
			[assistant, latestAudio],
		]);
	}
});

test("guarded streaming recovery happens before any client event", async (t) => {
	const executor = stubExecutor("codex", () => executor.calls.length === 1
		? jsonUpstream(tooLarge, { status: 400 })
		: sseUpstream(completedSse()), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	h.deps.astraAudioGuard = true;
	addAccount(h.db, h.secrets, { id: "astra", provider: "codex" });
	const sink = collectSink();
	const result = await h.pipeline.handleStream(input("openai-responses", astraBody({ stream: true })), sink);

	assert.equal(result.kind, "done");
	assert.equal(executor.calls.length, 2);
	assert.equal(sink.events.at(-1)?.event, "response.completed");
	assert.deepEqual(sentInput(executor.calls[1]!), [assistant, latestAudio]);
});

test("the guard is disabled by default and stays scoped to native gpt-6.3-astra HTTP", async (t) => {
	for (const body of [astraBody(), { ...astraBody(), model: "codex/gpt-6.2-astra" }, { ...astraBody(), model: "nvidia/gpt-6.3-astra" }]) {
		const executor = stubExecutor(body.model.toString().split("/")[0]!, () => jsonUpstream(tooLarge, { status: 400 }), { protocol: "openai-responses" });
		const h = makeHarness(t, [executor]);
		addAccount(h.db, h.secrets, { id: "one", provider: executor.provider });
		const result = await h.pipeline.handleJson(input("openai-responses", body));
		assert.equal(result.kind, "json");
		assert.equal(executor.calls.length, 1);
	}
});

test("previous_response_id never takes the full-history recovery path", async (t) => {
	const executor = stubExecutor("codex", () => jsonUpstream(tooLarge, { status: 400 }), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	h.deps.astraAudioGuard = true;
	addAccount(h.db, h.secrets, { id: "astra", provider: "codex" });
	const result = await h.pipeline.handleJson(input("openai-responses", {
		...astraBody(), previous_response_id: "resp_prior",
	}));

	assert.equal(result.kind, "json");
	assert.equal(result.kind === "json" && result.status, 400);
	assert.equal(executor.calls.length, 1);
});

test("an unrecoverable history returns an actionable error without retrying", async (t) => {
	const executor = stubExecutor("codex", () => jsonUpstream(tooLarge, { status: 400 }), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	h.deps.astraAudioGuard = true;
	addAccount(h.db, h.secrets, { id: "astra", provider: "codex" });
	const result = await h.pipeline.handleJson(input("openai-responses", {
		model: "codex/gpt-6.3-astra",
		input: [latestAudio],
	}));

	assert.equal(result.kind, "json");
	assert.equal(result.kind === "json" && result.status, 400);
	assert.match(JSON.stringify(result.kind === "json" && result.body), /shorter audio history/);
	assert.equal(executor.calls.length, 1);
});

test("a reduced second failure is not recovered again", async (t) => {
	const executor = stubExecutor("codex", () => jsonUpstream(tooLarge, { status: 400 }), { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	h.deps.astraAudioGuard = true;
	addAccount(h.db, h.secrets, { id: "astra", provider: "codex" });
	const result = await h.pipeline.handleJson(input("openai-responses", astraBody()));

	assert.equal(result.kind, "json");
	assert.equal(result.kind === "json" && result.status, 400);
	assert.equal(executor.calls.length, 2);
});

test("cancellation prevents a recovery retry", async (t) => {
	const controller = new AbortController();
	const executor = stubExecutor("codex", ({ signal }) => {
		queueMicrotask(() => controller.abort());
		signal.addEventListener("abort", () => {}, { once: true });
		return jsonUpstream(tooLarge, { status: 400 });
	}, { protocol: "openai-responses" });
	const h = makeHarness(t, [executor]);
	h.deps.astraAudioGuard = true;
	addAccount(h.db, h.secrets, { id: "astra", provider: "codex" });
	const result = await h.pipeline.handleJson(input("openai-responses", astraBody(), {}, controller.signal));

	assert.equal(result.kind, "cancelled");
	assert.equal(executor.calls.length, 1);
});
