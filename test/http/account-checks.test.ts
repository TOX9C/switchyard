import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { buildApp } from "../../src/http/app.ts";
import type { UpstreamFetch } from "../../src/net/egress.ts";
import { createExecutors } from "../../src/providers/registry.ts";
import { createQuotaSampler } from "../../src/quota/sampler.ts";
import { createKimiExecutor } from "../../src/providers/kimi.ts";
import { getAccount, upsertAccount } from "../../src/storage/accounts.ts";
import { upsertProvider } from "../../src/storage/providers.ts";
import { addAccount, makeHarness } from "../pipeline/helpers.ts";

async function setup(t: TestContext, fetch: UpstreamFetch) {
	const h = makeHarness(t, []);
	const quotaSampler = createQuotaSampler({ db: h.db, secrets: h.secrets, fetch, now: () => 12345 });
	const app = await buildApp({
		quotaSampler,
		...h.deps, dataDir: h.dataDir, now: () => 12345, upstreamFetch: fetch,
		executors: createExecutors(h.db, [createKimiExecutor()], { fetch }),
	});
	t.after(() => app.close());
	const add = (id: string, provider = "codex", token?: string) => {
		const account = addAccount(h.db, h.secrets, { id, provider });
		if (!token) return account;
		return upsertAccount(h.db, { ...account, secret: h.secrets.seal(JSON.stringify({
			kind: "oauth", accessToken: token, refreshToken: null, expiresAt: null, meta: {},
		})) });
	};
	const check = (id: string) => app.inject({ method: "POST", url: "/api/accounts/" + id + "/test", payload: {} });
	const list = async () => (await app.inject("/api/accounts")).json().accounts;
	const quota = async () => (await app.inject("/api/quota")).json().accounts;
	return { ...h, app, add, check, list, quota, quotaSampler };
}

const quotaResponse = () => Response.json({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000 } } });

test("Providers shows sampler failures and retests exactly the chosen Codex account", async t => {
	const seen: string[] = [];
	let reject = true;
	const h = await setup(t, async (url, init) => {
		assert.equal(init.method, "GET");
		assert.match(url, /wham\/usage$/);
		seen.push(init.headers.authorization);
		return reject ? new Response("private-error", { status: 401 }) : quotaResponse();
	});
	h.add("first", "codex", "one");
	h.add("second", "codex", "two");
	await h.app.inject({ method: "POST", url: "/api/quota/refresh", payload: {} });
	assert.deepEqual((await h.list()).map((a: { check: unknown }) => a.check),
		Array(2).fill({ status: "credential", at: 12345 }));
	seen.length = 0;
	reject = false;
	const res = await h.check("second");
	assert.deepEqual(res.json(), { check: { status: "quota", at: 12345 } });
	assert.deepEqual(seen, ["Bearer two"]);
	const accounts = await h.quota();
	assert.equal(accounts[0].sampleFailure.count, 1);
	assert.equal(accounts[1].sampleFailure, undefined);
	assert.equal(accounts[1].windows[0].usedFraction, 0);
	assert.equal((await h.list())[1].check.status, "quota");
	assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM calls").get()?.n, 0);
});

test("key checks read live models, sanitize errors and leave routing and catalogs alone", async t => {
	let status = 200;
	const seen: string[] = [];
	const h = await setup(t, async (url, init) => {
		assert.match(url, /\/models$/);
		assert.equal(init.method, "GET");
		seen.push(init.headers.authorization);
		return status === 200 ? Response.json({ data: [{ id: "demo" }] }) : new Response("private-error", { status });
	});
	h.add("a", "nvidia");
	h.add("b", "nvidia");
	for (const [code, expected] of [[401, "credential"], [403, "denied"], [429, "limited"], [500, "unavailable"], [200, "models"]] as const) {
		status = code;
		const res = await h.check("b");
		assert.equal(res.statusCode, 200);
		assert.deepEqual(res.json(), { check: { status: expected, at: 12345 } });
		assert.equal((await h.list())[1].check.status, expected);
	}
	assert.deepEqual(seen, Array(5).fill("Bearer sk-b"));
	assert.equal((await h.list())[0].check, undefined);
	assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM provider_models").get()?.n, 0);
	assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM account_state").get()?.n, 0);
	h.add("key", "codex");
	assert.equal((await h.check("key")).json().check.status, "models");
	assert.equal(seen.at(-1), "Bearer sk-key");
});

