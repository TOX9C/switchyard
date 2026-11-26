import { test } from "node:test";
import assert from "node:assert/strict";
import { connectionKey, credentialKey } from "../../src/storage/repo.ts";
import { DEFAULT_KEY_POLICY } from "../../src/domain/types.ts";
import { createCompatibleAdapter } from "../../src/providers/compatible.ts";
import {
	addConnection,
	addCredential,
	addProvider,
	jsonScript,
	startMockUpstream,
} from "../pipeline/helpers.ts";
import { makeHttpEnv, postJson } from "./helpers.ts";

function putJson(base: string, path: string, body: unknown): Promise<Response> {
	return fetch(`${base}${path}`, {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
}

function del(base: string, path: string): Promise<Response> {
	return fetch(`${base}${path}`, { method: "DELETE" });
}

async function getJson<T>(base: string, path: string): Promise<T> {
	const res = await fetch(`${base}${path}`);
	assert.equal(res.status, 200, `${path} -> ${res.status}`);
	return (await res.json()) as T;
}

async function createProvider(
	base: string,
	over: Record<string, unknown> = {},
): Promise<Record<string, unknown>> {
	const res = await postJson(base, "/api/providers", {
		id: "acme",
		name: "Acme",
		kind: "openai-compatible",
		baseUrl: "http://127.0.0.1:9",
		...over,
	});
	assert.equal(res.status, 201, `create provider -> ${res.status}`);
	return (await res.json()) as Record<string, unknown>;
}

test("provider create, list, update, delete", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());

	const created = await createProvider(env.base);
	assert.equal(created.id, "acme");
	assert.equal(created.builtin, false);
	assert.equal(created.defaultUpstreamProtocol, "openai-chat");
	assert.deepEqual(created.connections, []);

	await createProvider(env.base, {
		id: "resp",
		name: "Resp",
		kind: "openai-responses-compatible",
		baseUrl: "https://api.example.com",
	});
	await createProvider(env.base, {
		id: "anth",
		name: "Anth",
		kind: "anthropic-compatible",
		baseUrl: "https://api.anthropic.example.com",
	});
	const all = await getJson<
		{ id: string; defaultUpstreamProtocol: string; builtin: boolean }[]
	>(env.base, "/api/providers");
	assert.equal(all.length, 3);
	assert.equal(
		all.find((p) => p.id === "resp")?.defaultUpstreamProtocol,
		"openai-responses",
	);
	assert.equal(
		all.find((p) => p.id === "anth")?.defaultUpstreamProtocol,
		"anthropic",
	);
	assert.ok(all.every((p) => p.builtin === false));

	const put = await putJson(env.base, "/api/providers/acme", {
		name: "Acme Two",
		baseUrl: "https://acme.example.com/v1",
	});
	assert.equal(put.status, 200);
	const after = await getJson<{ id: string; name: string; baseUrl: string }[]>(
		env.base,
		"/api/providers",
	);
	const acme = after.find((p) => p.id === "acme")!;
	assert.equal(acme.name, "Acme Two");
	assert.equal(acme.baseUrl, "https://acme.example.com/v1");

	const delRes = await del(env.base, "/api/providers/acme");
	assert.equal(delRes.status, 200);
	const rest = await getJson<{ id: string }[]>(env.base, "/api/providers");
	assert.deepEqual(
		rest.map((p) => p.id).sort(),
		["anth", "resp"],
	);
});

test("provider validation rejects bad input", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());

	const cases: [Record<string, unknown>, string][] = [
		[{ id: "Bad Id", name: "x", kind: "openai-compatible", baseUrl: "http://a" }, "bad slug"],
		[{ id: "-lead", name: "x", kind: "openai-compatible", baseUrl: "http://a" }, "leading dash"],
		[{ id: "ok", name: "x", kind: "builtin", baseUrl: "http://a" }, "builtin kind"],
		[{ id: "ok", name: "x", kind: "other", baseUrl: "http://a" }, "unknown kind"],
		[{ id: "ok", name: "", kind: "openai-compatible", baseUrl: "http://a" }, "empty name"],
		[{ id: "ok", name: "x", kind: "openai-compatible", baseUrl: "ftp://a" }, "non-http url"],
		[{ id: "ok", name: "x", kind: "openai-compatible", baseUrl: "not a url" }, "bad url"],
	];
	for (const [body, label] of cases) {
		const res = await postJson(env.base, "/api/providers", body);
		assert.equal(res.status, 400, label);
		const json = (await res.json()) as { error: { code: string } };
		assert.equal(typeof json.error.code, "string");
	}

	await createProvider(env.base);
	const dup = await postJson(env.base, "/api/providers", {
		id: "acme",
		name: "Again",
		kind: "openai-compatible",
		baseUrl: "http://a",
	});
	assert.equal(dup.status, 409);

	const missing = await fetch(`${env.base}/api/providers/nope`);
	assert.equal(missing.status, 404);
});

