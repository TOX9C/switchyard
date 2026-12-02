import assert from "node:assert/strict";
import { test } from "node:test";
import { createNvidiaExecutor } from "../../src/providers/nvidia.ts";
import { mediaCapabilities, mediaModels } from "../../src/providers/media.ts";
import { jsonResponse, stubFetch, testContext } from "./helpers.ts";

test("media catalog exposes the supported NVIDIA capabilities", () => {
	assert.deepEqual(mediaCapabilities("nvidia", "black-forest-labs/flux-3-image-klein"), ["image-generation"]);
	assert.deepEqual(mediaCapabilities("nvidia", "nvidia/parakeet-ctc-0.6b-asr"), ["speech-to-text"]);
	assert.deepEqual(mediaCapabilities("nvidia", "nvidia/magpie-tts-multilingual"), ["text-to-speech"]);
	assert.deepEqual(mediaCapabilities("nvidia", "google/gemma-3-12b-it"), ["image-to-text"]);
	assert.deepEqual(mediaCapabilities("nvidia", "moonshotai/kimi-k3.1-pro"), []);
	assert.deepEqual(mediaCapabilities("other", "google/gemma-3-12b-it"), []);
	assert.deepEqual(mediaModels("other"), []);
});

test("NVIDIA model discovery merges media models without duplicates", async () => {
	const { fetchFn } = stubFetch(() => jsonResponse({ data: [{ id: "google/gemma-3-12b-it" }] }));
	const executor = createNvidiaExecutor({ fetchFn });
	const models = await executor.listModels(testContext());
	assert.deepEqual(models, [
		"black-forest-labs/flux-3-image-klein",
		"google/gemma-3-12b-it",
		"nvidia/magpie-tts-multilingual",
		"nvidia/parakeet-ctc-0.6b-asr",
	]);
});
