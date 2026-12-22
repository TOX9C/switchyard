import assert from "node:assert/strict";
import { test } from "node:test";
import { createNvidiaExecutor } from "../../src/providers/nvidia.ts";
import { modelId } from "../../src/domain/ids.ts";
import { readBody, streamResponse, stubFetch, testCall, testContext } from "./helpers.ts";

test("NVIDIA image generation uses the hosted genai route and omits model from its JSON body", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const executor = createNvidiaExecutor({ fetchFn });
	await executor.execute(testCall({
		model: modelId("black-forest-labs/flux.3-image-klein"),
		body: { model: "black-forest-labs/flux.3-image-klein", prompt: "a fox", width: 1024, height: 768 },
		operation: "image-generation",
	}), testContext());
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.url, "https://ai.api.nvidia.com/v1/genai/black-forest-labs/flux.3-image-klein");
	assert.equal(calls[0]!.init.headers.authorization, "Bearer sk-test-key");
	assert.equal(calls[0]!.init.headers["content-type"], "application/json");
	assert.deepEqual(JSON.parse(calls[0]!.init.body ?? "{}"), {
		prompt: "a fox", width: 1024, height: 768, samples: 1,
	});
});

test("NVIDIA text to speech posts the Magpie NVCF multipart contract", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("audio"));
	const executor = createNvidiaExecutor({ fetchFn });
	await executor.execute(testCall({
		model: modelId("nvidia/magpie-tts-multilingual"),
		body: { model: "nvidia/magpie-tts-multilingual", text: "hello", language: "en-US", voice: "Magpie-Multilingual.EN-US.Aria", sample_rate: 44100 },
		operation: "text-to-speech",
	}), testContext());
	assert.equal(calls.length, 1);
	assert.equal(calls[0]!.url, "https://877104f7-e885-42b9-8de8-f6e4c6303969.invocation.api.nvcf.nvidia.com/v1/audio/synthesize");
	assert.equal(calls[0]!.init.headers.authorization, "Bearer sk-test-key");
	assert.match(calls[0]!.init.headers["content-type"], /^multipart\/form-data; boundary=/);
	const body = calls[0]!.init.body ?? "";
	for (const expected of ["name=\"text\"", "hello", "name=\"language\"", "en-US", "name=\"voice\"", "Magpie-Multilingual.EN-US.Aria", "name=\"encoding\"", "LINEAR_PCM", "name=\"sample_rate_hz\"", "44100"]) {
		assert.ok(body.includes(expected), expected);
	}
	assert.ok(!body.includes("name=\"model\""));
});

test("NVIDIA ASR delegates to its gRPC adapter instead of HTTP", async () => {
	const { fetchFn, calls } = stubFetch();
	let delegated = false;
	const executor = createNvidiaExecutor({
		fetchFn,
		recognizeFn: async (call) => {
			delegated = call.operation === "speech-to-text";
			return streamResponse(JSON.stringify({ text: "hello" }), { headers: { "content-type": "application/json" } });
		},
	});
	const response = await executor.execute(testCall({
		model: modelId("nvidia/parakeet-ctc-0.6b-asr"),
		body: { audio: "AA==", format: "wav" },
		operation: "speech-to-text",
	}), testContext());
	assert.equal(delegated, true);
	assert.equal(calls.length, 0);
	assert.deepEqual(JSON.parse(await readBody(response)), { text: "hello" });
});

test("NVIDIA chat sends one reasoning field per message", async () => {
	const { fetchFn, calls } = stubFetch(() => streamResponse("{}"));
	const messages = [
		{ role: "user", content: "hi", reasoning: "kept" },
		{ role: "assistant", content: "a", reasoning: "same", reasoning_content: "same" },
		{ role: "assistant", content: "b", reasoning: "only here", reasoning_content: null },
	];
	await createNvidiaExecutor({ fetchFn }).execute(testCall({ body: { model: "m", messages } }), testContext());
	assert.deepEqual(JSON.parse(calls[0]!.init.body ?? "{}").messages, [
		{ role: "user", content: "hi", reasoning: "kept" },
		{ role: "assistant", content: "a", reasoning_content: "same" },
		{ role: "assistant", content: "b", reasoning_content: "only here" },
	]);
});