test("builtin providers cannot be edited or deleted", async (t) => {
	const env = await makeHttpEnv({
		seed: (repo) => {
			repo.upsertProvider({
				id: "nvidia",
				name: "NVIDIA NIM",
				kind: "builtin",
				baseUrl: "https://integrate.api.nvidia.com/v1",
				defaultUpstreamProtocol: "openai-chat",
			});
		},
	});
	t.after(() => env.cleanup());

	const list = await getJson<{ id: string; builtin: boolean }[]>(
		env.base,
		"/api/providers",
	);
	assert.equal(list[0]!.builtin, true);

	const put = await putJson(env.base, "/api/providers/nvidia", { name: "Nope" });
	assert.equal(put.status, 400);
	const delRes = await del(env.base, "/api/providers/nvidia");
	assert.equal(delRes.status, 400);
	const post = await postJson(env.base, "/api/providers", {
		id: "x",
		name: "x",
		kind: "builtin",
		baseUrl: "http://a",
	});
	assert.equal(post.status, 400);
});

test("connections and credentials lifecycle", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	await createProvider(env.base);

	const conn = await postJson(env.base, "/api/providers/acme/connections", {
		id: "main",
	});
	assert.equal(conn.status, 201);
	const connBody = (await conn.json()) as Record<string, unknown>;
	assert.equal(connBody.label, "main");
	assert.equal(connBody.proxy, "inherit");
	assert.deepEqual(connBody.keyPolicy, DEFAULT_KEY_POLICY);

	const dupConn = await postJson(env.base, "/api/providers/acme/connections", {
		id: "main",
	});
	assert.equal(dupConn.status, 409);

	const badSlug = await postJson(env.base, "/api/providers/acme/connections", {
		id: "Bad",
	});
	assert.equal(badSlug.status, 400);

	const putConn = await putJson(
		env.base,
		"/api/providers/acme/connections/main",
		{ label: "HQ", keyPolicy: { strategy: "round-robin", stickyLimit: 5 } },
	);
	assert.equal(putConn.status, 200);
	const connAfter = (await putConn.json()) as {
		label: string;
		keyPolicy: Record<string, unknown>;
	};
	assert.equal(connAfter.label, "HQ");
	assert.equal(connAfter.keyPolicy.strategy, "round-robin");
	assert.equal(connAfter.keyPolicy.stickyLimit, 5);
	assert.equal(connAfter.keyPolicy.cooldownMs, DEFAULT_KEY_POLICY.cooldownMs);

	// credentials
	const c1 = await postJson(
		env.base,
		"/api/providers/acme/connections/main/credentials",
		{ id: "k1", label: "Key One", secret: "s3cr3t-value" },
	);
	assert.equal(c1.status, 201);
	const c1Body = (await c1.json()) as {
		priority: number;
		enabled: boolean;
		state: Record<string, unknown>;
	};
	assert.equal(c1Body.priority, 1);
	assert.equal(c1Body.enabled, true);
	assert.equal(c1Body.state.status, "active");

	const c2 = await postJson(
		env.base,
		"/api/providers/acme/connections/main/credentials",
		{ id: "k2", label: "Key Two", secret: "second-secret" },
	);
	assert.equal(c2.status, 201);
	assert.equal(((await c2.json()) as { priority: number }).priority, 2);

	const creds = await getJson<
		{ id: string; label: string; priority: number; enabled: boolean; state: { status: string } }[]
	>(env.base, "/api/providers/acme/connections/main/credentials");
	assert.deepEqual(
		creds.map((c) => c.id),
		["k1", "k2"],
	);

	// PUT: partial update keeps secret when absent
	const putCred = await putJson(
		env.base,
		"/api/providers/acme/connections/main/credentials/k1",
		{ label: "Key One Renamed", enabled: false, priority: 9 },
	);
	assert.equal(putCred.status, 200);
	const connKey = connectionKey("acme", "main");
	assert.equal(env.repo.readSecret(credentialKey(connKey, "k1")), "s3cr3t-value");
	const afterPut = await getJson<{ id: string; label: string; enabled: boolean; priority: number }[]>(
		env.base,
		"/api/providers/acme/connections/main/credentials",
	);
	const k1 = afterPut.find((c) => c.id === "k1")!;
	assert.equal(k1.label, "Key One Renamed");
	assert.equal(k1.enabled, false);
	assert.equal(k1.priority, 9);

	// secret rotation via PUT
	const rot = await putJson(
		env.base,
		"/api/providers/acme/connections/main/credentials/k1",
		{ secret: "rotated-secret" },
	);
	assert.equal(rot.status, 200);
	assert.equal(env.repo.readSecret(credentialKey(connKey, "k1")), "rotated-secret");

	// missing secret on POST is a 400
	const noSecret = await postJson(
		env.base,
		"/api/providers/acme/connections/main/credentials",
		{ id: "k3", label: "No Secret" },
	);
	assert.equal(noSecret.status, 400);
	const emptySecret = await postJson(
		env.base,
		"/api/providers/acme/connections/main/credentials",
		{ id: "k3", label: "Empty", secret: "" },
	);
	assert.equal(emptySecret.status, 400);

	// DELETE credential
	const delCred = await del(
		env.base,
		"/api/providers/acme/connections/main/credentials/k2",
	);
	assert.equal(delCred.status, 200);
	const remaining = await getJson<{ id: string }[]>(
		env.base,
		"/api/providers/acme/connections/main/credentials",
	);
	assert.deepEqual(
		remaining.map((c) => c.id),
		["k1"],
	);

	// DELETE connection removes credentials and state that must not leak into
	// a recreated connection with the same ID.
	env.repo.putSetting("account.disabled.acme/main", {
		reason: "sign-in expired",
		at: 1,
		dismissed: false,
	});
	env.repo.putSealedSetting("proxy.cred.conn.acme/main", "user:password");
	const delConn = await del(env.base, "/api/providers/acme/connections/main");
	assert.equal(delConn.status, 200);
	assert.equal(env.repo.listCredentials(connKey).length, 0);
	assert.equal(env.repo.getSetting("account.disabled.acme/main"), null);
	assert.equal(env.repo.readSealedSetting("proxy.cred.conn.acme/main"), null);
	const gone = await fetch(
		`${env.base}/api/providers/acme/connections/main/credentials`,
	);
	assert.equal(gone.status, 404);
});

