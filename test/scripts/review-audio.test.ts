import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { REVIEW_AUDIO_MODEL, REVIEW_AUDIO_URL, reviewAudio } from "../../scripts/review-audio.ts";

function wav(seconds: number): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + seconds + seconds % 2, 4);
	header.write("WAVE", 8, "ascii");
	header.write("fmt ", 12, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(1, 24);
	header.writeUInt32LE(1, 28);
	header.writeUInt16LE(1, 32);
	header.writeUInt16LE(8, 34);
	header.write("data", 36, "ascii");
	header.writeUInt32LE(seconds, 40);
	return Buffer.concat([header, Buffer.alloc(seconds), seconds % 2 === 0 ? Buffer.alloc(0) : Buffer.alloc(1)]);
}

function response(text: string): Response {
	return new Response(JSON.stringify({ output_text: text }), { status: 200, headers: { "content-type": "application/json" } });
}

async function setup() {
	const dir = await mkdtemp(join(tmpdir(), "switchyard-review-audio-"));
	const files = [];
	for (const [name, seconds] of [["one.wav", 400], ["two.wav", 500], ["three.wav", 500]] as const) {
		const path = join(dir, name);
		await writeFile(path, wav(seconds));
		files.push(path);
	}
	return { dir, files, checkpoint: join(dir, "review.json") };
}

test("reviews ordered clips in 15-minute batches and carries text only", async (t) => {
	const { dir, files, checkpoint } = await setup();
	t.after(() => rm(dir, { recursive: true, force: true }));
	const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
	let call = 0;
	const result = await reviewAudio(checkpoint, "identify decisions", files, {
		fetch: async (url, init) => {
			const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
			requests.push({ url: String(url), body });
			call++;
			return response(call === 1
				? "Analysis\nfirst\nDecisions\nkeep one\nRemaining work\nreview three"
				: "Analysis\nsecond\nDecisions\nkeep two\nRemaining work\nfinish");
		},
	});
	assert.equal(requests.length, 2);
	assert.equal(requests[0]!.url, REVIEW_AUDIO_URL);
	assert.equal(requests[0]!.body.model, REVIEW_AUDIO_MODEL);
	assert.equal(requests[0]!.body.stream, false);
	const firstContent = (requests[0]!.body.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
	const secondContent = (requests[1]!.body.input as Array<{ content: Array<Record<string, unknown>> }>)[0]!.content;
	assert.equal(firstContent.filter((part) => part.type === "input_audio").length, 2);
	assert.equal(secondContent.filter((part) => part.type === "input_audio").length, 1);
	const secondText = secondContent[0]!.text as string;
	assert.match(secondText, /first/);
	assert.equal((JSON.stringify(requests[1]!.body).match(/data:audio\/wav;base64/g) ?? []).length, 1);
	assert.equal(result.nextIndex, 3);
	assert.equal(result.batches[0]!.clips.length, 2);
	assert.equal(result.batches[0]!.seconds, 900);
	assert.equal(result.batches[0]!.decisions, "keep one");
	assert.equal(result.batches[1]!.remainingWork, "finish");
	const saved = await readFile(checkpoint, "utf8");
	assert.doesNotMatch(saved, /data:audio\/wav;base64/);
	const stat = await import("node:fs/promises").then(({ stat }) => stat(checkpoint));
	assert.equal(stat.mode & 0o777, 0o600);
});

test("resumes from the last atomically saved batch", async (t) => {
	const { dir, files, checkpoint } = await setup();
	t.after(() => rm(dir, { recursive: true, force: true }));
	let attempts = 0;
	await assert.rejects(reviewAudio(checkpoint, "resume me", files, {
		fetch: async (_url, init) => {
			attempts++;
			if (attempts === 2) throw new Error("interrupted");
			const body = JSON.parse(String(init?.body)) as { input: Array<{ content: Array<Record<string, unknown>> }> };
			assert.equal(body.input[0]!.content.filter((part) => part.type === "input_audio").length, 2);
			return response("Analysis\nfirst\nDecisions\none\nRemaining work\ntwo");
		},
	}), /interrupted/);
	const partial = JSON.parse(await readFile(checkpoint, "utf8"));
	assert.equal(partial.nextIndex, 2);
	assert.equal(partial.batches.length, 1);
	const resumed = await reviewAudio(checkpoint, "resume me", files, {
		fetch: async (_url, init) => {
			const body = JSON.parse(String(init?.body)) as { input: Array<{ content: Array<Record<string, unknown>> }> };
			const content = body.input[0].content;
			assert.equal(content.filter((part) => part.type === "input_audio").length, 1);
			assert.match(String(content[0]!.text), /first/);
			return response("Analysis\nlast\nDecisions\ndone\nRemaining work\nnone");
		},
	});
	assert.equal(resumed.nextIndex, 3);
});

test("rejects changed inputs and mismatched state before sending audio", async (t) => {
	const { dir, files, checkpoint } = await setup();
	t.after(() => rm(dir, { recursive: true, force: true }));
	await reviewAudio(checkpoint, "fixed task", files, { fetch: async () => response("ok") });
	await writeFile(files[0]!, wav(401));
	let sent = false;
	await assert.rejects(reviewAudio(checkpoint, "fixed task", files, { fetch: async () => { sent = true; return response("no"); } }), /Checkpoint does not match/);
	assert.equal(sent, false);
	await assert.rejects(reviewAudio(checkpoint, "other task", files, { fetch: async () => response("no") }), /Checkpoint does not match/);
});

test("rejects a single clip longer than the batch limit", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "switchyard-review-audio-large-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const file = join(dir, "long.wav");
	await writeFile(file, wav(901));
	await assert.rejects(reviewAudio(join(dir, "review.json"), "too long", [file], { fetch: async () => response("no") }), /exceeds/);
});
