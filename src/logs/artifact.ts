// Ported from omniroute/src/lib/usage/callLogArtifacts.ts and
// src/lib/logPayloads.ts @ d3f06ea6 (artifact layout, size-limit markers,
// secret redaction), reshaped to CallArtifact and .json.zst files.
import { redactDiagnostic } from "../credentials/redact.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import type { Call, CallArtifact } from "../domain/call.ts";

export const CALL_LOG_SIZE_LIMIT_REASON = "call_log_artifact_size_limit_exceeded";
export const CALL_LOG_BODY_OMITTED_FOR_SIZE_LIMIT =
	"[omitted: call log artifact size limit exceeded]";

export const MAX_CALL_ARTIFACT_SECTION_BYTES = 512 * 1024;

const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

const REDACTED = "[REDACTED]";

// Header names and credential JSON fields that must never reach disk. Keys are
// matched after lowercasing and stripping '-' and '_', so "x-api-key",
// "x_api_key" and "X-Api-Key" all collapse to the same entry.
const SENSITIVE_KEYS = new Set([
	"authorization",
	"xapikey",
	"xgoogapikey",
	"cookie",
	"setcookie",
	"accesstoken",
	"refreshtoken",
	"clientsecret",
	"idtoken",
	"proxyauthorization",
	"apikey",
	"key",
]);

type JsonRecord = Record<string, unknown>;

function normalizeKey(key: string): string {
	return key.toLowerCase().replace(/[-_]/g, "");
}

function isSensitiveKey(key: string): boolean {
	return SENSITIVE_KEYS.has(normalizeKey(key));
}

function isOpaqueBinary(value: unknown): value is ArrayBufferView {
	return ArrayBuffer.isView(value);
}

function describeOpaqueBinary(value: ArrayBufferView): string {
	return `[binary ${value.byteLength} bytes]`;
}

function redactValue(value: unknown, seen: WeakSet<object>): unknown {
	if (typeof value === "string") {
		return redactDiagnostic(value);
	}
	if (value === null || typeof value !== "object") return value;
	if (isOpaqueBinary(value)) return describeOpaqueBinary(value);
	if (seen.has(value)) return "[circular]";
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			// Header lists are sometimes stored as [name, value] tuples.
			if (value.length === 2 && typeof value[0] === "string" && isSensitiveKey(value[0])) {
				return [value[0], REDACTED];
			}
			return value.map((item) => redactValue(item, seen));
		}
		const record = value as JsonRecord;
		// { name: "authorization", value: "..." } header entries.
		const name = typeof record.name === "string" ? record.name : null;
		const out: JsonRecord = {};
		for (const [key, entry] of Object.entries(record)) {
			if (isSensitiveKey(key)) {
				out[key] = REDACTED;
			} else if (name !== null && isSensitiveKey(name) && key === "value") {
				out[key] = REDACTED;
			} else {
				out[key] = redactValue(entry, seen);
			}
		}
		return out;
	} finally {
		seen.delete(value);
	}
}

export function redactSecrets(value: unknown): unknown {
	return redactValue(value, new WeakSet());
}

function capSection(value: unknown): unknown {
	if (value === null || value === undefined) return value ?? null;
	let serialized: string;
	try {
		serialized = JSON.stringify(value);
	} catch {
		serialized = String(value);
	}
	if (Buffer.byteLength(serialized, "utf8") <= MAX_CALL_ARTIFACT_SECTION_BYTES) return value;
	return CALL_LOG_BODY_OMITTED_FOR_SIZE_LIMIT;
}

export type StoredCallArtifact = {
	schemaVersion: 1;
	call: Call;
	clientRequest: unknown;
	attempts: ReadonlyArray<{ upstreamRequest: unknown; upstreamResponse: unknown }>;
	clientResponse: unknown;
};

export function buildStoredArtifact(call: Call, artifact: CallArtifact): StoredCallArtifact {
	return {
		schemaVersion: 1,
		call,
		clientRequest: artifact.clientRequest ?? null,
		attempts: artifact.attempts.map((attempt) => ({
			upstreamRequest: attempt.upstreamRequest ?? null,
			upstreamResponse: attempt.upstreamResponse ?? null,
		})),
		clientResponse: artifact.clientResponse ?? null,
	};
}

// Redact first so no secret is ever serialized into a capped section, then cap
// each payload section at 512 KB with the OmniRoute omission marker.
export function prepareArtifactForStorage(call: Call, artifact: CallArtifact): StoredCallArtifact {
	const stored = buildStoredArtifact(call, artifact);
	const redacted = redactSecrets(stored) as StoredCallArtifact;
	return {
		...redacted,
		clientRequest: capSection(redacted.clientRequest),
		attempts: redacted.attempts.map((attempt) => ({
			upstreamRequest: capSection(attempt.upstreamRequest),
			upstreamResponse: capSection(attempt.upstreamResponse),
		})),
		clientResponse: capSection(redacted.clientResponse),
	};
}

export function artifactRelativePath(startedAt: number, id: string): string {
	const date = new Date(startedAt);
	const day = Number.isNaN(date.getTime()) ? new Date() : date;
	const yyyy = day.getUTCFullYear();
	const mm = String(day.getUTCMonth() + 1).padStart(2, "0");
	const dd = String(day.getUTCDate()).padStart(2, "0");
	return `calls/${yyyy}-${mm}-${dd}/${id}.json.zst`;
}

export type CompressedArtifact = { compressed: Uint8Array; sha256: string };

export function compressArtifact(payload: StoredCallArtifact): CompressedArtifact {
	const compressed = zstdCompressSync(JSON.stringify(payload));
	return { compressed, sha256: createHash("sha256").update(compressed).digest("hex") };
}

async function ensurePrivateDir(dir: string): Promise<void> {
	await mkdir(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
	try {
		await chmod(dir, PRIVATE_DIR_MODE);
	} catch {
		// Best effort: the file itself is still written 0600.
	}
}

// The caller reserves the compressed size before the temp file hits disk.
export async function writeArtifactFile(
	dataDir: string,
	relativePath: string,
	compressed: Uint8Array,
): Promise<void> {
	const absPath = join(dataDir, relativePath);
	const tmpPath = `${absPath}.${process.pid}.${Date.now()}.tmp`;
	try {
		await ensurePrivateDir(dirname(absPath));
		await writeFile(tmpPath, compressed, { mode: PRIVATE_FILE_MODE, flag: "wx" });
		await rename(tmpPath, absPath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
			await rm(tmpPath, { force: true }).catch(() => {});
		}
		throw error;
	}
}

export type ArtifactReadResult =
	| { state: "ready"; artifact: CallArtifact; stored: StoredCallArtifact }
	| { state: "missing" | "corrupt"; artifact: null; stored: null };

export function readArtifactFile(dataDir: string, relativePath: string): ArtifactReadResult {
	const absPath = join(dataDir, relativePath);
	let compressed: Buffer;
	try {
		compressed = readFileSync(absPath);
	} catch {
		return { state: "missing", artifact: null, stored: null };
	}
	try {
		const stored = JSON.parse(zstdDecompressSync(compressed).toString("utf8")) as StoredCallArtifact;
		return {
			state: "ready",
			stored,
			artifact: {
				clientRequest: stored.clientRequest ?? null,
				attempts: stored.attempts ?? [],
				clientResponse: stored.clientResponse ?? null,
			},
		};
	} catch {
		return { state: "corrupt", artifact: null, stored: null };
	}
}
