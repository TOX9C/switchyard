import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { FastifyInstance } from "fastify";
import type { DatabaseSync } from "node:sqlite";
import { buildApp } from "../../src/http/app.ts";
import { createCallRecorder, type CallRecorder } from "../../src/logs/recorder.ts";
import { createBindingCache } from "../../src/routing/bindings.ts";
import { openDb } from "../../src/storage/db.ts";
import { loadSecretBox, type SecretBox } from "../../src/storage/secrets.ts";
import { setProviderModelEnabled, syncProviderModels } from "../../src/storage/providers.ts";
import { putSetting } from "../../src/storage/settings.ts";
import { modelId } from "../../src/domain/ids.ts";
import { readArtifactFile } from "../../src/logs/artifact.ts";
import { addAccount, chatCompletion, jsonUpstream, stubExecutor, streamOf, TEST_SECRET_ENV, type StubExecutor } from "../pipeline/helpers.ts";
import type { UpstreamResponse } from "../../src/providers/types.ts";

type Harness = {
	app: FastifyInstance;
	db: DatabaseSync;
	secrets: SecretBox;
	executor: StubExecutor;
	recorder: CallRecorder;
	dataDir: string;
};

async function makeApp(
	t: TestContext,
	handler: (executor: StubExecutor) => UpstreamResponse | Promise<UpstreamResponse> = () => jsonUpstream({}),
): Promise<Harness> {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-mcp-"));
	const db = openDb(join(dir, "switchyard.sqlite"));
	const dataDir = join(dir, "data");
	const secrets = loadSecretBox(TEST_SECRET_ENV);
	const recorder = createCallRecorder({ db, dataDir });
	const executor = stubExecutor("nvidia", () => handler(executor));
	const app = await buildApp({
		db,
		secrets,
		executors: new Map([[executor.provider, executor]]),
		recorder,
		bindings: createBindingCache({ ttlMs: () => 300_000 }),
		dataDir,
	});
	t.after(async () => {
		await app.close();
		db.close();
		rmSync(dir, { recursive: true, force: true });
	});
	addAccount(db, secrets, { id: "acct-a", provider: "nvidia" });
	return { app, db, secrets, executor, recorder, dataDir };
}

async function rpc(app: FastifyInstance, method: string, params: unknown = {}, id: number | null = 1) {
	return app.inject({
		method: "POST",
		url: "/mcp",
		payload: { jsonrpc: "2.0", ...(id === null ? {} : { id }), method, params },
	});
}

async function callTool(app: FastifyInstance, name: string, args: Record<string, unknown>) {
	const res = await rpc(app, "tools/call", { name, arguments: args });
	assert.equal(res.statusCode, 200);
	return res.json() as { result?: { content?: unknown[]; isError?: boolean }; error?: { message: string } };
}

test("MCP initializes and lists the four media tools", async (t) => {
	const { app } = await makeApp(t);
	const initialized = await rpc(app, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
	assert.equal(initialized.statusCode, 200);
	assert.deepEqual(initialized.json().result, {
		protocolVersion: "2025-03-26",
		capabilities: { tools: {} },
		serverInfo: { name: "switchyard", version: "0.1.0" },
	});
	const ready = await rpc(app, "notifications/initialized", {}, null);
	assert.equal(ready.statusCode, 202);
	const listed = await rpc(app, "tools/list");
	assert.deepEqual(listed.json().result.tools.map((tool: { name: string }) => tool.name), [
		"generate_image", "speech_to_text", "text_to_speech", "image_to_text",
	]);
});

test("generate_image returns MCP image content and uses the flux default", async (t) => {
	const png = new Uint8Array([137, 80, 78, 71]);
	const { app, executor } = await makeApp(t, () => jsonUpstream({
		artifacts: [{ base64: Buffer.from(png).toString("base64"), mimeType: "image/png" }],
	}, { headers: { "content-type": "application/json" } }));
	const response = await callTool(app, "generate_image", { prompt: "a fox" });
	assert.deepEqual(response.result?.content, [{ type: "image", data: Buffer.from(png).toString("base64"), mimeType: "image/png" }]);
	assert.equal(executor.calls[0]!.call.operation, "image-generation");
	assert.deepEqual(executor.calls[0]!.call.body, {
		model: "black-forest-labs/flux.3-image-klein", prompt: "a fox",
	});
});

test("text_to_speech returns byte-identical MCP audio with Magpie defaults", async (t) => {
	const audio = new Uint8Array([0, 255, 128, 65]);
	const { app, executor } = await makeApp(t, () => ({
		status: 200,
		headers: new Headers({ "content-type": "audio/L16" }),
		body: new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(audio);
				controller.close();
			},
		}),
	}));
	const response = await callTool(app, "text_to_speech", { text: "hello" });
	assert.deepEqual(response.result?.content, [{
		type: "audio", data: Buffer.from(audio).toString("base64"), mimeType: "audio/L16",
	}]);
	assert.equal(executor.calls[0]!.call.operation, "text-to-speech");
	assert.deepEqual(executor.calls[0]!.call.body, {
		model: "nvidia/magpie-tts-multilingual",
		text: "hello",
		language: "en-US",
		voice: "Magpie-Multilingual.EN-US.Aria",
		sample_rate: 44100,
	});
});

