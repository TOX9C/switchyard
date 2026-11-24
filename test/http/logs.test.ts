import { test } from "node:test";
import assert from "node:assert/strict";
import type { Repo } from "../../src/storage/repo.ts";
import { addConnection, addProvider } from "../pipeline/helpers.ts";
import { makeHttpEnv, postJson } from "./helpers.ts";

function seedRoutableNoKeys(repo: Repo) {
	addProvider(repo, { id: "nvidia" });
	addConnection(repo, { providerId: "nvidia", id: "main" });
}

test("logs stream sends snapshot then updates", async (t) => {
	const env = await makeHttpEnv({ seed: seedRoutableNoKeys });
	t.after(() => env.cleanup());

	// One finished request first so the snapshot is non-empty.
	const first = await postJson(env.base, "/v1/chat/completions", {
		model: "nvidia@main/m",
		messages: [],
	});
	assert.equal(first.status, 503);
	const before = env.logs.snapshot().length;
	assert.ok(before > 0);

	const res = await fetch(`${env.base}/api/logs/stream`);
	assert.equal(res.status, 200);
	assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);

	let snapshotSeen = false;
	let upsertSeen = false;
	const reader = res.body?.getReader();
	assert.ok(reader !== undefined);
	const decoder = new TextDecoder();
	let buf = "";
	const deadline = Date.now() + 5000;

	// Trigger a request that produces new log events while we read.
	const trigger = postJson(env.base, "/v1/chat/completions", {
		model: "nvidia@main/m",
		messages: [],
	}).then((r) => r.text());

	while (Date.now() < deadline && !(snapshotSeen && upsertSeen)) {
		const { done, value } = await reader.read();
		if (done) break;
		buf += decoder.decode(value, { stream: true });
		if (!snapshotSeen && buf.includes("event: snapshot")) snapshotSeen = true;
		if (buf.includes("event: upsert")) upsertSeen = true;
	}
	await reader.cancel().catch(() => {});
	await trigger;

	assert.ok(snapshotSeen, buf.slice(0, 500));
	assert.ok(upsertSeen, buf.slice(0, 500));
	const snapIdx = buf.indexOf("event: snapshot");
	const snapData = buf.slice(snapIdx).split("\n\n")[0] ?? "";
	const rows = JSON.parse(
		snapData.split("\n").find((l) => l.startsWith("data:"))?.slice(5).trim() ?? "[]",
	) as unknown[];
	assert.equal(rows.length, before);
});

test("overview returns today totals and recent logs", async (t) => {
	const env = await makeHttpEnv({ seed: seedRoutableNoKeys });
	t.after(() => env.cleanup());
	const res = await fetch(`${env.base}/api/overview`);
	assert.equal(res.status, 200);
	const body = (await res.json()) as {
		today: { requests: number };
		providers: number;
		recent: { status: string }[];
	};
	assert.equal(body.providers, 1);
	assert.equal(body.today.requests, 0);
	assert.deepEqual(body.recent, []);

	await postJson(env.base, "/v1/chat/completions", {
		model: "nvidia@main/m",
		messages: [],
	});
	const res2 = await fetch(`${env.base}/api/overview`);
	const body2 = (await res2.json()) as typeof body;
	assert.equal(body2.today.requests, 1);
	assert.equal(body2.recent.length, 1);
	assert.equal(body2.recent[0]?.status, "error");
});