test("credential GET never includes secret", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	await createProvider(env.base);
	await postJson(env.base, "/api/providers/acme/connections", { id: "main" });
	await postJson(env.base, "/api/providers/acme/connections/main/credentials", {
		id: "k1",
		label: "Key One",
		secret: "super-secret-value-123",
	});

	const res = await fetch(
		`${env.base}/api/providers/acme/connections/main/credentials`,
	);
	assert.equal(res.status, 200);
	const text = await res.text();
	assert.ok(!text.includes("super-secret-value-123"), text);
	assert.ok(!text.includes("secret"), text);
	const body = JSON.parse(text) as { state: Record<string, unknown> }[];
	assert.equal(body[0]!.state.status, "active");
});

test("key policy outside allowed ranges is rejected", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	await createProvider(env.base);

	const badPolicies: Record<string, unknown>[] = [
		{ strategy: "bogus" },
		{ strategy: "fill-first", stickyLimit: 0 },
		{ strategy: "fill-first", stickyLimit: 1001 },
		{ strategy: "fill-first", stickyLimit: 1.5 },
		{ strategy: "fill-first", cooldownMs: 999 },
		{ strategy: "fill-first", cooldownMs: 21600001 },
		{ strategy: "fill-first", retryDelayMs: -1 },
		{ strategy: "fill-first", retryDelayMs: 30001 },
		{ strategy: "fill-first", retryDelayMs: 0.5 },
	];
	for (const [i, keyPolicy] of badPolicies.entries()) {
		const res = await postJson(env.base, "/api/providers/acme/connections", {
			id: `c${i}`,
			keyPolicy,
		});
		assert.equal(res.status, 400, JSON.stringify(keyPolicy));
	}

	const ok = await postJson(env.base, "/api/providers/acme/connections", {
		id: "good",
		keyPolicy: { strategy: "random", stickyLimit: 1000, cooldownMs: 21600000, retryDelayMs: 30000 },
	});
	assert.equal(ok.status, 201);
	const body = (await ok.json()) as { keyPolicy: Record<string, unknown> };
	assert.equal(body.keyPolicy.strategy, "random");

	// PUT with an out-of-range partial policy is also rejected
	const badPut = await putJson(
		env.base,
		"/api/providers/acme/connections/good",
		{ keyPolicy: { cooldownMs: 10 } },
	);
	assert.equal(badPut.status, 400);
});

