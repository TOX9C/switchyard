import { createHash, randomUUID } from "node:crypto";
import { chmod, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { wavSeconds } from "../src/pipeline/astra-audio.ts";

export const REVIEW_AUDIO_URL = "http://127.0.0.1:20128/v1/responses";
export const REVIEW_AUDIO_MODEL = "codex/gpt-6.3-astra";
export const MAX_BATCH_SECONDS = 15 * 60;

type InputFingerprint = {
	path: string;
	bytes: number;
	seconds: number;
	sha256: string;
};

export type ReviewBatch = {
	clips: string[];
	seconds: number;
	analysis: string;
	decisions: string;
	remainingWork: string;
};

export type ReviewCheckpoint = {
	version: 1;
	task: string;
	files: InputFingerprint[];
	nextIndex: number;
	context: string;
	batches: ReviewBatch[];
};

type FetchLike = typeof fetch;

export type ReviewAudioOptions = {
	fetch?: FetchLike;
	maxBatchSeconds?: number;
};

type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fingerprint(bytes: Uint8Array): string {
	return createHash("sha256").update(bytes).digest("hex");
}

async function inspectFile(path: string): Promise<InputFingerprint> {
	const canonical = await realpath(path);
	const bytes = await readFile(canonical);
	const base64 = bytes.toString("base64");
	const seconds = wavSeconds(base64);
	if (seconds === null || !Number.isFinite(seconds) || seconds < 0) {
		throw new Error(`Invalid PCM WAV file: ${path}`);
	}
	return { path: canonical, bytes: bytes.byteLength, seconds, sha256: fingerprint(bytes) };
}

async function readAudio(file: InputFingerprint): Promise<string> {
	const bytes = await readFile(file.path);
	const actualHash = fingerprint(bytes);
	if (bytes.byteLength !== file.bytes || actualHash !== file.sha256) {
		throw new Error(`Input changed since checkpoint: ${file.path}`);
	}
	return bytes.toString("base64");
}

function sameFiles(left: readonly InputFingerprint[], right: readonly InputFingerprint[]): boolean {
	return left.length === right.length && left.every((file, index) => {
		const other = right[index];
		return isFingerprint(file) && other !== undefined && isFingerprint(other) && file.path === other.path &&
			file.bytes === other.bytes && file.seconds === other.seconds && file.sha256 === other.sha256;
	});
}

function isFingerprint(value: unknown): value is InputFingerprint {
	return isRecord(value) && typeof value.path === "string" && value.path !== "" &&
		typeof value.bytes === "number" && Number.isInteger(value.bytes) && value.bytes >= 0 &&
		typeof value.seconds === "number" && Number.isFinite(value.seconds) && value.seconds >= 0 &&
		typeof value.sha256 === "string" && /^[0-9a-f]{64}$/.test(value.sha256);
}

function assertBatch(batch: unknown, expectedFiles: readonly InputFingerprint[], start: number): number {
	if (!isRecord(batch) || !Array.isArray(batch.clips) || !batch.clips.every((clip) => typeof clip === "string") ||
		typeof batch.seconds !== "number" || !Number.isFinite(batch.seconds) ||
		typeof batch.analysis !== "string" || typeof batch.decisions !== "string" || typeof batch.remainingWork !== "string") {
		throw new Error("Invalid audio review checkpoint batch");
	}
	if (batch.clips.length === 0) throw new Error("Invalid audio review checkpoint batch");
	let cursor = start;
	let seconds = 0;
	for (const clip of batch.clips) {
		const file = expectedFiles[cursor];
		if (file === undefined || file.path !== clip) throw new Error("Audio review checkpoint clips do not match inputs");
		seconds += file.seconds;
		cursor++;
	}
	if (Math.abs(seconds - batch.seconds) > 0.001) throw new Error("Audio review checkpoint duration does not match inputs");
	return cursor;
}

function parseCheckpoint(value: unknown, files: readonly InputFingerprint[], task: string): ReviewCheckpoint {
	if (!isRecord(value) || value.version !== 1 || value.task !== task || !Array.isArray(value.files) ||
		!Array.isArray(value.batches) || typeof value.nextIndex !== "number" || !Number.isInteger(value.nextIndex) ||
		value.nextIndex < 0 || value.nextIndex > files.length || typeof value.context !== "string") {
		throw new Error("Checkpoint does not match this audio review task");
	}
	if (!sameFiles(value.files as InputFingerprint[], files)) throw new Error("Checkpoint does not match the input files");
	let cursor = 0;
	for (const batch of value.batches) cursor = assertBatch(batch, files, cursor);
	if (cursor !== value.nextIndex || value.batches.length === 0 && value.nextIndex !== 0) {
		throw new Error("Invalid audio review checkpoint progress");
	}
	return {
		version: 1,
		task,
		files: files.map((file) => ({ ...file })),
		nextIndex: value.nextIndex,
		context: value.context,
		batches: value.batches as ReviewBatch[],
	};
}

async function loadCheckpoint(path: string, files: readonly InputFingerprint[], task: string): Promise<ReviewCheckpoint | null> {
	try {
		await chmod(path, 0o600);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		return null;
	}
	const raw = await readFile(path, "utf8");
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		throw new Error("Invalid audio review checkpoint JSON");
	}
	return parseCheckpoint(parsed, files, task);
}

async function saveCheckpoint(path: string, checkpoint: ReviewCheckpoint): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify(checkpoint, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		await rename(temporary, path);
		await chmod(path, 0o600);
	} finally {
		await rm(temporary, { force: true });
	}
}

