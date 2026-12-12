import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { zstdDecompressSync } from "node:zlib";
import type { CallArtifact } from "../../src/domain/call.ts";
import { accountId } from "../../src/domain/ids.ts";
import { createCallRecorder, type CallRecorderEvent } from "../../src/logs/recorder.ts";
import { MAX_CALL_ARTIFACT_SECTION_BYTES, prepareArtifactForStorage } from "../../src/logs/artifact.ts";
import { getCallDetail } from "../../src/logs/query.ts";
import { putSetting } from "../../src/storage/settings.ts";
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
	assert.deepEqual(states, ["pending", "streaming", "streaming", "done", "done"]);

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

test("calls left pending or streaming are cancelled on startup", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const first = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	first.begin(makeCall({ id: "stale-1", state: "streaming" }));
	first.begin(makeCall({ id: "stale-2", state: "pending" }));
	first.begin(makeCall({ id: "fresh-1", state: "done", endedAt: 1 }));

	await first.close();
	const second = createCallRecorder({ db, dataDir, now: () => 1_700_000_200_000 });
	const rows = db.prepare("SELECT id, state, ended_at FROM calls ORDER BY id").all() as Array<Record<string, unknown>>;
	const byId = new Map(rows.map((r) => [r.id, r]));
	assert.equal(byId.get("stale-1")?.state, "cancelled");
	assert.equal(byId.get("stale-1")?.ended_at, 1_700_000_200_000);
	assert.equal(byId.get("stale-2")?.state, "cancelled");
	assert.equal(byId.get("fresh-1")?.state, "done");
	assert.equal(byId.get("fresh-1")?.ended_at, 1);
	await second.close();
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

test("finish publishes metadata synchronously and notifies again only once the artifact is readable", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const recorder = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	const call = makeCall({ id: "async-ready" });
	const states: Array<string | undefined> = [];
	recorder.subscribe((event) => {
		if (event.type === "upsert" && event.call.state === "done") {
			states.push(getCallDetail(db, dataDir, event.call.id)?.artifactState);
		}
	});
	recorder.begin(call);
	assert.equal(recorder.finish(call.id, { state: "done" }, makeArtifact())?.state, "done");
	assert.equal(getCallDetail(db, dataDir, call.id)?.artifactState, "none");
	await recorder.close();
	assert.deepEqual(states, ["none", "ready"]);
	db.close();
});

test("a burst drops excess payload work but keeps every terminal row", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const recorder = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	const artifact = makeArtifact();
	for (let i = 0; i < 64; i++) {
		const call = makeCall({ id: `burst-${i}` });
		recorder.begin(call);
		recorder.finish(call.id, { state: "failed" }, artifact);
	}
	await recorder.flush();
	const counts = db.prepare("SELECT COUNT(*) AS calls, COUNT(artifact_path) AS payloads FROM calls WHERE state = 'failed'").get() as { calls: number; payloads: number };
	assert.equal(counts.calls, 64);
	assert.ok(counts.payloads > 0 && counts.payloads < counts.calls, `published ${counts.payloads} payloads`);
	db.close();
});

test("publishes no failed artifact larger than the cap between retention passes", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const now = 1_700_000_100_000;
	const recorder = createCallRecorder({ db, dataDir, now: () => now, retention: { bytes: 50 } });
	const finish = (id: string, artifact: CallArtifact | null) => {
		recorder.begin(makeCall({ id }));
		recorder.finish(id, { state: "failed", endedAt: now }, artifact);
	};
	finish("initial-maintenance", null);
	await recorder.flush();
	finish("over-budget", makeArtifact());
	await recorder.flush();
	const detail = getCallDetail(db, dataDir, "over-budget");
	assert.equal(detail?.call.state, "failed");
	assert.equal(detail?.artifactState, "none");
	db.close();
});