test("connection proxy with userinfo is rejected here", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	await createProvider(env.base);

	const userinfo = await postJson(env.base, "/api/providers/acme/connections", {
		id: "main",
		proxy: "http://user:pass@proxy.local:8080",
	});
	assert.equal(userinfo.status, 400);
	const body = (await userinfo.json()) as { error: { message: string } };
	assert.match(body.error.message, /Proxy screen/);

	for (const proxy of ["inherit", "direct", "http://proxy.local:8080", "https://p.example.com"]) {
		const res = await postJson(env.base, "/api/providers/acme/connections", {
			id: `c-${proxy.length}`,
			proxy,
		});
		assert.equal(res.status, 201, proxy);
	}

	const badScheme = await postJson(env.base, "/api/providers/acme/connections", {
		id: "sock",
		proxy: "socks5://proxy.local:1080",
	});
	assert.equal(badScheme.status, 400);
});

test("reset keeps lifetime counters", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	await createProvider(env.base);
	await postJson(env.base, "/api/providers/acme/connections", { id: "main" });
	await postJson(env.base, "/api/providers/acme/connections/main/credentials", {
		id: "k1",
		label: "Key One",
		secret: "sekret",
	});

	const connKey = connectionKey("acme", "main");
	const credKey = credentialKey(connKey, "k1");
	env.repo.putKeyState({
		credentialId: credKey,
		status: "invalid",
		consecutiveFailures: 3,
		cooldownUntil: 9999999999999,
		lastUsedAt: 123456,
		consecutiveUses: 2,
		backoffLevel: 4,
		requests: 10,
		failures: 4,
		inputTokens: 100,
		outputTokens: 50,
	});

	const res = await postJson(
		env.base,
		"/api/providers/acme/connections/main/credentials/k1/reset",
		{},
	);
	assert.equal(res.status, 200);
	const state = env.repo.getKeyState(credKey);
	assert.equal(state.status, "active");
	assert.equal(state.consecutiveFailures, 0);
	assert.equal(state.cooldownUntil, null);
	assert.equal(state.backoffLevel, 0);
	// lifetime counters kept
	assert.equal(state.requests, 10);
	assert.equal(state.failures, 4);
	assert.equal(state.inputTokens, 100);
	assert.equal(state.outputTokens, 50);
	assert.equal(state.lastUsedAt, 123456);
});

