import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import { accountId } from "../../src/domain/ids.ts";
import { createCallRecorder, type CallRecorderEvent } from "../../src/logs/recorder.ts";
import { MAX_CALL_ARTIFACT_SECTION_BYTES, prepareArtifactForStorage } from "../../src/logs/artifact.ts";
import { collectEvents, makeArtifact, makeCall, tempDirs, testAttempt } from "./helpers.ts";

test("state transitions are written in order and emitted", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const recorder = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	const events = collectEvents(recorder);

	const call = makeCall();
	recorder.begin(call);
	recorder.update(call.id, { state: "streaming", firstByteAt: call.startedAt + 120 });
	recorder.addAttempt(call.id, testAttempt({ startedAt: call.startedAt }));
	recorder.finish(
		call.id,
		{ state: "done", endedAt: call.startedAt + 5000, status: 200, accountId: accountId("acct-1"), accountLabel: "main" },
		makeArtifact(),
	);
	await recorder.flush();

	const states = events.filter((e) => e.type === "upsert").map((e) => (e.type === "upsert" ? e.call.state : ""));
	assert.deepEqual(states, ["pending", "streaming", "streaming", "done"]);

	const last = events.at(-1);
	assert.equal(last?.type, "upsert");
	if (last?.type === "upsert") assert.equal(last.call.attempts.length, 1);

	const stored = recorder.update(call.id, { sticky: "kept" });
	assert.equal(stored?.sticky, "kept");

	const row = db.prepare("SELECT state, status, account_id FROM calls WHERE id = ?").get(call.id) as Record<string, unknown>;
	assert.equal(row.state, "done");
	assert.equal(row.status, 200);
	assert.equal(row.account_id, "acct-1");
	const attempts = db.prepare("SELECT COUNT(*) AS n FROM call_attempts WHERE call_id = ?").get(call.id) as { n: number };
	assert.equal(attempts.n, 1);
	db.close();
});

test("calls left pending or streaming are cancelled on startup", (t) => {
	const { db, dataDir } = tempDirs(t);
	const first = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	first.begin(makeCall({ id: "stale-1", state: "streaming" }));
	first.begin(makeCall({ id: "stale-2", state: "pending" }));
	first.begin(makeCall({ id: "fresh-1", state: "done", endedAt: 1 }));

	createCallRecorder({ db, dataDir, now: () => 2_000 });
	const rows = db.prepare("SELECT id, state, ended_at FROM calls ORDER BY id").all() as Array<Record<string, unknown>>;
	const byId = new Map(rows.map((r) => [r.id, r]));
	assert.equal(byId.get("stale-1")?.state, "cancelled");
	assert.equal(byId.get("stale-1")?.ended_at, 2_000);
	assert.equal(byId.get("stale-2")?.state, "cancelled");
	assert.equal(byId.get("fresh-1")?.state, "done");
	assert.equal(byId.get("fresh-1")?.ended_at, 1);
	db.close();
});

test("artifact is written 0600 under calls/YYYY-MM-DD and readable", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const recorder = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	const call = makeCall({ id: "art-1" });
	recorder.begin(call);
	recorder.finish(call.id, { state: "done", endedAt: call.startedAt + 900, status: 200 }, makeArtifact({
		clientRequest: { prompt: "client-side" },
		attempts: [{ upstreamRequest: { prompt: "up" }, upstreamResponse: { text: "down" } }],
		clientResponse: { text: "client" },
	}));
	await recorder.flush();

	const day = new Date(call.startedAt).toISOString().slice(0, 10);
	const rel = `calls/${day}/art-1.json.zst`;
	const abs = join(dataDir, rel);
	assert.equal(statSync(abs).mode & 0o777, 0o600);
	assert.equal(statSync(join(dataDir, "calls", day)).mode & 0o777, 0o700);

	const parsed = JSON.parse(zstdDecompressSync(readFileSync(abs)).toString("utf8")) as {
		schemaVersion: number;
		call: { id: string };
		clientRequest: unknown;
		attempts: Array<{ upstreamRequest: unknown; upstreamResponse: unknown }>;
		clientResponse: unknown;
	};
	assert.equal(parsed.schemaVersion, 1);
	assert.equal(parsed.call.id, "art-1");
	assert.deepEqual(parsed.clientRequest, { prompt: "client-side" });
	assert.deepEqual(parsed.attempts[0]?.upstreamRequest, { prompt: "up" });
	assert.deepEqual(parsed.clientResponse, { text: "client" });

	const row = db.prepare("SELECT artifact_path, artifact_bytes, artifact_sha256 FROM calls WHERE id = ?").get(call.id) as Record<string, unknown>;
	assert.equal(row.artifact_path, rel);
	assert.equal(typeof row.artifact_bytes, "number");
	assert.equal(typeof row.artifact_sha256, "string");
	db.close();
});