test("disabled, missing and static-only accounts cannot report a successful test", async t => {
	let calls = 0;
	const h = await setup(t, async () => { calls++; return quotaResponse(); });
	const account = h.add("off", "codex", "old");
	upsertAccount(h.db, { ...account, enabled: false });
	assert.equal((await h.check("off")).statusCode, 409);
	assert.equal((await h.check("missing")).statusCode, 404);
	h.add("key", "nvidia");
	upsertProvider(h.db, { id: "nvidia", enabled: false });
	assert.equal((await h.check("key")).statusCode, 409);
	h.add("static", "kimi", "fixture");
	assert.equal((await h.check("static")).json().check.status, "unsupported");
	assert.equal(calls, 0);
});

test("overlapping quota checks share a read, and a new sign-in invalidates its result", async t => {
	let calls = 0;
	const gate = Promise.withResolvers<void>();
	const h = await setup(t, async () => {
		calls++;
		await gate.promise;
		return new Response(null, { status: 401 });
	});
	const account = h.add("demo", "codex", "old");
	const pending = Promise.all([h.quotaSampler.tick(), h.quotaSampler.checkAccount(account)]);
	gate.resolve();
	await pending;
	assert.equal(calls, 1);
	assert.equal((await h.quota())[0].sampleFailure.count, 1);
	const current = getAccount(h.db, "demo")!;
	upsertAccount(h.db, { ...current, secret: h.secrets.seal(JSON.stringify({ kind: "oauth", accessToken: "replacement" })) });
	assert.equal((await h.list())[0].check, undefined);
	assert.equal((await h.quota())[0].sampleFailure, undefined);
});

test("a late test cannot publish quota data for a replacement credential", async t => {
	const sent = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const h = await setup(t, async () => { sent.resolve(); await gate.promise; return quotaResponse(); });
	const old = h.add("demo", "codex", "old");
	const pending = h.check("demo").then(res => res.statusCode);
	await sent.promise;
	upsertAccount(h.db, { ...old, secret: h.secrets.seal(JSON.stringify({ kind: "oauth", accessToken: "new" })) });
	gate.resolve();
	assert.equal(await pending, 409);
	assert.equal((await h.list())[0].check, undefined);
	assert.equal((await h.quota())[0].latestAt, null);
});

test("quota checks distinguish access denial, limits, empty results and outages from invalid credentials", async t => {
	let status = 200;
	const h = await setup(t, async () => Response.json({ message: "private-error" }, { status }));
	h.add("demo", "codex", "old");
	for (const [code, expected] of [[200, "empty"], [403, "denied"], [429, "limited"], [503, "read"]] as const) {
		status = code;
		assert.deepEqual((await h.check("demo")).json(), { check: { status: expected, at: 12345 } });
	}
});

test("bundled media models cannot make an empty live directory pass", async t => {
	const h = await setup(t, async () => Response.json({ data: [] }));
	h.add("empty", "nvidia");
	assert.equal((await h.check("empty")).json().check.status, "unavailable");
});

test("disabling the provider during a test discards the pending quota result", async t => {
	const sent = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const h = await setup(t, async () => { sent.resolve(); await gate.promise; return quotaResponse(); });
	h.add("demo", "codex", "old");
	const pending = h.check("demo").then(res => res.statusCode);
	await sent.promise;
	upsertProvider(h.db, { id: "codex", enabled: false });
	gate.resolve();
	assert.equal(await pending, 409);
	assert.equal((await h.list())[0].check, undefined);
});