test("connection test reports every key attempted", async (t) => {
	const mock = await startMockUpstream();
	t.after(() => mock.close());
	mock.setScript("sec-one", jsonScript(500, { error: { message: "boom" } }));
	mock.setScript(
		"sec-two",
		jsonScript(200, {
			id: "chatcmpl-x",
			object: "chat.completion",
			choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1 },
		}),
	);
	const env = await makeHttpEnv({
		seed: (repo) => {
			repo.upsertProvider({
				id: "acme",
				name: "Acme",
				kind: "openai-compatible",
				baseUrl: mock.url,
				defaultUpstreamProtocol: "openai-chat",
			});
			const conn = addConnection(repo, { providerId: "acme", id: "main" });
			addCredential(repo, conn, "k1", "sec-one", { label: "key-one", priority: 1 });
			addCredential(repo, conn, "k2", "sec-two", { label: "key-two", priority: 2 });
		},
	});
	t.after(() => env.cleanup());

	const res = await postJson(
		env.base,
		"/api/providers/acme/connections/main/test",
		{ model: "m" },
	);
	assert.equal(res.status, 200);
	const body = (await res.json()) as {
		ok: boolean;
		httpStatus: number | null;
		attempts: { credentialLabel: string; outcome: string; httpStatus: number | null }[];
		error: { code: string; message: string } | null;
	};
	assert.equal(body.ok, true);
	assert.equal(body.httpStatus, 200);
	assert.equal(body.error, null);
	assert.equal(body.attempts.length, 2);
	assert.deepEqual(
		body.attempts.map((a) => a.credentialLabel),
		["key-one", "key-two"],
	);
	assert.equal(body.attempts[0]!.httpStatus, 500);
	assert.equal(body.attempts[1]!.httpStatus, 200);
});

test("connection test on missing connection is 404", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	await createProvider(env.base);
	const res = await postJson(env.base, "/api/providers/acme/connections/nope/test", {
		model: "m",
	});
	assert.equal(res.status, 404);
});

test("models refresh upserts discovered models", async (t) => {
	const mock = await startMockUpstream();
	t.after(() => mock.close());
	mock.setScript(
		"sec",
		jsonScript(200, { data: [{ id: "m1" }, { id: "m2" }, { id: "m1" }] }),
	);
	const env = await makeHttpEnv({
		adapters: { forProvider: () => createCompatibleAdapter() },
		seed: (repo) => {
			addProvider(repo, { id: "acme", baseUrl: mock.url });
			const conn = addConnection(repo, { providerId: "acme", id: "main" });
			addCredential(repo, conn, "k1", "sec");
		},
	});
	t.after(() => env.cleanup());

	const res = await postJson(
		env.base,
		"/api/providers/acme/connections/main/models/refresh",
		{},
	);
	assert.equal(res.status, 200);
	const body = (await res.json()) as { added: number; total: number };
	assert.deepEqual(body, { added: 2, total: 2 });

	const models = await getJson<
		{
			model: string;
			connectionId: string | null;
			source: string;
			enabled: boolean;
		}[]
	>(env.base, "/api/providers/acme/models");
	assert.equal(models.length, 2);
	for (const m of models) {
		assert.equal(m.connectionId, "acme/main");
		assert.equal(m.source, "upstream");
		assert.equal(m.enabled, true);
	}

	// second refresh adds nothing
	const again = await postJson(
		env.base,
		"/api/providers/acme/connections/main/models/refresh",
		{},
	);
	assert.deepEqual(await again.json(), { added: 0, total: 2 });
});

test("models refresh without listModels is a 400", async (t) => {
	const env = await makeHttpEnv({
		seed: (repo) => {
			addProvider(repo, { id: "acme" });
			const conn = addConnection(repo, { providerId: "acme", id: "main" });
			addCredential(repo, conn, "k1", "sec");
		},
	});
	t.after(() => env.cleanup());
	const res = await postJson(
		env.base,
		"/api/providers/acme/connections/main/models/refresh",
		{},
	);
	assert.equal(res.status, 400);
	const body = (await res.json()) as { error: { message: string } };
	assert.match(body.error.message, /no model listing/);
});

