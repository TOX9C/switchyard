import type { Call, CallArtifact } from "../domain/call.ts";
import { CALL_LOG_BODY_OMITTED_FOR_SIZE_LIMIT } from "./artifact.ts";

// Admission bounds raw input before structured clone, independently of the
// worker's exact post-redaction JSON limit. Charge nodes/keys as well as text.
const MAX_SECTION_INPUT = 2 * 1024 * 1024;
const MAX_JOB_INPUT = 4 * 1024 * 1024;
export const MAX_ARTIFACT_ATTEMPTS = 64;
const MAX_DEPTH = 64;
const TOO_LARGE = Symbol();
const OMITTED = CALL_LOG_BODY_OMITTED_FOR_SIZE_LIMIT;

function copySection(value: unknown, budget: number, omitMediaBytes: boolean) {
	let left = Math.min(budget, MAX_SECTION_INPUT);
	const start = left;
	const ancestors = new WeakSet<object>();
	const charge = (size: number) => {
		if (size > left) throw TOO_LARGE;
		left -= size;
	};
	const copy = (input: unknown, depth: number, key = ""): unknown => {
		if (depth > MAX_DEPTH) throw TOO_LARGE;
		charge(32);
		if (typeof input === "string") {
			if (omitMediaBytes && (key === "audio" || key === "audio_url" || key === "data" || input.startsWith("data:"))) {
				return `[omitted ${input.length} base64 chars]`;
			}
			charge(input.length * 2);
			return input;
		}
		if (typeof input === "bigint") throw TOO_LARGE;
		if (input === null || typeof input === "boolean" || typeof input === "number") return input;
		if (typeof input !== "object") return undefined;
		// Never clone a view's (possibly much larger) backing store.
		if (ArrayBuffer.isView(input)) return `[binary ${input.byteLength} bytes]`;
		if (ancestors.has(input)) return "[circular]";
		ancestors.add(input);
		try {
			if (Array.isArray(input)) {
				if (input.length * 40 > left) throw TOO_LARGE;
				charge(input.length * 8);
				return input.map((entry) => copy(entry, depth + 1));
			}
			const out: Record<string, unknown> = Object.create(null);
			// V8 can enumerate all keys before the first iteration (no lazy own-key
			// API). This work scales with input width, e.g. Fastify's request body
			// limit for parsed bodies, not the snapshot budget below.
			for (const name in input) {
				const descriptor = Object.getOwnPropertyDescriptor(input, name);
				if (descriptor === undefined) continue;
				charge(32 + name.length * 2);
				out[name] = copy(descriptor.value, depth + 1, name);
			}
			return out;
		} finally {
			ancestors.delete(input);
		}
	};
	try {
		return { value: copy(value, 0), used: start - left };
	} catch (error) {
		if (error !== TOO_LARGE) throw error;
		return { value: OMITTED, used: start - left };
	}
}

export function createArtifactCapture(budget = MAX_JOB_INPUT) {
	return (value: unknown, omitMediaBytes = false): unknown => {
		if (budget < 32) return OMITTED;
		const section = copySection(value, budget, omitMediaBytes);
		budget -= section.used;
		return section.value;
	};
}

export type ArtifactJob = { call: Call; artifact: CallArtifact };

export function captureArtifactJob(call: Call, artifact: CallArtifact): ArtifactJob | null {
	const capturedCall = copySection(call, MAX_JOB_INPUT, false);
	if (capturedCall.value === OMITTED) return null;
	const capture = createArtifactCapture(MAX_JOB_INPUT - capturedCall.used);
	const clientRequest = capture(artifact.clientRequest);
	const clientResponse = capture(artifact.clientResponse);
	const attempts = artifact.attempts.slice(0, MAX_ARTIFACT_ATTEMPTS).map((attempt) => ({
		upstreamRequest: capture(attempt.upstreamRequest),
		upstreamResponse: capture(attempt.upstreamResponse),
	}));
	return { call: capturedCall.value as Call, artifact: { clientRequest, attempts, clientResponse } };
}
