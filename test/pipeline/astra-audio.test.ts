import assert from "node:assert/strict";
import { test } from "node:test";
import { readArtifactFile } from "../../src/logs/artifact.ts";
import { addAccount, collectSink, input, jsonUpstream, makeHarness, sseUpstream, stubExecutor } from "./helpers.ts";
import { checkpointAudio, recoverAudio } from "../../src/pipeline/astra-audio.ts";

function wavDataUrl(seconds: number, options: { sampleRate?: number; channels?: number; bitsPerSample?: number; junk?: boolean; pcm?: boolean } = {}): string {
	const sampleRate = options.sampleRate ?? 1;
	const channels = options.channels ?? 1;
	const bitsPerSample = options.bitsPerSample ?? 8;
	const blockAlign = channels * bitsPerSample / 8;
	const byteRate = sampleRate * blockAlign;
	const dataSize = Math.max(0, Math.floor(seconds * byteRate));
	const chunks: Buffer[] = [];
	if (options.junk) {
		const junk = Buffer.from("JUNK", "ascii");
		const size = Buffer.alloc(4);
		size.writeUInt32LE(junk.length, 0);
		chunks.push(junk, size, junk);
	}
	const fmt = Buffer.alloc(24);
	fmt.write("fmt ", 0, "ascii");
	fmt.writeUInt32LE(16, 4);
	fmt.writeUInt16LE(options.pcm === false ? 3 : 1, 8);
	fmt.writeUInt16LE(channels, 10);
	fmt.writeUInt32LE(sampleRate, 12);
	fmt.writeUInt32LE(byteRate, 16);
	fmt.writeUInt16LE(blockAlign, 20);
	fmt.writeUInt16LE(bitsPerSample, 22);
	const dataHeader = Buffer.alloc(8);
	dataHeader.write("data", 0, "ascii");
	dataHeader.writeUInt32LE(dataSize, 4);
	const data = Buffer.alloc(dataSize);
	chunks.push(fmt, dataHeader, data, dataSize % 2 === 0 ? Buffer.alloc(0) : Buffer.alloc(1));
	const body = Buffer.concat(chunks);
	const riff = Buffer.alloc(12);
	riff.write("RIFF", 0, "ascii");
	riff.writeUInt32LE(body.length + 4, 4);
	riff.write("WAVE", 8, "ascii");
	return `data:audio/wav;base64,${Buffer.concat([riff, body]).toString("base64")}`;
}

function toolResult(callId: string, output: unknown[], type = "custom_tool_call_output") {
	return { type, call_id: callId, output };
}

function audio(audioUrl: string) {
	return { type: "input_audio", audio_url: audioUrl };
}

function truncatedWavDataUrl(): string {
	const bytes = Buffer.alloc(44);
	bytes.write("RIFF", 0, "ascii");
	bytes.writeUInt32LE(136, 4);
	bytes.write("WAVE", 8, "ascii");
	bytes.write("fmt ", 12, "ascii");
	bytes.writeUInt32LE(16, 16);
	bytes.writeUInt16LE(1, 20);
	bytes.writeUInt16LE(1, 22);
	bytes.writeUInt32LE(1, 24);
	bytes.writeUInt32LE(1, 28);
	bytes.writeUInt16LE(1, 32);
	bytes.writeUInt16LE(8, 34);
	bytes.write("data", 36, "ascii");
	bytes.writeUInt32LE(100, 40);
	return `data:audio/wav;base64,${bytes.toString("base64")}`;
}

test("checkpointAudio keeps identity and immutable input when no batch crosses 900 seconds", () => {
	const body = {
		model: "gpt-6.3-astra",
		input: [toolResult("call-1", [audio(wavDataUrl(900))]), { type: "message", role: "assistant", content: [{ type: "output_text", text: "done" }] }],
	};
	const before = structuredClone(body);
	const result = checkpointAudio(body);
	assert.strictEqual(result, body);
	assert.deepEqual(body, before);
});

test("checkpointAudio starts a new batch before cumulative duration exceeds 900 seconds", () => {
	const first = toolResult("call-old", [audio(wavDataUrl(900))]);
	const second = toolResult("call-new", [audio(wavDataUrl(1))]);
	const body = { input: [first, { type: "message", role: "assistant", content: "next" }, second] };
	const result = checkpointAudio(body) as typeof body;
	assert.notStrictEqual(result, body);
	assert.deepEqual((result.input[0] as { output: unknown[] }).output, [{ type: "input_text", text: "[audio checkpoint: call_id=call-old, clip_index=0]" }]);
	assert.deepEqual((result.input[2] as { output: unknown[] }).output, (second as { output: unknown[] }).output);
	assert.deepEqual((body.input[0] as { output: unknown[] }).output, [audio(wavDataUrl(900))]);
});

test("checkpointAudio keeps a batch whose cumulative duration is exactly 900 seconds", () => {
	const first = toolResult("call-first", [audio(wavDataUrl(899))]);
	const second = toolResult("call-second", [audio(wavDataUrl(1))]);
	const body = { input: [first, { type: "message", role: "assistant", content: "next" }, second] };
	assert.strictEqual(checkpointAudio(body), body);
});

