import assert from "node:assert/strict";
import { test } from "node:test";
import { checkpointAudio, recoverAudio } from "../../src/pipeline/astra-audio.ts";

function wavDataUrl(seconds: number, options: { sampleRate?: number; junk?: boolean; pcm?: boolean } = {}): string {
	const sampleRate = options.sampleRate ?? 1;
	const channels = 1;
	const bitsPerSample = 8;
	const blockAlign = channels;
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
	chunks.push(fmt, dataHeader, data);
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
	const nonPcm = audio(wavDataUrl(901, { pcm: false }));
	const body = {
		input: [
			toolResult("call-malformed", [malformed]),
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
