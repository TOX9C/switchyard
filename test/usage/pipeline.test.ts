import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute } from "../../src/domain/route.ts";
import { DEFAULT_KEY_POLICY, type KeyPolicy, type UsageDelta } from "../../src/domain/types.ts";
import { resolveRoute, type ResolvedRoute } from "../../src/pipeline/resolve.ts";
import { executeRequest } from "../../src/pipeline/execute.ts";
import { createMemorySink } from "../../src/pipeline/sink.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	jsonScript,
	makeDeps,
	makeRepoEnv,
	startMockUpstream,
	type DepsEnv,
	type MockUpstream,
	type RepoEnv,
} from "../pipeline/helpers.ts";

const CHAT_OK = {
	id: "chatcmpl-1",
	object: "chat.completion",
	choices: [
		{
			index: 0,
			message: { role: "assistant", content: "all good" },
			finish_reason: "stop",
		},
	],
	usage: { prompt_tokens: 3, completion_tokens: 2 },
};

type Fixture = {
	env: RepoEnv;
	mock: MockUpstream;
	depsEnv: DepsEnv;
	route: ResolvedRoute;
	connKey: string;
};

async function fixture(
	opts: {
		creds?: { id: string; secret: string; priority?: number; label?: string }[];
		policy?: Partial<KeyPolicy>;
	} = {},
): Promise<Fixture> {
	const mock = await startMockUpstream();
	const env = makeRepoEnv();
	const provider = addProvider(env.repo, { id: "nvidia", baseUrl: mock.url });
	const conn = addConnection(env.repo, {
		id: "main",
		providerId: provider.id,
		keyPolicy: { ...DEFAULT_KEY_POLICY, ...opts.policy },
	});
	for (const c of opts.creds ?? []) {
		addCredential(env.repo, conn, c.id, c.secret, {
			priority: c.priority ?? 1,
			label: c.label,
		});
	}
	const depsEnv = makeDeps(env.repo);
	const route = resolveRoute(
		parseRoute(`${provider.id}@${conn.id}/m`),
		"openai-chat",
		env.repo,
	);
	return { env, mock, depsEnv, route, connKey: `${provider.id}/${conn.id}` };
}

async function cleanup(f: Fixture) {
	f.env.cleanup();
	await f.mock.close();
}

function run(f: Fixture, deps = f.depsEnv.deps, body: unknown = undefined) {
	const sink = createMemorySink();
	const p = executeRequest(
		{
			requestId: "req-1",
			client: "test",
			route: f.route,
			body: body ?? { model: "m", stream: false, messages: [{ role: "user", content: "hi" }] },
			stream: false,
			signal: new AbortController().signal,
			sink,
		},
		deps,
	);
	return { sink, p };
}

test("pipeline writes one usage delta per request, including failures", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1, label: "key-1" },
			{ id: "k2", secret: "sec-B", priority: 2, label: "key-2" },
		],
	});
	try {
		// Record every delta and persist through the real repo.addUsage path.
		const calls: { d: UsageDelta; failed: boolean }[] = [];
		const deps = Object.assign({}, f.depsEnv.deps, {
			usage: (d: UsageDelta, failed: boolean) => {
				calls.push({ d, failed });
				f.env.repo.addUsage(d, failed);
			},
		});

		// Request 1: key-1 rate-limits, key-2 succeeds. Two key attempts but
		// exactly one usage delta.
		f.mock.setScript("sec-A", jsonScript(429, { error: { message: "slow down" } }, { "retry-after": "30" }));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const r1 = run(f, deps);
		await r1.p;
		assert.equal(r1.sink.status, 200);
		assert.equal(f.mock.hitCount("sec-A"), 1);
		assert.equal(f.mock.hitCount("sec-B"), 1);
		assert.equal(calls.length, 1);
		assert.equal(calls[0]?.failed, false);
		assert.equal(calls[0]?.d.inputTokens, 3);
		assert.equal(calls[0]?.d.outputTokens, 2);

		let totals = f.env.repo.usageTotals("all");
		assert.equal(totals.requests, 1);
		assert.equal(totals.unknownTokenRequests, 0);
		assert.equal(totals.inputTokens, 3);
		assert.equal(totals.outputTokens, 2);

		// Request 2: key-1 is still cooling (clock is frozen), key-2 now
		// fails retryably, so the request ends ALL_KEYS_FAILED. Still exactly
		// one delta, marked failed with null token inputs.
		f.mock.setScript("sec-B", jsonScript(500, { error: { message: "boom" } }));
		const r2 = run(f, deps);
		await r2.p;
		assert.equal(r2.sink.status, 502);
		assert.ok(r2.sink.bodyText.includes("ALL_KEYS_FAILED"));
		assert.equal(calls.length, 2);
		assert.equal(calls[1]?.failed, true);
		assert.equal(calls[1]?.d.inputTokens, null);
		assert.equal(calls[1]?.d.outputTokens, null);
		assert.equal(calls[1]?.d.cachedInputTokens, null);
		assert.equal(calls[1]?.d.reasoningTokens, null);

		totals = f.env.repo.usageTotals("all");
		assert.equal(totals.requests, 2);
		assert.equal(totals.unknownTokenRequests, 1);
		assert.equal(totals.inputTokens, 3);
		assert.equal(totals.outputTokens, 2);
	} finally {
		await cleanup(f);
	}
});

test("log entries never contain body text", async () => {
	const f = await fixture({ creds: [{ id: "k1", secret: "sec-A" }] });
	try {
		f.mock.setScript("sec-A", jsonScript(200, CHAT_OK));
		const { sink, p } = run(f, f.depsEnv.deps, {
			model: "m",
			stream: false,
			messages: [{ role: "user", content: "SECRET-PROMPT-MARKER" }],
		});
		await p;
		assert.equal(sink.status, 200);
		const snap = f.depsEnv.logs.snapshot();
		assert.ok(snap.length > 0);
		assert.ok(
			!JSON.stringify(snap).includes("SECRET-PROMPT-MARKER"),
			"log snapshot must not contain request body text",
		);
	} finally {
		await cleanup(f);
	}
});

test("every key attempt lands in the per-key ledger with its own outcome", async () => {
	const f = await fixture({
		creds: [
			{ id: "k1", secret: "sec-A", priority: 1, label: "key-1" },
			{ id: "k2", secret: "sec-B", priority: 2, label: "key-2" },
		],
	});
	try {
		f.mock.setScript("sec-A", jsonScript(429, { error: { message: "slow down" } }, { "retry-after": "30" }));
		f.mock.setScript("sec-B", jsonScript(200, CHAT_OK));
		const r = run(f);
		await r.p;
		assert.equal(r.sink.status, 200);

		const keys = f.env.repo.keyUsage("all");
		const k1 = keys.find((k) => k.credentialId === "k1");
		const k2 = keys.find((k) => k.credentialId === "k2");
		assert.deepEqual(
			k1 && { label: k1.credentialLabel, attempts: k1.attempts, failures: k1.failures, out: k1.outputTokens },
			{ label: "key-1", attempts: 1, failures: 1, out: 0 },
		);
		assert.deepEqual(
			k2 && { label: k2.credentialLabel, attempts: k2.attempts, failures: k2.failures, in: k2.inputTokens, out: k2.outputTokens },
			{ label: "key-2", attempts: 1, failures: 0, in: 3, out: 2 },
		);
		assert.equal(k2?.connectionId, "main");
		assert.equal(k2?.providerId, "nvidia");
	} finally {
		await cleanup(f);
	}
});
