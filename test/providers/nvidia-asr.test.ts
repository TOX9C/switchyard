import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { modelId } from "../../src/domain/ids.ts";
import { recognizeSpeech, type RivaClient, type RivaRequest } from "../../src/providers/nvidia-asr.ts";
import { createExecutors } from "../../src/providers/registry.ts";
import { NVIDIA_PROVIDER_ID } from "../../src/providers/nvidia.ts";
import { openDb } from "../../src/storage/db.ts";
import { readBody, testCall, testContext } from "./helpers.ts";

function wav(sampleRate: number): Buffer {
	const bytes = Buffer.alloc(44);
	bytes.write("RIFF", 0);
	bytes.writeUInt32LE(36, 4);
	bytes.write("WAVEfmt ", 8);
	bytes.writeUInt32LE(16, 16);
	bytes.writeUInt16LE(1, 20);
	bytes.writeUInt16LE(1, 22);
	bytes.writeUInt32LE(sampleRate, 24);
	bytes.writeUInt32LE(sampleRate * 2, 28);
	bytes.writeUInt16LE(2, 32);
	bytes.writeUInt16LE(16, 34);
	bytes.write("data", 36);
	bytes.writeUInt32LE(0, 40);
	return bytes;
}

function callWith(audio: Buffer) {
	return testCall({
		model: modelId("nvidia/parakeet-ctc-0.6b-asr"),
		body: { audio: audio.toString("base64"), format: "wav", language: "en-US" },
		operation: "speech-to-text",
	});
}

test("Riva ASR sends auth/function metadata, infers WAV rate, and extracts the transcript", async () => {
	const sent: RivaRequest[] = [];
	const metadata: Parameters<RivaClient["recognize"]>[1][] = [];
	const client: RivaClient = {
		recognize(request, meta, callback) {
			sent.push(request);
			metadata.push(meta);
			queueMicrotask(() => callback(null, { results: [{ alternatives: [{ transcript: "hello world" }] }] }));
			return { cancel() {} };
		},
	};
	const response = await recognizeSpeech(callWith(wav(22050)), testContext(), client);
	assert.equal(response.status, 200);
	assert.deepEqual(JSON.parse(await readBody(response)), { text: "hello world" });
	assert.equal(sent[0]!.config.encoding, 1);
	assert.equal(sent[0]!.config.sampleRateHertz, 22050);
	assert.equal(sent[0]!.config.languageCode, "en-US");
	assert.equal(sent[0]!.config.maxAlternatives, 1);
	assert.ok(sent[0]!.audio.equals(wav(22050)));
	assert.deepEqual(metadata[0]!.get("authorization"), ["Bearer sk-test-key"]);
	assert.deepEqual(metadata[0]!.get("function-id"), ["d8dd4e9b-fbf5-4fb0-9dba-8cf436c8d965"]);
});

test("Riva ASR finds the fmt chunk after non-audio RIFF chunks", async () => {
	const bytes = Buffer.alloc(56);
	bytes.write("RIFF", 0);
	bytes.writeUInt32LE(bytes.length - 8, 4);
	bytes.write("WAVEJUNK", 8);
	bytes.writeUInt32LE(4, 16);
	bytes.writeUInt32LE(99999, 20);
	bytes.write("fmt ", 24);
	bytes.writeUInt32LE(16, 28);
	bytes.writeUInt16LE(1, 32);
	bytes.writeUInt16LE(1, 34);
	bytes.writeUInt32LE(22050, 36);
	bytes.writeUInt32LE(44100, 40);
	bytes.writeUInt16LE(2, 44);
	bytes.writeUInt16LE(16, 46);
	bytes.write("data", 48);
	bytes.writeUInt32LE(0, 52);
	const sent: RivaRequest[] = [];
	const client: RivaClient = {
		recognize(request, _metadata, callback) {
			sent.push(request);
			queueMicrotask(() => callback(null, { results: [] }));
			return { cancel() {} };
		},
	};
	await recognizeSpeech(callWith(bytes), testContext(), client);
	assert.equal(sent[0]!.config.sampleRateHertz, 22050);
});

test("Riva ASR maps service errors to upstream HTTP responses", async () => {
	const client: RivaClient = {
		recognize(_request, _metadata, callback) {
			queueMicrotask(() => callback(Object.assign(new Error("bad key"), { code: 16 }), { results: [] }));
			return { cancel() {} };
		},
	};
	const response = await recognizeSpeech(callWith(wav(16000)), testContext(), client);
	assert.equal(response.status, 401);
	assert.match(await readBody(response), /bad key/);
});

test("Riva ASR cancellation cancels the unary call and aborts", async () => {
	let cancelled = false;
	const started = Promise.withResolvers<void>();
	const controller = new AbortController();
	const client: RivaClient = {
		recognize(_request, _metadata, _callback) {
			started.resolve();
			return { cancel() { cancelled = true; } };
		},
	};
	const result = recognizeSpeech(callWith(wav(16000)), { ...testContext(), signal: controller.signal }, client);
	await started.promise;
	controller.abort();
	await assert.rejects(result, { name: "AbortError" });
	assert.equal(cancelled, true);
});

test("NVIDIA ASR uses the selected local CONNECT proxy, not a direct gRPC connection", async (t) => {
	const connect = Promise.withResolvers<string | undefined>();
	const proxy = createServer().on("connect", (request, socket) => {
		connect.resolve(request.url);
		socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
	});
	await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
	t.after(() => new Promise<void>((resolve) => proxy.close(() => resolve())));
	using db = openDb(":memory:");
	const executor = createExecutors(db, [], {
		proxyFor: () => `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`,
	}).get(NVIDIA_PROVIDER_ID)!;
	const controller = new AbortController();
	t.after(() => controller.abort());
	const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(1_500)]);
	const call = executor.execute(callWith(wav(16000)), { ...testContext(), signal });
	try {
		assert.equal(await Promise.race([connect.promise, call.then(() => "returned without CONNECT")]), "grpc.nvcf.nvidia.com:443");
	} finally {
		controller.abort();
		await call.catch(() => {});
	}
});