test("artifact redacts every secret shape", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const recorder = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	const call = makeCall({ id: "redact-1" });
	recorder.begin(call);
	const artifact = makeArtifact({
		clientRequest: {
			headers: {
				authorization: "Bearer topsecret",
				"x-api-key": "key1",
				"X-Goog-Api-Key": "key2",
				cookie: "session=abc",
				"x-custom": "keepme",
			},
			credentials: {
				access_token: "at",
				refresh_token: "rt",
				api_key: "ak",
				apiKey: "ak2",
				key: "plainkey",
				nested: { Authorization: "Bearer nested-secret" },
			},
			pairs: [["authorization", "Bearer tuple-secret"]],
			note: "Bearer free-text-secret",
		},
	});
	recorder.finish(call.id, { state: "done", endedAt: 1, status: 200 }, artifact);
	await recorder.flush();

	const day = new Date(call.startedAt).toISOString().slice(0, 10);
	const text = zstdDecompressSync(readFileSync(join(dataDir, `calls/${day}/redact-1.json.zst`))).toString("utf8");
	for (const secret of ["topsecret", "key1", "key2", "session=abc", "tuple-secret", "free-text-secret", "nested-secret", "plainkey"]) {
		assert.equal(text.includes(secret), false, `leaked: ${secret}`);
	}
	const parsed = JSON.parse(text) as {
		clientRequest: {
			headers: Record<string, string>;
			credentials: Record<string, unknown>;
			pairs: unknown[];
			note: string;
		};
	};
	const req = parsed.clientRequest;
	assert.equal(req.headers.authorization, "[REDACTED]");
	assert.equal(req.headers["x-api-key"], "[REDACTED]");
	assert.equal(req.headers["X-Goog-Api-Key"], "[REDACTED]");
	assert.equal(req.headers.cookie, "[REDACTED]");
	assert.equal(req.headers["x-custom"], "keepme");
	assert.equal(req.credentials.access_token, "[REDACTED]");
	assert.equal(req.credentials.refresh_token, "[REDACTED]");
	assert.equal(req.credentials.api_key, "[REDACTED]");
	assert.equal(req.credentials.apiKey, "[REDACTED]");
	assert.equal(req.credentials.key, "[REDACTED]");
	assert.deepEqual(req.credentials.nested, { Authorization: "[REDACTED]" });
	assert.deepEqual(req.pairs, [["authorization", "[REDACTED]"]]);
	assert.equal(req.note, "Bearer [REDACTED]");
	db.close();
});

test("oversized artifact sections get the omission marker", () => {
	const call = makeCall();
	const big = "x".repeat(MAX_CALL_ARTIFACT_SECTION_BYTES + 1024);
	const marker = "[omitted: call log artifact size limit exceeded]";
	const stored = prepareArtifactForStorage(call, makeArtifact({
		clientRequest: big,
		attempts: [{ upstreamRequest: { blob: big }, upstreamResponse: "small" }],
		clientResponse: big,
	}));
	assert.equal(stored.clientRequest, marker);
	assert.equal(stored.clientResponse, marker);
	assert.equal(stored.attempts[0]?.upstreamRequest, marker);
	assert.equal(stored.attempts[0]?.upstreamResponse, "small");
});

test("retention bursts share one timer and one follow-up pass", (t) => {
	const { db, dataDir } = tempDirs(t);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	let now = 1_700_000_100_000;
	const recorder = createCallRecorder({ db, dataDir, now: () => now, retention: { days: 0 } });
	const deleteEvents: string[][] = [];
	let replacement = 0;
	recorder.subscribe((event) => {
		if (event.type !== "delete") return;
		deleteEvents.push(event.ids);
		recorder.begin(makeCall({
			id: `retention-replacement-${replacement++}`,
			state: "done",
			startedAt: now - 1,
			endedAt: now,
		}));
	});
	const finish = (id: string) => {
		recorder.begin(makeCall({ id, startedAt: now - 1 }));
		recorder.finish(id, { state: "done", endedAt: now }, null);
	};

	finish("retention-initial");
	assert.equal(deleteEvents.length, 1);

	for (let i = 0; i < 100; i++) finish(`retention-burst-${i}`);
	assert.equal(deleteEvents.length, 1);

	now += 60_000;
	t.mock.timers.tick(60_000);
	assert.equal(deleteEvents.length, 2);

	finish("retention-after-follow-up");
	assert.equal(deleteEvents.length, 2);
	db.close();
});
