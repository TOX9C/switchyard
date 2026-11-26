import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openLogArchive } from "../../src/logs/archive.ts";
import { createLogStore, type LogEntry } from "../../src/logs/store.ts";

const T0 = Date.UTC(2026, 10, 26, 12, 0, 0);

function entry(i: number, over: Partial<LogEntry> = {}): LogEntry {
	return {
		sequence: i,
		requestId: `req-${i}`,
		startedAt: new Date(T0 + i * 1000).toISOString(),
		finishedAt: new Date(T0 + i * 1000 + 500).toISOString(),
		client: "omp",
		clientProtocol: "openai-chat",
		upstreamProtocol: "openai-chat",
		providerId: "nvidia",
		connectionId: "main",
		credentialLabels: [`key-${i}`],
		attempts: 1,
		model: i % 2 === 0 ? "kimi" : "glm",
		status: "success",
		httpStatus: 200,
		latencyMs: 100 * i,
		tps: 10 + i,
		inputTokens: 100,
		outputTokens: 10 * i,
		error: null,
		attemptDetails: [],
		...over,
	};
}

function withArchive(limits: { maxAgeMs: number; maxBytes: number }, fn: (a: ReturnType<typeof openLogArchive>, clock: { now: number }) => void) {
	const dir = mkdtempSync(join(tmpdir(), "sy-logs-"));
	const clock = { now: T0 + 3_600_000 };
	const a = openLogArchive(join(dir, "logs.sqlite"), limits, () => clock.now);
	try {
		fn(a, clock);
	} finally {
		a.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

const BIG = { maxAgeMs: 30 * 86_400_000, maxBytes: 1e12 };

test("archive round-trips the conversation and the attempt details", () => {
	withArchive(BIG, (a) => {
		const conv = {
			request: { messages: [{ role: "user", content: "hello ".repeat(2000) }] },
			response: { role: "assistant", content: "hi", tool_calls: [{ id: "t1", function: { name: "read", arguments: "{}" } }] },
		};
		a.write(entry(1, { credentialLabels: ["key-a", "key-b"], attempts: 2 }), conv);
		const got = a.get("req-1");
		assert.ok(got);
		assert.deepEqual(got.body, conv);
		assert.deepEqual(got.entry.credentialLabels, ["key-a", "key-b"]);
		const row = a.list({}).rows[0];
		assert.equal(row?.credentialLabel, "key-b");
		// 12 KB of repeated text compresses to a small fraction.
		assert.ok((row?.bodyBytes ?? Infinity) < 1000, `stored ${row?.bodyBytes} bytes`);
	});
});

test("archive filters, searches and sorts", () => {
	withArchive(BIG, (a) => {
		for (let i = 1; i <= 6; i++) a.write(entry(i), null);
		a.write(entry(7, { status: "error", error: { code: "ALL_KEYS_FAILED", message: "x" }, tps: null }), null);
		assert.equal(a.list({}).total, 7);
		assert.deepEqual(a.list({ model: "kimi" }).rows.map((r) => r.requestId), ["req-6", "req-4", "req-2"]);
		assert.deepEqual(a.list({ status: "error" }).rows.map((r) => r.requestId), ["req-7"]);
		assert.deepEqual(a.list({ q: "all_keys" }).rows.map((r) => r.requestId), ["req-7"]);
		assert.deepEqual(a.list({ key: "key-3" }).rows.map((r) => r.requestId), ["req-3"]);
		assert.deepEqual(a.list({ sort: "tps", dir: "desc", limit: 2 }).rows.map((r) => r.requestId), ["req-6", "req-5"]);
		// Unmeasured values sort last in either direction.
		const asc = a.list({ sort: "tps", dir: "asc" }).rows.map((r) => r.requestId);
		assert.equal(asc[0], "req-1");
		assert.equal(asc[asc.length - 1], "req-7");
		assert.deepEqual(a.facets().models, ["glm", "kimi"]);
	});
});

test("archive drops rows past the age limit and the oldest rows past the size cap", () => {
	withArchive({ maxAgeMs: 30 * 86_400_000, maxBytes: 1e12 }, (a, clock) => {
		a.write(entry(1), null);
		clock.now = T0 + 31 * 86_400_000;
		a.write(entry(2, { startedAt: new Date(clock.now).toISOString() }), null);
		a.prune();
		assert.deepEqual(a.list({}).rows.map((r) => r.requestId), ["req-2"]);
	});
	withArchive({ maxAgeMs: 30 * 86_400_000, maxBytes: 3000 }, (a) => {
		const noise = (i: number) => ({ request: { blob: Array.from({ length: 400 }, (_, j) => (i * 7919 + j * 104729) % 1000003) }, response: null });
		for (let i = 1; i <= 10; i++) a.write(entry(i), noise(i));
		const kept = a.list({ limit: 500 }).rows.map((r) => r.requestId);
		assert.ok(kept.length < 10, `kept ${kept.length}`);
		assert.equal(kept[0], "req-10");
		assert.ok(a.stats().bytes <= 3000);
	});
});

test("log store hands a finished request and its conversation to the archive once", () => {
	const saved: Array<{ id: string; body: unknown }> = [];
	const store = createLogStore(10, (e, body) => saved.push({ id: e.requestId, body }));
	const { sequence: _s, ...base } = entry(1, { status: "running" });
	const seq = store.begin(base);
	store.attach(seq, { request: { messages: [] } });
	store.attach(seq, { response: { content: "ok" } });
	store.update(seq, { attempts: 1 });
	assert.equal(saved.length, 0);
	store.update(seq, { status: "success" });
	store.update(seq, { status: "success" });
	assert.deepEqual(saved, [{ id: "req-1", body: { request: { messages: [] }, response: { content: "ok" } } }]);
});
