import { test } from "node:test";
import assert from "node:assert/strict";
import type { Repo } from "../../src/storage/repo.ts";
import { connectionKey } from "../../src/storage/repo.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	chatChunk,
	chatDoneChunk,
	jsonScript,
	sseScript,
	startMockUpstream,
	type MockUpstream,
} from "../pipeline/helpers.ts";
import { makeHttpEnv, postJson } from "./helpers.ts";

function seedModels(repo: Repo) {
	addProvider(repo, { id: "nvidia" });
	addProvider(repo, { id: "solo", name: "Solo", kind: "openai-compatible" });
	const main = addConnection(repo, { providerId: "nvidia", id: "main" });
	const alt = addConnection(repo, { providerId: "nvidia", id: "alt" });
	const dead = addConnection(repo, { providerId: "nvidia", id: "dead" });
	addCredential(repo, main, "k1", "s");
	addCredential(repo, alt, "k2", "s");
	addCredential(repo, dead, "k3", "s", { enabled: false });
	const soloConn = addConnection(repo, { providerId: "solo", id: "only" });
	addCredential(repo, soloConn, "k4", "s");

	const model = (
		providerId: string,
		conn: string | null,
		m: string,
		enabled = true,
	) =>
		repo.upsertModel({
			providerId,
			connectionId: conn === null ? null : connectionKey(providerId, conn),
			model: m,
			upstreamProtocol: null,
			upstreamBaseUrl: null,
			source: "manual",
			enabled,
		});
	model("nvidia", null, "shared-m");
	model("nvidia", "main", "main-m");
	model("nvidia", null, "off-m", false);
	model("solo", null, "sm");
}

test("models list returns route strings", async (t) => {
	const env = await makeHttpEnv({ seed: seedModels });
	t.after(() => env.cleanup());
	const res = await fetch(`${env.base}/v1/models`);
	assert.equal(res.status, 200);
	const body = (await res.json()) as {
		object: string;
		data: { id: string; object: string; owned_by: string }[];
	};
	assert.equal(body.object, "list");
	assert.deepEqual(
		body.data.map((m) => m.id),
		[
			"nvidia/main-m",
			"nvidia/shared-m",
			"nvidia@alt/shared-m",
			"nvidia@main/main-m",
			"nvidia@main/shared-m",
			"solo/sm",
		],
	);
	for (const m of body.data) {
		assert.equal(m.object, "model");
		assert.ok(m.owned_by === "nvidia" || m.owned_by === "solo");
	}
});

test("models list includes pooled provider/model ids for multi-connection providers", async (t) => {
	const env = await makeHttpEnv({
		seed: (repo) => {
			addProvider(repo, { id: "antigravity" });
			const c1 = addConnection(repo, { providerId: "antigravity", id: "acct-1" });
			const c2 = addConnection(repo, { providerId: "antigravity", id: "acct-2" });
			addCredential(repo, c1, "k1", "s");
			addCredential(repo, c2, "k2", "s");
			repo.upsertModel({
				providerId: "antigravity",
				connectionId: null,
				model: "gemini-x",
				upstreamProtocol: null,
				upstreamBaseUrl: null,
				source: "manual",
				enabled: true,
			});
		},
	});
	t.after(() => env.cleanup());
	const res = await fetch(`${env.base}/v1/models`);
	assert.equal(res.status, 200);
	const body = (await res.json()) as { data: { id: string }[] };
	const ids = body.data.map((m) => m.id);
	assert.ok(ids.includes("antigravity/gemini-x"), JSON.stringify(ids));
	assert.ok(ids.includes("antigravity@acct-1/gemini-x"), JSON.stringify(ids));
	assert.ok(ids.includes("antigravity@acct-2/gemini-x"), JSON.stringify(ids));
	// Existing clients configured with the OmniRoute alias keep working.
	assert.ok(ids.includes("agy/gemini-x"), JSON.stringify(ids));
});

test("bare model returns ROUTE_REQUIRED in client shape", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	const res = await postJson(env.base, "/v1/chat/completions", {
		model: "gpt-4o",
		messages: [],
	});
	assert.equal(res.status, 400);
	const body = (await res.json()) as { error: { code: string; message: string } };
	assert.equal(body.error.code, "ROUTE_REQUIRED");
});

test("rejects non-JSON content type on v1", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	const res = await fetch(`${env.base}/v1/chat/completions`, {
		method: "POST",
		headers: { "content-type": "text/plain" },
		body: "model=x",
	});
	assert.equal(res.status, 415);
});

function seedStreamable(repo: Repo, baseUrl: string) {
	addProvider(repo, { id: "nvidia", baseUrl });
	const conn = addConnection(repo, { providerId: "nvidia", id: "main" });
	addCredential(repo, conn, "k1", "cred-secret-1");
}

test("v1 chat streams through the pipeline end to end", async (t) => {
	const upstream: MockUpstream = await startMockUpstream();
	t.after(() => upstream.close());
	upstream.setScript(
		"cred-secret-1",
		sseScript([
			chatChunk("Hello "),
			chatChunk("world"),
			chatDoneChunk(),
			"[DONE]",
		]),
	);
	const env = await makeHttpEnv({
		seed: (repo) => seedStreamable(repo, upstream.url),
	});
	t.after(() => env.cleanup());

	const res = await postJson(env.base, "/v1/chat/completions", {
		model: "nvidia@main/stream-m",
		stream: true,
		messages: [{ role: "user", content: "say hi" }],
	});
	assert.equal(res.status, 200);
	assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
	const text = await res.text();
	assert.ok(text.includes("Hello"), text.slice(0, 400));
	assert.ok(text.includes("world"));
	assert.ok(text.includes("[DONE]"));

	assert.equal(upstream.hitCount("cred-secret-1"), 1);

	const entries = env.logs.snapshot();
	const done = entries.find((e) => e.status === "success");
	assert.ok(done !== undefined, JSON.stringify(entries));
	assert.equal(done.model, "stream-m");
	assert.equal(done.clientProtocol, "openai-chat");
});

test("completed requests are never logged as cancelled", async (t) => {
	const upstream: MockUpstream = await startMockUpstream();
	t.after(() => upstream.close());
	const env = await makeHttpEnv({
		seed: (repo) => seedStreamable(repo, upstream.url),
	});
	t.after(() => env.cleanup());

	for (let i = 0; i < 25; i++) {
		const stream = i % 2 === 0;
		upstream.setScript(
			"cred-secret-1",
			stream
				? sseScript([chatChunk("ok"), chatDoneChunk(), "[DONE]"])
				: jsonScript(200, {
						id: "c",
						object: "chat.completion",
						model: "stream-m",
						choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
		);
		const res = await postJson(env.base, "/v1/chat/completions", {
			model: "nvidia@main/stream-m",
			stream,
			messages: [{ role: "user", content: "hi" }],
		});
		assert.equal(res.status, 200);
		await res.text();
	}
	await new Promise((r) => setTimeout(r, 50));
	const statuses = env.logs.snapshot().map((e) => e.status);
	assert.equal(statuses.length, 25);
	assert.deepEqual([...new Set(statuses)], ["success"], JSON.stringify(statuses));
});