test("checkpointAudio measures standard inline input_audio data with a WAV format", () => {
	const dataUrl = wavDataUrl(900);
	const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
	const body = {
		input: [
			toolResult("call-standard", [{ type: "input_audio", input_audio: { data: base64, format: "wav" } }]),
			{ type: "message", role: "assistant", content: "done" },
		],
	};
	assert.strictEqual(checkpointAudio(body), body);
});

test("checkpointAudio recognizes valid WAVs larger than the header inspection prefix", () => {
	const old = toolResult("call-large", [audio(wavDataUrl(3.125, { sampleRate: 16_000, bitsPerSample: 16 }))]);
	const newest = toolResult("call-new", [audio(wavDataUrl(898))]);
	const body = { input: [old, { type: "message", role: "assistant", content: "continue" }, newest] };
	const result = checkpointAudio(body) as typeof body;
	assert.notStrictEqual(result, body);
	assert.deepEqual((result.input[0] as { output: unknown[] }).output, [{ type: "input_text", text: "[audio checkpoint: call_id=call-large, clip_index=0]" }]);
});

test("checkpointAudio is deterministic and repeated checkpoints do not rewrite markers", () => {
	const body = {
		input: [
			toolResult("call-a", [audio(wavDataUrl(900))]),
			{ type: "function_call", call_id: "next", name: "continue", arguments: "{}" },
			toolResult("call-b", [audio(wavDataUrl(1))]),
		],
	};
	const first = checkpointAudio(body);
	const second = checkpointAudio(first);
	assert.deepEqual(second, first);
	assert.strictEqual(checkpointAudio(first), first);
});

test("checkpointAudio changes only processed tool audio and protects pending parallel outputs and user attachments", () => {
	const oldAudio = audio(wavDataUrl(900));
	const pendingA = audio(wavDataUrl(1));
	const pendingB = { type: "input_audio", data: Buffer.from("not wav").toString("base64"), format: "pcm" };
	const body = {
		input: [
			{ role: "user", content: [oldAudio] },
			toolResult("call-old", [oldAudio]),
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "keep every word" }] },
			toolResult("call-pending-a", [pendingA]),
			toolResult("call-pending-b", [pendingB]),
		],
	};
	const result = checkpointAudio(body) as typeof body;
	assert.deepEqual((result.input[0] as { content: unknown[] }).content, [oldAudio]);
	assert.deepEqual((result.input[1] as { output: unknown[] }).output, [{ type: "input_text", text: "[audio checkpoint: call_id=call-old, clip_index=0]" }]);
	assert.deepEqual((result.input[3] as { output: unknown[] }).output, [pendingA]);
	assert.deepEqual((result.input[4] as { output: unknown[] }).output, [pendingB]);
	assert.deepEqual((result.input[2] as { content: unknown[] }).content, [{ type: "output_text", text: "keep every word" }]);
});

test("checkpointAudio safely skips malformed, non-PCM, and unknown-format audio", () => {
	const malformed = { type: "input_audio", data: "%%%%", format: "wav" };
	const truncated = audio(truncatedWavDataUrl());
	const nonPcm = audio(wavDataUrl(901, { pcm: false }));
	const body = {
		input: [
			toolResult("call-malformed", [malformed]),
			{ type: "message", role: "assistant", content: "continue" },
			toolResult("call-truncated", [truncated]),
			{ type: "message", role: "assistant", content: "continue" },
			toolResult("call-nonpcm", [nonPcm]),
			{ type: "message", role: "assistant", content: "finish" },
			toolResult("call-unknown", [{ type: "input_audio", data: "AAAA", format: "mystery" }]),
		],
	};
	assert.strictEqual(checkpointAudio(body), body);
	const withJunk = { input: [toolResult("call-junk", [audio(wavDataUrl(901, { junk: true }) )]), { type: "message", role: "assistant", content: "done" }] };
	assert.strictEqual(checkpointAudio(withJunk), withJunk);
});

test("recoverAudio removes older processed WAV and non-WAV tool audio while preserving newest group and text", () => {
	const old = toolResult("call-old", [audio(wavDataUrl(1)), { type: "input_text", text: "supporting text" }]);
	const newest = toolResult("call-new", [
		{ type: "input_audio", data: Buffer.from("not wav").toString("base64"), format: "pcm" },
		{ type: "input_text", text: "new result text" },
	]);
	const body = {
		input: [
			old,
			{ type: "message", role: "assistant", content: [{ type: "output_text", text: "decision" }] },
			newest,
		],
	};
	const before = structuredClone(body);
	const result = recoverAudio(body) as typeof body;
	assert.deepEqual((result.input[0] as { output: unknown[] }).output, [{ type: "input_text", text: "supporting text" }]);
	assert.deepEqual((result.input[2] as { output: unknown[] }).output, (newest as { output: unknown[] }).output);
	assert.deepEqual(body, before);
});