test("speech_to_text returns the Riva transcript and keeps base64 out of call artifacts", async (t) => {
	const audio = Buffer.alloc(44, 7).toString("base64");
	const h = await makeApp(t, () => jsonUpstream({ text: "hello world" }, { headers: { "content-type": "application/json" } }));
	const response = await callTool(h.app, "speech_to_text", { audio, format: "wav" });
	assert.deepEqual(response.result?.content, [{ type: "text", text: "hello world" }]);
	assert.equal(h.executor.calls[0]!.call.operation, "speech-to-text");
	assert.deepEqual(h.executor.calls[0]!.call.body, {
		model: "nvidia/parakeet-ctc-0.6b-asr", audio, format: "wav", language: "en-US",
	});
	await h.recorder.flush();
	const row = h.db.prepare("SELECT artifact_path FROM calls WHERE artifact_path IS NOT NULL").get() as { artifact_path: string };
	const artifact = readArtifactFile(h.dataDir, row.artifact_path);
	assert.equal(artifact.state, "ready");
	assert.ok(!JSON.stringify(artifact).includes(audio));
});

test("image_to_text uses chat completions with one data URL and redacts it from artifacts", async (t) => {
	const image = Buffer.from([1, 2, 3]).toString("base64");
	const h = await makeApp(t, () => jsonUpstream(chatCompletion("a fox")));
	const response = await callTool(h.app, "image_to_text", { image, mime_type: "image/png", prompt: "What is this?" });
	assert.deepEqual(response.result?.content, [{ type: "text", text: "a fox" }]);
	assert.equal(h.executor.calls[0]!.call.operation, "image-to-text");
	assert.deepEqual(h.executor.calls[0]!.call.body, {
		model: "google/gemma-3-12b-it",
		messages: [{
			role: "user",
			content: [
				{ type: "text", text: "What is this?" },
				{ type: "image_url", image_url: { url: `data:image/png;base64,${image}` } },
			],
		}],
	});
	await h.recorder.flush();
	const row = h.db.prepare("SELECT artifact_path FROM calls WHERE artifact_path IS NOT NULL").get() as { artifact_path: string };
	const artifact = readArtifactFile(h.dataDir, row.artifact_path);
	assert.equal(artifact.state, "ready");
	assert.ok(!JSON.stringify(artifact).includes(image));
});

test("MCP rejects invalid models, prompts, and base64 before upstream execution", async (t) => {
	const { app, executor } = await makeApp(t);
	for (const [name, args] of [
		["generate_image", { model: "nvidia/moonshotai/kimi-k3.1-pro", prompt: "x" }],
		["generate_image", { prompt: " " }],
		["generate_image", { prompt: "x", count: 2 }],
		["speech_to_text", { audio: "***" }],
		["image_to_text", { image: "***", mime_type: "image/png", prompt: "x" }],
	] as const) {
		const response = await callTool(app, name, args);
		assert.equal(response.result?.isError, true, name);
	}
	assert.equal(executor.calls.length, 0);
});

test("MCP rejects base64 input over 16 MiB before decoding", async (t) => {
	const { app, executor } = await makeApp(t);
	const response = await callTool(app, "speech_to_text", { audio: "A".repeat(22_369_625) });
	assert.equal(response.result?.isError, true);
	assert.match(JSON.stringify(response.result?.content), /16 MiB/);
	assert.equal(executor.calls.length, 0);
});

test("MCP reports unknown methods and upstream failures", async (t) => {
	const { app } = await makeApp(t, () => jsonUpstream({ error: { message: "bad voice" } }, { status: 400 }));
	const ping = await rpc(app, "ping");
	assert.deepEqual(ping.json().result, {});
	const unknown = await rpc(app, "not/a/method");
	assert.equal(unknown.json().error.code, -32601);
	const failed = await callTool(app, "text_to_speech", { text: "hello" });
	assert.equal(failed.result?.isError, true);
	assert.match(JSON.stringify(failed.result?.content), /bad voice/);
});

test("MCP tools respect disabled provider models", async (t) => {
	const { app, db, executor } = await makeApp(t);
	putSetting(db, "provider_alias.nim", "nvidia");
	syncProviderModels(db, "nvidia", [modelId("nvidia/magpie-tts-multilingual")]);
	setProviderModelEnabled(db, "nvidia", modelId("nvidia/magpie-tts-multilingual"), false);
	const response = await callTool(app, "text_to_speech", { text: "hello", model: "nim/nvidia/magpie-tts-multilingual" });
	assert.equal(response.result?.isError, true);
	assert.match(JSON.stringify(response.result?.content), /model .* is disabled/);
	assert.equal(executor.calls.length, 0);
	assert.equal(db.prepare("SELECT failure FROM calls").get()?.failure, "unknown_model");
});
