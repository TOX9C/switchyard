import { test } from "node:test";
import assert from "node:assert/strict";
import {
	createLogStore,
	type LogEntry,
	type LogEvent,
} from "../../src/logs/store.ts";

function entry(requestId: string): Omit<LogEntry, "sequence"> {
	return {
		requestId,
		startedAt: new Date(0).toISOString(),
		finishedAt: null,
		client: "test",
		clientProtocol: "openai-chat",
		upstreamProtocol: "openai-chat",
		providerId: "nvidia",
		connectionId: "work",
		credentialLabels: ["key-a"],
		attempts: 0,
		model: "org/model",
		status: "running",
		httpStatus: null,
		latencyMs: null,
		tps: null,
		error: null,
		attemptDetails: [],
	};
}

test("ring keeps last 200 in sequence order", () => {
	const store = createLogStore(200);
	for (let i = 0; i < 250; i++) store.begin(entry(`req-${i}`));
	const snap = store.snapshot();
	assert.equal(snap.length, 200);
	assert.equal(snap[0]!.sequence, 51);
	assert.equal(snap[199]!.sequence, 250);
	assert.ok(snap.every((e, i) => e.requestId === `req-${i + 50}`));
});

test("sequence is monotonic across updates", () => {
	const store = createLogStore(10);
	const seq = store.begin(entry("a"));
	const seq2 = store.begin(entry("b"));
	assert.ok(seq < seq2);
	store.update(seq, { status: "success", finishedAt: new Date(1).toISOString() });
	store.update(seq2, { status: "error" });
	const snap = store.snapshot();
	assert.deepEqual(
		snap.map((e) => e.sequence),
		[seq, seq2],
	);
	assert.equal(snap[0]!.status, "success");
	assert.equal(snap[1]!.status, "error");
});

test("subscribers get begin and update", () => {
	const store = createLogStore(10);
	const events: LogEvent[] = [];
	store.subscribe((e) => events.push(e));
	const seq = store.begin(entry("a"));
	store.update(seq, { status: "success" });
	assert.equal(events.length, 2);
	assert.equal(events[0]!.type, "upsert");
	assert.equal(events[0]!.entry.requestId, "a");
	assert.equal(events[0]!.entry.status, "running");
	assert.equal(events[1]!.entry.status, "success");
});

test("update after eviction is a no-op", () => {
	const store = createLogStore(2);
	const seq1 = store.begin(entry("old"));
	store.begin(entry("mid"));
	const seq3 = store.begin(entry("new"));
	store.update(seq1, { status: "success" }); // evicted, must not resurrect
	const snap = store.snapshot();
	assert.equal(snap.length, 2);
	assert.equal(snap[0]!.requestId, "mid");
	assert.equal(snap[1]!.requestId, "new");
	assert.equal(seq3, 3);
});

test("throwing subscriber does not break others", () => {
	const store = createLogStore(10);
	const seen: string[] = [];
	store.subscribe(() => {
		throw new Error("boom");
	});
	store.subscribe((e) => {
		if (e.type === "upsert") seen.push(e.entry.requestId);
	});
	const seq = store.begin(entry("a"));
	store.update(seq, { status: "success" });
	assert.deepEqual(seen, ["a", "a"]);
	assert.equal(store.snapshot()[0]!.status, "success");
});

test("snapshot returns copies", () => {
	const store = createLogStore(10);
	const seq = store.begin(entry("a"));
	const snap = store.snapshot();
	const first = snap[0]!;
	(first.attemptDetails as unknown[]).push({ fake: true });
	first.status = "cancelled";
	first.credentialLabels.push("mutated");
	const after = store.snapshot()[0]!;
	assert.equal(after.status, "running");
	assert.deepEqual(after.credentialLabels, ["key-a"]);
	assert.equal(after.attemptDetails.length, 0);
	// update patch must not alias a caller-held object either
	const patch = { credentialLabels: ["x"] };
	store.update(seq, patch);
	patch.credentialLabels.push("y");
	assert.deepEqual(store.snapshot()[0]!.credentialLabels, ["x"]);
});

test("unsubscribe stops delivery", () => {
	const store = createLogStore(10);
	let count = 0;
	const off = store.subscribe(() => count++);
	off();
	store.begin(entry("a"));
	assert.equal(count, 0);
});