test("recoverAudio protects pending and parallel tool results and returns null when nothing is safe", () => {
	const pending = {
		input: [
			toolResult("call-a", [audio(wavDataUrl(1))]),
			toolResult("call-b", [{ type: "input_audio", data: "AAAA", format: "pcm" }]),
		],
	};
	assert.strictEqual(recoverAudio(pending), null);
	assert.strictEqual(recoverAudio({ input: [{ type: "message", role: "user", content: [audio(wavDataUrl(1))] }] }), null);
});

test("recoverAudio keeps invalid audio and preserves an audio-only tool result", () => {
	const call = { type: "function_call", call_id: "call-old", name: "inspect", arguments: "{}" };
	const old = toolResult("call-old", [audio(wavDataUrl(1))]);
	const invalid = toolResult("call-invalid", [audio(truncatedWavDataUrl())]);
	const newest = toolResult("call-new", [audio(wavDataUrl(1))]);
	const body = { input: [call, old, invalid, { type: "message", role: "assistant", content: "next" }, newest] };
	const result = recoverAudio(body) as typeof body;
	assert.deepEqual(result.input[0], call);
	assert.deepEqual((result.input[1] as { output: unknown[] }).output, [{ type: "input_text", text: "[audio checkpoint: call_id=call-old, clip_index=0]" }]);
	assert.deepEqual(result.input[2], invalid);
});


const tooLarge = { error: { message: "The combined audio input is too large." } };
const oldAudioUrl = wavDataUrl(1);
const latestAudioUrl = wavDataUrl(1);
const oldAudio = {
	type: "custom_tool_call_output",
	call_id: "call_old",
	output: [{ type: "input_audio", input_audio: { data: oldAudioUrl.slice(oldAudioUrl.indexOf(",") + 1), format: "wav" } }],
};
const assistant = {
	type: "message",
	role: "assistant",
	content: [{ type: "output_text", text: "keep this history" }],
};
const latestAudio = {
	type: "custom_tool_call_output",
	call_id: "call_latest",
	output: [{ type: "input_audio", input_audio: { data: latestAudioUrl.slice(latestAudioUrl.indexOf(",") + 1), format: "wav" } }],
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
	assert.deepEqual(sentInput(executor.calls[1]!), [
		{ ...oldAudio, output: [{ type: "input_text", text: "[audio checkpoint: call_id=call_old, clip_index=0]" }] },
		assistant,
		latestAudio,
	]);
	assert.equal(executor.calls[0]?.account.id, executor.calls[1]?.account.id);
	await h.recorder.flush();
	const row = h.db.prepare("SELECT artifact_path FROM calls LIMIT 1").get() as { artifact_path: string | null };
	assert.ok(row.artifact_path);
	const artifact = readArtifactFile(h.dataDir, row.artifact_path);
	assert.equal(artifact.state, "ready");
	if (artifact.state === "ready") {
		const attempts = artifact.artifact.attempts.map((attempt) => attempt.upstreamRequest as { input: unknown[] });
		assert.equal(attempts.length, 2);
		assert.equal(attempts[0]!.input.length, 3);
		assert.equal(attempts[1]!.input.length, 3);
		assert.deepEqual((attempts[1]!.input[0] as { output: unknown[] }).output, [{ type: "input_text", text: "[audio checkpoint: call_id=call_old, clip_index=0]" }]);
		assert.ok(!JSON.stringify(artifact).includes(oldAudioUrl.slice(oldAudioUrl.indexOf(",") + 1)));
		assert.ok(!JSON.stringify(artifact).includes(latestAudioUrl.slice(latestAudioUrl.indexOf(",") + 1)));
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
	assert.deepEqual(sentInput(executor.calls[1]!), [
		{ ...oldAudio, output: [{ type: "input_text", text: "[audio checkpoint: call_id=call_old, clip_index=0]" }] },
		assistant,
		latestAudio,
	]);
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

test("recoverAudio removes older processed compressed audio (MP3/OGG/M4A/WebM) while skipping invalid headers", () => {
	const mp3 = audio(`data:audio/mpeg;base64,${Buffer.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00]).toString("base64")}`);
	const ogg = audio(`data:audio/ogg;base64,${Buffer.from("OggS\x00\x02\x00\x00", "latin1").toString("base64")}`);
	const m4a = audio(`data:audio/mp4;base64,${Buffer.from("\x00\x00\x00\x18ftypM4A ", "latin1").toString("base64")}`);
	const webm = audio(`data:audio/webm;base64,${Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x01, 0x00]).toString("base64")}`);
	const badMp3 = audio(`data:audio/mpeg;base64,${Buffer.from("not-an-mp3").toString("base64")}`);
	const body = {
		input: [
			toolResult("call-compressed", [mp3, ogg, m4a, webm, badMp3]),
			{ type: "message", role: "assistant", content: "continue" },
			toolResult("call-latest", [mp3]),
		],
	};
	const result = recoverAudio(body) as typeof body;
	assert.deepEqual((result.input[0] as { output: unknown[] }).output, [badMp3]);
	assert.deepEqual((result.input[2] as { output: unknown[] }).output, [mp3]);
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