test("publish makes room for a new failure without crossing the byte cap", async (t) => {
	const { db, dataDir } = tempDirs(t);
	let now = 1_700_000_100_000;
	const recorder = createCallRecorder({ db, dataDir, now: () => now });
	const finish = (id: string) => {
		recorder.begin(makeCall({ id, startedAt: now++ }));
		recorder.finish(id, { state: "failed" }, makeArtifact());
	};
	finish("failed-a");
	await recorder.flush();
	const first = getCallDetail(db, dataDir, "failed-a");
	assert.ok(first?.artifactBytes);
	const cap = first.artifactBytes + 32;
	putSetting(db, "logs.retentionBytes", cap);
	finish("failed-b");
	await recorder.flush();
	assert.equal(getCallDetail(db, dataDir, "failed-a")?.artifactState, "none");
	const second = getCallDetail(db, dataDir, "failed-b");
	assert.equal(second?.artifactState, "ready");
	assert.ok(second.artifactBytes && second.artifactBytes <= cap);
	assert.equal(getCallDetail(db, dataDir, "failed-a")?.call.state, "failed");
	await recorder.close();
	db.close();
});

test("capture bounds wide and oversized sections without losing the other sections", async (t) => {
	const { db, dataDir } = tempDirs(t);
	const recorder = createCallRecorder({ db, dataDir, now: () => 1_700_000_100_000 });
	const call = makeCall({ id: "bounded-input" });
	recorder.begin(call);
	const sparse = new Array(10_000_000);
	recorder.finish(call.id, { state: "done" }, makeArtifact({
		clientRequest: { text: "x".repeat(3 * 1024 * 1024) },
		attempts: [{ upstreamRequest: sparse, upstreamResponse: "small" }],
		clientResponse: { text: "kept" },
	}));
	await recorder.flush();
	const marker = "[omitted: call log artifact size limit exceeded]";
	assert.deepEqual(getCallDetail(db, dataDir, call.id)?.artifact, {
		clientRequest: marker,
		attempts: [{ upstreamRequest: marker, upstreamResponse: "small" }],
		clientResponse: { text: "kept" },
	});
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

test("retention bursts share one timer and one follow-up pass", async (t) => {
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
	assert.equal(deleteEvents.length, 0);
	await recorder.flush();
	assert.equal(deleteEvents.length, 1);

	for (let i = 0; i < 100; i++) finish(`retention-burst-${i}`);
	assert.equal(deleteEvents.length, 1);

	now += 60_000;
	t.mock.timers.tick(60_000);
	await recorder.flush();
	assert.equal(deleteEvents.length, 2);

	finish("retention-after-follow-up");
	assert.equal(deleteEvents.length, 2);
	await recorder.close();
	assert.equal(deleteEvents.length, 3);
	db.close();
});

test("worker publishes small, highly compressible and large payloads exactly", async t => {
	const { db, dataDir } = tempDirs(t);
	const now = 1_700_000_100_000;
	const recorder = createCallRecorder({ db, dataDir, now: () => now });
	const { randomBytes } = await import("node:crypto");
	for (const [id, body] of [["small", "ok"], ["compressible", "a".repeat(300_000)], ["large", randomBytes(150_000).toString("hex")]]) {
		recorder.begin(makeCall({ id, startedAt: now }));
		recorder.finish(id, { state: "done", endedAt: now }, makeArtifact({ clientResponse: body }));
		await recorder.flush();
		assert.equal(getCallDetail(db, dataDir, id)?.artifact?.clientResponse, body);
	}
	assert.equal(recorder.artifactStats().written, 3);
	assert.equal(recorder.artifactStats().workerFailures, 0);
	putSetting(db, "logs.retentionBytes", 0);
	recorder.begin(makeCall({ id: "off", startedAt: now }));
	recorder.finish("off", { state: "done", endedAt: now }, makeArtifact());
	assert.equal(recorder.artifactStats().disabled, 1);
	await recorder.close();
	db.close();
});