function promptFor(task: string, context: string, clips: readonly string[]): string {
	const prior = context === "" ? "There is no prior batch review." : `Prior batch review, text only:\n${context}`;
	return [
		`Review the ordered PCM audio clips for this task: ${task}`,
		prior,
		"Clip references in this batch, in order:",
		...clips.map((clip, index) => `${index + 1}. ${clip}`),
		"Listen to every clip and return useful written notes with these headings exactly:",
		"Analysis",
		"Decisions",
		"Remaining work",
		"Keep the notes concrete and carry forward only text. Do not claim to have reviewed clips that were not supplied.",
	].join("\n\n");
}

function outputText(body: unknown): string {
	if (!isRecord(body)) return "";
	if (typeof body.output_text === "string") return body.output_text.trim();
	const output = body.output;
	if (!Array.isArray(output)) return "";
	const parts: string[] = [];
	for (const item of output) {
		if (!isRecord(item) || !Array.isArray(item.content)) continue;
		for (const part of item.content) {
			if (!isRecord(part)) continue;
			if (typeof part.text === "string") parts.push(part.text);
			else if (typeof part.refusal === "string") parts.push(part.refusal);
		}
	}
	return parts.join("\n").trim();
}

function section(text: string, heading: string): string {
	const escaped = heading.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = text.match(new RegExp(`(?:^|\\n)\\s*(?:#+\\s*)?${escaped}\\s*:?\\s*([\\s\\S]*?)(?=\\n\\s*(?:#+\\s*)?(?:Analysis|Decisions|Remaining work)\\s*:?|$)`, "i"));
	return match?.[1]?.trim() ?? "";
}

async function requestBatch(
	task: string,
	context: string,
	files: readonly InputFingerprint[],
	options: ReviewAudioOptions,
): Promise<{ text: string; seconds: number }> {
	const audio = await Promise.all(files.map(async (file) => ({
		path: file.path,
		data: await readAudio(file),
		seconds: file.seconds,
	})));
	const content: RecordValue[] = [{ type: "input_text", text: promptFor(task, context, audio.map((clip) => clip.path)) }];
	for (const clip of audio) content.push({ type: "input_audio", audio_url: `data:audio/wav;base64,${clip.data}` });
	const fetchImpl = options.fetch ?? fetch;
	const response = await fetchImpl(REVIEW_AUDIO_URL, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ model: REVIEW_AUDIO_MODEL, stream: false, input: [{ role: "user", content }] }),
	});
	if (!response.ok) throw new Error(`Audio review request failed with HTTP ${response.status}`);
	const text = outputText(await response.json());
	if (text === "") throw new Error("Audio review returned no written analysis");
	return { text, seconds: audio.reduce((sum, clip) => sum + clip.seconds, 0) };
}

export async function reviewAudio(
	checkpointPath: string,
	task: string,
	inputPaths: readonly string[],
	options: ReviewAudioOptions = {},
): Promise<ReviewCheckpoint> {
	if (task.trim() === "") throw new Error("Review task must not be empty");
	if (inputPaths.length === 0) throw new Error("At least one WAV file is required");
	const maxBatchSeconds = options.maxBatchSeconds ?? MAX_BATCH_SECONDS;
	if (!Number.isFinite(maxBatchSeconds) || maxBatchSeconds <= 0) throw new Error("Invalid batch duration");
	const files: InputFingerprint[] = [];
	const seen = new Set<string>();
	for (const path of inputPaths) {
		const file = await inspectFile(resolve(path));
		if (seen.has(file.path)) throw new Error(`Duplicate input file: ${path}`);
		if (file.seconds > maxBatchSeconds) throw new Error(`Audio clip exceeds the ${maxBatchSeconds}-second batch limit: ${path}`);
		seen.add(file.path);
		files.push(file);
	}

	const checkpointFile = resolve(checkpointPath);
	let checkpoint = await loadCheckpoint(checkpointFile, files, task);
	if (checkpoint === null) {
		checkpoint = { version: 1, task, files, nextIndex: 0, context: "", batches: [] };
		await saveCheckpoint(checkpointFile, checkpoint);
	}

	while (checkpoint.nextIndex < files.length) {
		const batch: InputFingerprint[] = [];
		let seconds = 0;
		for (let index = checkpoint.nextIndex; index < files.length; index++) {
			const file = files[index]!;
			if (batch.length > 0 && seconds + file.seconds > maxBatchSeconds) break;
			batch.push(file);
			seconds += file.seconds;
		}
		if (batch.length === 0) throw new Error("Unable to form an audio review batch");
		const result = await requestBatch(task, checkpoint.context, batch, options);
		const nextIndex: number = checkpoint.nextIndex + batch.length;
		checkpoint = {
			...checkpoint,
			nextIndex,
			context: result.text,
			batches: [...checkpoint.batches, {
				clips: batch.map((file) => file.path),
				seconds: result.seconds,
				analysis: result.text,
				decisions: section(result.text, "Decisions"),
				remainingWork: section(result.text, "Remaining work"),
			}],
		};
		await saveCheckpoint(checkpointFile, checkpoint);
	}
	return checkpoint;
}

if (import.meta.main) {
	const [, , checkpoint, task, ...files] = process.argv;
	if (checkpoint === undefined || task === undefined || files.length === 0) {
		throw new Error("Usage: node scripts/review-audio.ts CHECKPOINT.json 'review task' FILE.wav ...");
	}
	const result = await reviewAudio(checkpoint, task, files);
	process.stdout.write(`Reviewed ${result.nextIndex} clip${result.nextIndex === 1 ? "" : "s"} in ${result.batches.length} batch${result.batches.length === 1 ? "" : "es"}.\n`);
}
