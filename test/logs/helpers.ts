import type { Attempt, Call, CallArtifact } from "../../src/domain/call.ts";
import type { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { accountId, modelId, providerId } from "../../src/domain/ids.ts";
import { openDb } from "../../src/storage/db.ts";
import type { CallRecorder, CallRecorderEvent } from "../../src/logs/recorder.ts";

export function makeCall(overrides: Partial<Call> = {}): Call {
	return {
		id: "call-test-1",
		state: "pending",
		startedAt: 1_700_000_000_000,
		firstByteAt: null,
		endedAt: null,
		client: "omp",
		clientProtocol: "openai-chat",
		stream: true,
		provider: providerId("nvidia"),
		model: modelId("nvidia/test-model"),
		sessionId: null,
		accountId: null,
		accountLabel: null,
		sticky: null,
		status: null,
		failure: null,
		errorSummary: null,
		tokens: null,
		attempts: [],
		...overrides,
	};
}

export function makeArtifact(overrides: Partial<CallArtifact> = {}): CallArtifact {
	return {
		clientRequest: { model: "nvidia/test-model", messages: [{ role: "user", content: "hi" }] },
		attempts: [{ upstreamRequest: { url: "https://api.example.com/v1" }, upstreamResponse: { ok: true } }],
		clientResponse: { choices: [] },
		...overrides,
	};
}

export function tempDirs(t: TestContext): { db: DatabaseSync; dataDir: string } {
	const dir = mkdtempSync(join(tmpdir(), "switchyard-logs-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return { db: openDb(join(dir, "switchyard.sqlite")), dataDir: join(dir, "data") };
}

export function collectEvents(recorder: CallRecorder): CallRecorderEvent[] {
	const events: CallRecorderEvent[] = [];
	recorder.subscribe((event) => events.push(event));
	return events;
}

export function testAttempt(overrides: Partial<Attempt> = {}): Attempt {
	return {
		accountId: accountId("acct-1"),
		accountLabel: "main",
		startedAt: 1_700_000_000_000,
		endedAt: null,
		status: null,
		failure: null,
		errorSummary: null,
		benched: null,
		...overrides,
	};
}