test("manual models upsert and enabled toggle", async (t) => {
	const env = await makeHttpEnv({
		seed: (repo) => {
			addProvider(repo, { id: "acme" });
			addConnection(repo, { providerId: "acme", id: "main" });
		},
	});
	t.after(() => env.cleanup());

	const m1 = await postJson(env.base, "/api/providers/acme/models", { model: "m1" });
	assert.equal(m1.status, 200);
	const m1Body = (await m1.json()) as {
		model: string;
		connectionId: string | null;
		source: string;
		enabled: boolean;
	};
	assert.equal(m1Body.model, "m1");
	assert.equal(m1Body.connectionId, null);
	assert.equal(m1Body.source, "manual");
	assert.equal(m1Body.enabled, true);

	const m2 = await postJson(env.base, "/api/providers/acme/models", {
		model: "m2",
		connectionId: "main",
		upstreamProtocol: "anthropic",
		upstreamBaseUrl: "https://up.example.com",
		enabled: false,
	});
	assert.equal(m2.status, 200);
	const m2Body = (await m2.json()) as {
		connectionId: string | null;
		upstreamProtocol: string | null;
		upstreamBaseUrl: string | null;
		enabled: boolean;
	};
	assert.equal(m2Body.connectionId, "acme/main");
	assert.equal(m2Body.upstreamProtocol, "anthropic");
	assert.equal(m2Body.upstreamBaseUrl, "https://up.example.com");
	assert.equal(m2Body.enabled, false);

	// invalid upstream protocol / url rejected
	const badProto = await postJson(env.base, "/api/providers/acme/models", {
		model: "m3",
		upstreamProtocol: "bogus",
	});
	assert.equal(badProto.status, 400);
	const badUrl = await postJson(env.base, "/api/providers/acme/models", {
		model: "m3",
		upstreamBaseUrl: "ftp://x",
	});
	assert.equal(badUrl.status, 400);
	const badConn = await postJson(env.base, "/api/providers/acme/models", {
		model: "m3",
		connectionId: "ghost",
	});
	assert.equal(badConn.status, 400);

	// toggle enabled off for provider-wide m1
	const tog = await putJson(env.base, "/api/providers/acme/models/enabled", {
		model: "m1",
		connectionId: null,
		enabled: false,
	});
	assert.equal(tog.status, 200);
	const models = await getJson<{ model: string; enabled: boolean }[]>(
		env.base,
		"/api/providers/acme/models",
	);
	assert.equal(models.find((m) => m.model === "m1")?.enabled, false);

	// toggling a missing row is 404
	const missing = await putJson(env.base, "/api/providers/acme/models/enabled", {
		model: "nope",
		connectionId: null,
		enabled: true,
	});
	assert.equal(missing.status, 404);
});

test("delete provider keeps usage history", async (t) => {
	const env = await makeHttpEnv({
		seed: (repo) => {
			addProvider(repo, { id: "acme", name: "Acme" });
			addConnection(repo, { providerId: "acme", id: "main" });
			repo.addUsage(
				{
					day: "2026-11-20",
					providerId: "acme",
					connectionId: "main",
					providerLabel: "Acme",
					connectionLabel: "Main",
					model: "m",
					clientProtocol: "openai-chat",
					inputTokens: 5,
					outputTokens: 7,
					cachedInputTokens: 0,
					reasoningTokens: 0,
				},
				false,
			);
		},
	});
	t.after(() => env.cleanup());

	const delRes = await del(env.base, "/api/providers/acme");
	assert.equal(delRes.status, 200);
	const usage = await getJson<{
		range: string;
		totals: { requests: number; inputTokens: number; outputTokens: number };
	}>(env.base, "/api/usage?range=all");
	assert.equal(usage.range, "all");
	assert.equal(usage.totals.requests, 1);
	assert.equal(usage.totals.inputTokens, 5);
	assert.equal(usage.totals.outputTokens, 7);
});

test("cross-site guard still applies to api mutations", async (t) => {
	const env = await makeHttpEnv();
	t.after(() => env.cleanup());
	const res = await postJson(
		env.base,
		"/api/providers",
		{ id: "acme", name: "Acme", kind: "openai-compatible", baseUrl: "http://a" },
		{ "sec-fetch-site": "cross-site" },
	);
	assert.equal(res.status, 403);
	const body = (await res.json()) as { error: { code: string } };
	assert.equal(body.error.code, "FORBIDDEN");
});

test("provider list shows connection credential counts", async (t) => {
	const env = await makeHttpEnv({
		seed: (repo) => {
			addProvider(repo, { id: "acme", name: "Acme" });
			const conn = addConnection(repo, { providerId: "acme", id: "main" });
			addCredential(repo, conn, "k1", "s1");
			addCredential(repo, conn, "k2", "s2", { enabled: false });
		},
	});
	t.after(() => env.cleanup());
	const list = await getJson<
		{
			id: string;
			connections: {
				id: string;
				label: string;
				keyPolicy: unknown;
				proxy: string;
				credentialCount: number;
				enabledCredentialCount: number;
			}[];
		}[]
	>(env.base, "/api/providers");
	const acme = list.find((p) => p.id === "acme")!;
	assert.equal(acme.connections.length, 1);
	assert.equal(acme.connections[0]!.id, "main");
	assert.equal(acme.connections[0]!.credentialCount, 2);
	assert.equal(acme.connections[0]!.enabledCredentialCount, 1);
});

test("new connections use the default key strategy from settings", async (t) => {
	const env = await makeHttpEnv({
		seed: (repo) => repo.putSetting("app.settings", { defaultKeyStrategy: "least-used" }),
	});
	t.after(() => env.cleanup());
	await createProvider(env.base);
	const conn = await postJson(env.base, "/api/providers/acme/connections", { id: "main" });
	assert.equal(conn.status, 201);
	const body = (await conn.json()) as { keyPolicy: { strategy: string; cooldownMs: number } };
	assert.equal(body.keyPolicy.strategy, "least-used");
	assert.equal(body.keyPolicy.cooldownMs, DEFAULT_KEY_POLICY.cooldownMs);
});

async function refreshEnv(t: { after: (fn: () => unknown) => void }, ids: string[]) {
	const mock = await startMockUpstream();
	t.after(() => mock.close());
	const script = (list: string[]) => jsonScript(200, { data: list.map((id) => ({ id })) });
	mock.setScript("sec", script(ids));
	const env = await makeHttpEnv({
		adapters: { forProvider: () => createCompatibleAdapter() },
		seed: (repo) => {
			addProvider(repo, { id: "acme", baseUrl: mock.url });
			const conn = addConnection(repo, { providerId: "acme", id: "main" });
			addCredential(repo, conn, "k1", "sec");
		},
	});
	t.after(() => env.cleanup());
	const refresh = (list: string[]) => {
		mock.setScript("sec", script(list));
		return postJson(env.base, "/api/providers/acme/connections/main/models/refresh", {});
	};
	const enabledMap = async () =>
		Object.fromEntries(
			(await getJson<{ model: string; enabled: boolean }[]>(env.base, "/api/providers/acme/models")).map(
				(m) => [m.model, m.enabled],
			),
		);
	return { env, refresh, enabledMap };
}

test("bulk hide removes models from /v1/models", async (t) => {
	const { env, refresh, enabledMap } = await refreshEnv(t, []);
	await refresh(["m1", "m2", "m3"]);

	const res = await putJson(env.base, "/api/providers/acme/models/enabled", {
		models: ["m1", "m3"],
		connectionId: "main",
		enabled: false,
	});
	assert.equal(res.status, 200);
	assert.deepEqual(await enabledMap(), { m1: false, m2: true, m3: false });

	const listed = await getJson<{ data: { id: string }[] }>(env.base, "/v1/models");
	assert.deepEqual(listed.data.map((m) => m.id), ["acme/m2"]);

	const unknown = await putJson(env.base, "/api/providers/acme/models/enabled", {
		models: ["m2", "nope"],
		connectionId: "main",
		enabled: false,
	});
	assert.equal(unknown.status, 404);
	assert.equal((await enabledMap()).m2, true, "a 404 changes nothing");
});

test("refresh keeps hidden models hidden and hides new ones once a set is picked", async (t) => {
	const { env, refresh, enabledMap } = await refreshEnv(t, []);
	await refresh(["m1", "m2"]);
	await putJson(env.base, "/api/providers/acme/models/enabled", {
		model: "m1",
		connectionId: "main",
		enabled: false,
	});

	const again = await refresh(["m1", "m2", "m3"]);
	assert.deepEqual(await again.json(), { added: 1, total: 3 });
	assert.deepEqual(await enabledMap(), { m1: false, m2: true, m3: false });
});

test("refresh shows new models while nothing is hidden", async (t) => {
	const { refresh, enabledMap } = await refreshEnv(t, []);
	await refresh(["m1"]);
	await refresh(["m1", "m2"]);
	assert.deepEqual(await enabledMap(), { m1: true, m2: true });
});
